#!/usr/bin/env node
/**
 * @file scripts/check-imports.mjs
 * @module scripts/check-imports
 * @purpose Check that every import of the shared package names what the shared package has.
 *
 *   The migration rewrote the paths of the imports. A path is not enough: the **names**
 *   must be there too. An import of a name that the shared module does not export is a
 *   `SyntaxError` at the moment the module is loaded — and the module is loaded by the
 *   test, not by the eye.
 *
 *   So the script loads the shared package, reads every import of it in the packages of
 *   the house, and reports the names that are not exported.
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

/** The pattern of an import of the shared package. */
const pattern = /import\s*\{([^}]*)\}\s*from\s*'@u2ai\/shared\/([a-z0-9-]+)'/g;

/** The exports of every entry of the shared package, loaded once. */
const exportsOf = new Map();

/**
 * The exports of one entry of the shared package.
 * @param {string} name
 * @returns {Promise<Set<string>>}
 */
async function exportsOfEntry(name) {
    if (exportsOf.has(name)) return exportsOf.get(name);
    let names = new Set();
    try {
        const module = await import(`@u2ai/shared/${name}`);
        names = new Set(Object.keys(module));
    } catch (error) {
        names = new Set([`!ERROR: ${error.message}`]);
    }
    exportsOf.set(name, names);
    return names;
}

let broken = 0;
for (const pkg of PACKAGES) {
    for (const dir of ['src', 'test']) {
        for (const file of await filesOf(path.join(house, pkg, dir))) {
            const text = await readFile(file, 'utf8');
            for (const match of text.matchAll(pattern)) {
                const names = match[1].split(',').map((item) => item.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
                const entry = match[2];
                const available = await exportsOfEntry(entry);
                for (const name of names) {
                    if (available.has(name)) continue;
                    console.error(`${pkg}/${path.relative(path.join(house, pkg), file)}: '${name}' is not exported by @u2ai/shared/${entry}`);
                    broken += 1;
                }
            }
        }
    }
}
console.log(broken ? `${broken} broken import(s).` : 'every import of the shared package names what it has.');
process.exit(broken ? 1 : 0);
