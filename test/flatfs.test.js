/**
 * @file test/flatfs.test.js
 * @module test/flatfs
 * @purpose The flat file system of the house: the memory first, the disk after.
 *
 *   The idea is the one of a hand on the keyboard: the code that the work needs is in
 *   the memory, and the rest is marked as "still on the disk". So the system of files is
 *   flat — one layer, no tree of backends — and every file knows where it lives.
 *
 * @depends none
 * @usedBy none
 * @exports none
 * @ai.tags test, flatfs, ramdisk
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createFlatFileSystem, flatNote, FLATFS_LIMITS } from '../src/fs/flatfs.js';

const withFolder = async (body) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vext-flatfs-'));
    try {
        return await body(folder);
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
};

test('the preload puts the code of the project into the memory', async () => {
    await withFolder(async (folder) => {
        fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
        fs.writeFileSync(path.join(folder, 'src', 'a.js'), 'const a = 1;\n');
        fs.writeFileSync(path.join(folder, 'src', 'b.js'), 'const b = 2;\n');
        fs.writeFileSync(path.join(folder, 'readme.md'), '# the project\n');

        const flat = createFlatFileSystem({ root: folder });
        const card = await flat.preload(folder);

        assert.equal(card.files, 3, 'the three files of the project go into the memory');
        assert.ok(card.bytes > 0, 'the memory holds the bytes of the files');
        assert.equal(card.spilled, 0, 'nothing is spilled when the memory is big enough');

        // The note of a path: the memory, and the disk.
        assert.equal(flat.note(path.join(folder, 'src', 'a.js')), 'ram');
        assert.equal(flat.note(path.join(folder, 'never-read.js')), 'disk');
    });
});

test('the memory is full: the rest of the project stays on the disk', async () => {
    await withFolder(async (folder) => {
        fs.writeFileSync(path.join(folder, 'big.js'), 'x'.repeat(4096));
        fs.writeFileSync(path.join(folder, 'small.js'), 'y'.repeat(16));

        // The memory holds one file: the walk stops there, and the rest is marked.
        const flat = createFlatFileSystem({ root: folder });
        const card = await flat.preload(folder, { maxBytes: 100 });

        assert.ok(card.files >= 1, 'something goes into the memory');
        assert.ok(card.spilled >= 1, 'the files that do not fit stay on the disk');
        // The spilled file is still readable: the disk answers for it.
        const bytes = await flat.backend.readFile(path.join(folder, 'big.js'));
        assert.equal(bytes.byteLength, 4096, 'the file of the disk is still there');
    });
});

test('the file of the memory is answered from it, and the write goes to the disk', async () => {
    await withFolder(async (folder) => {
        const file = path.join(folder, 'a.js');
        fs.writeFileSync(file, 'const a = 1;\n');

        const flat = createFlatFileSystem({ root: folder });
        await flat.preload(folder);
        assert.equal(flat.note(file), 'ram');

        // The write goes to the disk — the file must survive the run — and the memory
        // forgets it: the code of the project has just changed.
        await flat.backend.writeFile(file, new Uint8Array(Buffer.from('const a = 2;\n', 'utf8')));
        assert.equal(flat.note(file), 'disk');
        assert.equal(
            fs.readFileSync(file, 'utf8'),
            'const a = 2;\n',
            'the file of the disk holds the new text',
        );
    });
});

test('the note of a path is the note of the flat file system', () => {
    const inMemory = new Set([path.resolve('/a/b.js')]);
    assert.equal(flatNote('/a/b.js', inMemory), 'ram');
    assert.equal(flatNote('/a/c.js', inMemory), 'disk');
    assert.equal(FLATFS_LIMITS.maxPreloadFiles, 50_000);
});

test('the note of a relative path is relative to the root of the project', async () => {
    // The program of the model asks with the paths of the project — `package.json`,
    // `src/main.ts` — and not with the absolute ones. So the note resolves them against
    // the root of the project, and not against the working directory of the process.
    await withFolder(async (folder) => {
        fs.writeFileSync(path.join(folder, 'package.json'), '{}\n');
        const flat = createFlatFileSystem({ root: folder });
        await flat.preload(folder);
        assert.equal(flat.note('package.json'), 'ram');
        assert.equal(flat.note(path.join(folder, 'package.json')), 'ram');
        assert.equal(flat.note('never-read.js'), 'disk');
    });
});
