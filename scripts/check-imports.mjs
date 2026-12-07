#!/usr/bin/env node
/**
 * @file scripts/check-imports.mjs
 * @module scripts/check-imports
 * @purpose Check that every import of the shared package names what the shared package has.
 *
 *   The migration rewrote the paths of the imports. A path is not enough: the **names**
 *   must be there too. An import of a name that the shared package does not export is a
 *   `SyntaxError` at the moment the module is loaded — and the module is loaded by the
 *   test, not by the eye.
 *
 *   So the script loads the shared package, reads every import of it in the packages of
 *   the house, and reports the names that are not exported.
 *
 *   It also checks the **relative** imports of the packages: an import of a file that is
 *   gone is a `SyntaxError` too, and it is the same kind of mistake.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile, stat } from 'node:fs/promises';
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
 * The pattern of an import of the shared package.
 *
 * The **dynamic** imports count too: `await import('@u2ai/shared/code-mode')` names the
 * module just as the static import does, and a name that the module does not export is a
 * `SyntaxError` at the moment the code runs — not at the moment it is read.
 */
const pattern = /import\s*\{([^}]*)\}\s*from\s*'@u2ai\/shared\/([a-z0-9-]+)'/g;
const dynamicPattern = /import\(\s*'@u2ai\/shared\/([a-z0-9-]+)'\s*\)/g;

/**
 * The pattern of a relative import of the packages.
 *
 * Only the **statements** count: a path inside a string of the code — the name of a file
 * the program writes — is not an import, and the file behind it is not there on purpose.
 */
const relative = /^\s*(?:import|export)[^'"\n]*from\s*'(\.\.?\/[^']+)'/gm;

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
    const dir = path.join(house, pkg);
    for (const sub of ['src', 'test', 'bin']) {
        for (const file of await filesOf(path.join(dir, sub))) {
            const text = await readFile(file, 'utf8');
            const where = `${pkg}/${path.relative(dir, file).replace(/\\/g, '/')}`;
            for (const match of text.matchAll(pattern)) {
                const names = match[1].split(',').map((item) => item.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
                const entry = match[2];
                const available = await exportsOfEntry(entry);
                for (const name of names) {
                    if (available.has(name)) continue;
                    console.error(`${where}: '${name}' is not exported by @u2ai/shared/${entry}`);
                    broken += 1;
                }
            }
            // The dynamic imports: the entry itself must be there.
            for (const match of text.matchAll(dynamicPattern)) {
                const entry = match[1];
                const available = await exportsOfEntry(entry);
                if (!available.has('!ERROR')) continue;
                console.error(`${where}: @u2ai/shared/${entry} does not load`);
                broken += 1;
            }
            // The relative imports: the file behind them must be there.
            for (const match of text.matchAll(relative)) {
                const target = path.resolve(path.dirname(file), match[1]);
                const there = await stat(target).then((info) => info.isFile()).catch(() => false);
                if (there) continue;
                console.error(`${where}: ${match[1]} is not there`);
                broken += 1;
            }
        }
    }
}
console.log(broken ? `${broken} broken import(s).` : 'every import of the house names what it has.');
process.exit(broken ? 1 : 0);
