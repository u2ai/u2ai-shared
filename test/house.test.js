/**
 * @file test/house.test.js
 * @module test/house
 * @purpose Tests of the law of the house: a file is written whole, and a folder is never
 *          replaced by a file.
 *
 *   `writeFileAtomic` writes the new text next to the place and renames it over the file.
 *   The rename of a file over a folder is refused by NTFS — with `EPERM` — and the house
 *   counted on that refusal. But the tests of the house run on a RAM disk, and its driver
 *   takes the rename silently: the file lands **inside** the folder, or the folder is
 *   replaced by the file and its content is gone. A manifest, a map or a sheet written over
 *   a folder of the same name is a loss nobody sees.
 *
 *   So the target is looked at before anything is renamed, and a folder is refused on every
 *   volume alike.
 *
 * @depends node:test, node:assert, node:fs/promises, node:os, node:path
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { writeFileAtomic } from '../src/house/house.js';

/**
 * A fresh directory for one test.
 * @returns {Promise<string>}
 */
async function tempDir() {
    return await mkdtemp(path.join(os.tmpdir(), 'ai-house-'));
}

test('a file is written whole: the temporary file is gone and the text is the new one', async () => {
    const root = await tempDir();
    try {
        const file = path.join(root, 'notes', 'todo.json');
        await writeFileAtomic(file, '{"a":1}\n');
        await writeFileAtomic(file, '{"a":2}\n');
        assert.equal(await readFile(file, 'utf8'), '{"a":2}\n');
        assert.deepEqual(await readdir(path.dirname(file)), ['todo.json']);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('a folder is never replaced by a file, and nothing is left behind', async () => {
    const root = await tempDir();
    try {
        const folder = path.join(root, 'locked');
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, 'keep.txt'), 'keep\n', 'utf8');
        await assert.rejects(() => writeFileAtomic(folder, 'new\n'), /is not a file/);
        // The folder is a folder, its content is where it was, and no temporary file is left.
        assert.deepEqual(await readdir(folder), ['keep.txt']);
        assert.equal(await readFile(path.join(folder, 'keep.txt'), 'utf8'), 'keep\n');
        assert.deepEqual(await readdir(root), ['locked']);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('a symbolic link that names a folder is not replaced either', async () => {
    const root = await tempDir();
    try {
        const real = path.join(root, 'real');
        await mkdir(real, { recursive: true });
        await writeFile(path.join(real, 'keep.txt'), 'keep\n', 'utf8');
        await symlink(real, path.join(root, 'alias'), 'dir');
        // A link is not a file: the target is looked at with lstat, so the link is refused
        // and the folder it names is not touched.
        await assert.rejects(() => writeFileAtomic(path.join(root, 'alias'), 'new\n'), /is not a file/);
        assert.deepEqual(await readdir(real), ['keep.txt']);
        assert.deepEqual((await readdir(root)).sort(), ['alias', 'real']);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
