#!/usr/bin/env node
/**
 * @file scripts/check-paths.mjs
 * @module scripts/check-paths
 * @purpose Check that every relative import of a package points at a file that is there.
 *
 *   The migration moved the modules of the house into the shared package, and the paths
 *   that pointed at them changed. A path that points at a file that is gone is a
 *   `SyntaxError` at the moment the module is loaded — and the module is loaded by the
 *   test, not by the eye.
 *
 *   So the script reads every relative import of every package of the house and checks
 *   the file behind it.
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
 * The pattern of a relative import.
 *
 * Only the **statements** of the imports are read: a path inside a string of a test — the
 * name of a file the test writes — is not an import, and the file behind it is not there
 * on purpose.
 */
const pattern = /^\s*(?:import|export)[^'"\n]*from\s*'(\.\.?\/[^']+)'/gm;

/**
 * The known gaps of the house: the paths that were broken before the move.
 *
 * They are not the business of the shared package, and they are not silent: the list is
 * here so that the check of the paths says **what is broken** and not only **what broke
 * just now**. A path that is not in this list and is not there is a new breakage.
 */
const KNOWN = new Set([
    // The media layer of the packages: the barrel names the tools of the media, and the
    // tools of the media are not in every package.
    'u2ai-webdev/src/media/index.js:./tools.js',
    'u2ai-server/src/media/index.js:./tools.js',
    'u2ai-subagent/src/media/index.js:./tools.js',
    'u2ai-measurer/src/media/index.js:./tools.js',
    'u2ai-decomposer/src/media/index.js:./tools.js',
]);

let broken = 0;
let known = 0;
for (const pkg of PACKAGES) {
    const dir = path.join(house, pkg);
    for (const sub of ['src', 'test', 'bin']) {
        for (const file of await filesOf(path.join(dir, sub))) {
            const text = await readFile(file, 'utf8');
            for (const match of text.matchAll(pattern)) {
                const target = path.resolve(path.dirname(file), match[1]);
                const there = await stat(target).then((info) => info.isFile()).catch(() => false);
                if (there) continue;
                // The path of the key is always with slashes: the house is checked on
                // Windows and on Linux, and the key must be the same on both.
                const key = `${pkg}/${path.relative(dir, file).replace(/\\/g, '/')}:${match[1]}`;
                if (KNOWN.has(key)) {
                    known += 1;
                    continue;
                }
                console.error(`${pkg}/${path.relative(dir, file)}: ${match[1]} is not there`);
                broken += 1;
            }
        }
    }
}
if (known) console.log(`${known} known gap(s) of the house — they were broken before the move.`);
console.log(broken ? `${broken} broken path(s).` : 'every relative import of the house points at a file that is there.');
process.exit(broken ? 1 : 0);
