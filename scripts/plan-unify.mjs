#!/usr/bin/env node
/**
 * @file scripts/plan-unify.mjs
 * @module scripts/plan-unify
 * @purpose Say what is left to unify, and in what order.
 *
 *   The duplicates of the house are found by content. The **layer** of a duplicate says
 *   what it is, and the layer says how hard the move is:
 *
 *   - a layer with no imports of its package is **ready** — it moves as it is;
 *   - a layer that imports the package it lives in is **coupled** — the move needs the
 *     import rewritten, and the difference of the package must be written down.
 *
 *   The script says which is which, so the plan is not a guess.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house. */
const PACKAGES = ['u2ai-webdev', 'u2ai-server', 'u2ai-images', 'u2ai-subagent', 'u2ai-measurer', 'u2ai-decomposer'];

/**
 * Every file of a directory, recursively.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function filesOf(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const files = [];
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...await filesOf(full));
        else if (entry.name.endsWith('.js')) files.push(full);
    }
    return files;
}

/**
 * The body of a module: everything from the first import to the end.
 * @param {string} text
 * @returns {string}
 */
function bodyOf(text) {
    const at = text.indexOf('\nimport ');
    if (at < 0) return '';
    return text.slice(at + 1);
}

/**
 * The imports of the body of a module that point inside its own package.
 * @param {string} body
 * @returns {string[]}
 */
function ownImports(body) {
    const names = [];
    for (const match of body.matchAll(/from\s+'(\.[^']+)'/g)) {
        const name = match[1];
        // `../shared/x.js` and `./index.js` — the neighbours of the module.
        if (name.startsWith('./') || name.startsWith('../')) names.push(name);
    }
    return [...new Set(names)];
}

const groups = new Map();
for (const pkg of PACKAGES) {
    for (const file of await filesOf(path.join(house, pkg, 'src'))) {
        const text = await readFile(file, 'utf8');
        if (!text.trim()) continue;
        const body = bodyOf(text);
        if (!body) continue;
        const rel = path.relative(path.join(house, pkg), file).replace(/\\/g, '/');
        const list = groups.get(body) ?? [];
        list.push({ pkg, rel, own: ownImports(body) });
        groups.set(body, list);
    }
}

const ready = [];
const coupled = [];
for (const [body, list] of groups) {
    if (list.length < 2) continue;
    const names = new Set(list.map((item) => item.rel.split('/').pop()));
    if (names.size !== 1) continue;
    const name = [...names][0];
    // The layer of the module: the directory it lives in.
    const layers = new Set(list.map((item) => item.rel.split('/').slice(0, -1).join('/')));
    if (layers.size !== 1) continue;
    const layer = [...layers][0];
    // The imports of the package: the same in every copy, or the copy is not the same.
    const ownSets = list.map((item) => item.own.join(','));
    const sameOwn = ownSets.every((set) => set === ownSets[0]);
    const entry = { name, layer, count: list.length, own: ownSets[0] ? ownSets[0].split(',') : [], sameOwn, packages: list.map((i) => i.pkg) };
    (sameOwn && entry.own.length === 0 ? ready : coupled).push(entry);
}

const byLayer = (list) => {
    const map = new Map();
    for (const item of list) {
        const key = item.layer;
        const arr = map.get(key) ?? [];
        arr.push(item);
        map.set(key, arr);
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
};

console.log('=== READY: no import of its own package — moves as it is ===');
for (const [layer, items] of byLayer(ready)) {
    console.log(`\n  ${layer}/`);
    for (const item of items) console.log(`    ${item.name.padEnd(22)} x${item.count}`);
}

console.log('\n\n=== COUPLED: imports its own package — the move needs the import rewritten ===');
for (const [layer, items] of byLayer(coupled)) {
    console.log(`\n  ${layer}/`);
    for (const item of items) {
        const mark = item.sameOwn ? '' : '  (DIFFERS BETWEEN THE PACKAGES)';
        console.log(`    ${item.name.padEnd(22)} x${item.count}  <- ${item.own.join(', ')}${mark}`);
    }
}

console.log(`\n\n${ready.length} ready, ${coupled.length} coupled.`);
