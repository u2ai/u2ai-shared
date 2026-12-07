#!/usr/bin/env node
/**
 * @file scripts/find-duplicates.mjs
 * @module scripts/find-duplicates
 * @purpose Find the modules of the house that are the same in more than one package.
 *
 *   The house is many packages, and the modules that mean the same thing in all of them
 *   have to live in the shared package — otherwise a change is made in six places at once,
 *   and a forgotten copy is a divergence nobody notices until a run breaks.
 *
 *   The script finds them by **content**: the modules whose bodies are the same are the
 *   candidates. The header may differ — it names the modules of the package the copy
 *   lives in — so the body is what is compared.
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

/** The directories of a package that hold the code. */
const DIRS = ['src'];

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
 * The header of a module: everything up to the first `import`.
 *
 * The header is the part of the file that says which modules are the users of this one,
 * and it belongs to the package the copy lives in. The body is what is compared.
 *
 * @param {string} text
 * @returns {string}
 */
function bodyOf(text) {
    const at = text.indexOf('\nimport ');
    if (at < 0) return text;
    return text.slice(at + 1);
}

/** The copies of every module, by the hash of its body. */
const copies = new Map();

for (const pkg of PACKAGES) {
    for (const dir of DIRS) {
        for (const file of await filesOf(path.join(house, pkg, dir))) {
            const text = await readFile(file, 'utf8');
            if (!text.trim()) continue;
            const body = bodyOf(text);
            // The imports of the body are part of it: a module that imports another one
            // is not the same as a module that does not.
            const key = body;
            const list = copies.get(key) ?? [];
            list.push(`${pkg}/${path.relative(path.join(house, pkg), file).replace(/\\/g, '/')}`);
            copies.set(key, list);
        }
    }
}

const groups = [...copies.entries()]
    .filter(([, list]) => list.length > 1)
    .sort((a, b) => b[1].length - a[1].length);

let total = 0;
for (const [body, list] of groups) {
    // The name of the module is the name of the file: the copies of one module have one
    // name, and the modules of different names are different things.
    const names = new Set(list.map((item) => item.split('/').pop()));
    if (names.size !== 1) continue;
    total += list.length - 1;
    console.log(`\n[${list.length}] ${[...names][0]}`);
    for (const item of list) console.log(`    ${item}`);
}
console.log(`\n${groups.length} group(s), ${total} redundant copy/copies.`);
