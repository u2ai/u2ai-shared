/**
 * @file test/barrel.test.js
 * @module test/barrel
 * @purpose Tests of the public entry of the shared package: the barrel loads, and it names
 *          files that are there.
 *
 *   The barrel of a package is the face of the package, and a face that names a file that
 *   is gone breaks the one who imports the package as a library. The CLI of a package goes
 *   by its own modules, and the tests go by them too — so only the test here catches it.
 *
 * @depends node:test, node:assert, node:path, node:fs/promises
 * @ai.tags test, barrel, package
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, stat } from 'node:fs/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The barrel of the package and the entry of the sources. */
const BARRELS = ['src/index.js'];

/**
 * The files a barrel exports, as they are named in it.
 * @param {string} text the text of the barrel
 * @returns {string[]}
 */
function exportedPaths(text) {
    return [...text.matchAll(/export \* from '\.\/(.+?)';/g)].map((match) => match[1]);
}

/**
 * Is there such a file?
 * @param {string} abs
 * @returns {Promise<boolean>}
 */
async function there(abs) {
    return await stat(abs).then((info) => info.isFile()).catch(() => false);
}

test('every file a barrel exports is there', async () => {
    for (const barrel of BARRELS) {
        const text = await readFile(path.join(ROOT, barrel), 'utf8');
        const base = path.dirname(path.join(ROOT, barrel));
        for (const rel of exportedPaths(text)) {
            assert.ok(
                await there(path.join(base, rel)),
                `${barrel} exports ${rel}, and there is no such file`,
            );
        }
    }
});

test('the entry of the package loads', async () => {
    const module = await import('../src/index.js');
    assert.ok(Object.keys(module).length > 0, 'the entry exports something');
    // The core of the house is there.
    assert.equal(typeof module.createCodeModeSpec, 'function');
    assert.equal(typeof module.createSharedBlock, 'function');
    assert.equal(typeof module.createFrame, 'function');
    assert.equal(typeof module.createRamdiskFileSystem, 'function');
});

test('every module of the barrel is named in the manifest of the package', async () => {
    const manifest = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    const exports = manifest.exports ?? {};
    const module = await import('../src/index.js');
    // The barrel exports everything; the entries of the manifest name the modules one by
    // one. Every module of the barrel must be reachable by its own name too.
    const files = exportedPaths(await readFile(path.join(ROOT, 'src/index.js'), 'utf8'));
    // The entries of the manifest name the file of the module: `./src/code/code-mode.js`.
    const named = new Set(Object.values(exports).map((value) => value.replace(/^\.\/src\//, '')));
    for (const file of files) {
        assert.ok(named.has(file), `the manifest does not name ${file}`);
    }
    assert.ok(Object.keys(module).length > 0);
});
