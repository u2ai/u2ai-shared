/**
 * @file test/realpath.test.js
 * @module test/realpath
 * @purpose Tests of the realpath of the house: the path is resolved on any volume, and the
 *          volume that cannot answer does not break the run.
 *
 *   The native realpath of Node.js asks the driver of the volume for the identity of the
 *   file. A driver that does not know the files of the volume the way NTFS knows them — a
 *   RAM disk, some network mounts — has no answer to give and says `EISDIR` about a file
 *   that is plainly there. Every path of the house broke at once, and the reason was written
 *   far from the cause: the volume, not the path.
 *
 *   So the house asks the native one first and falls back to the walk of Node.js. These
 *   tests are the proof that the fallback answers, and that it answers the same path.
 *
 * @depends node:test, node:assert, node:fs/promises, node:os, node:path
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveRealPath } from '../src/fs/realpath.js';

/**
 * A directory of the test, and the way out of it.
 * @returns {Promise<string>}
 */
async function tempDir() {
    return await mkdtemp(path.join(os.tmpdir(), 'ai-realpath-'));
}

/**
 * The error of a volume that cannot answer: `EISDIR` about a file that is plainly there.
 * @param {string} target
 * @returns {Promise<string>}
 */
async function blindVolume(target) {
    const error = new Error(`EISDIR: illegal operation on a directory, realpath '${target}'`);
    error.code = 'EISDIR';
    throw error;
}

test('the real name of a file is the file itself', async () => {
    const dir = await tempDir();
    try {
        const file = path.join(dir, 'notes.md');
        await writeFile(file, '# hello', 'utf8');
        assert.equal(await resolveRealPath(file), file);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the link is resolved into the target of it', async () => {
    const dir = await tempDir();
    const outside = await tempDir();
    try {
        await writeFile(path.join(outside, 'data.txt'), 'no', 'utf8');
        await symlink(outside, path.join(dir, 'link'), 'dir');
        const real = await resolveRealPath(path.join(dir, 'link', 'data.txt'));
        assert.equal(path.resolve(real), path.resolve(path.join(outside, 'data.txt')));
    } finally {
        await rm(dir, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
    }
});

test('a path that is not there is still a path that is not there', async () => {
    const dir = await tempDir();
    try {
        await assert.rejects(() => resolveRealPath(path.join(dir, 'missing.txt')), (error) => error.code === 'ENOENT');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the volume that cannot answer does not break the house', async () => {
    const dir = await tempDir();
    try {
        const file = path.join(dir, 'notes.md');
        await writeFile(file, '# hello', 'utf8');
        // The volume is blind: the native realpath says EISDIR about a file that is there.
        const real = await resolveRealPath(file, { native: blindVolume });
        assert.equal(path.resolve(real), path.resolve(file));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the blind volume still says that the path is not there', async () => {
    const dir = await tempDir();
    try {
        // A missing path is a missing path: the volume is not asked to walk for it.
        await assert.rejects(
            () => resolveRealPath(path.join(dir, 'missing.txt'), {
                native: async (target) => {
                    const error = new Error(`ENOENT: no such file or directory, realpath '${target}'`);
                    error.code = 'ENOENT';
                    throw error;
                },
            }),
            (error) => error.code === 'ENOENT',
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the error of the volume is passed on when the walk cannot answer either', async () => {
    const dir = await tempDir();
    try {
        await mkdir(path.join(dir, 'sub'), { recursive: true });
        await assert.rejects(
            () => resolveRealPath(path.join(dir, 'sub', 'missing.txt'), { native: blindVolume }),
            (error) => error.code === 'ENOENT',
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the failure of the volume is named when the walk cannot read the path either', async () => {
    const dir = await tempDir();
    try {
        const file = path.join(dir, 'notes.md');
        await writeFile(file, '# hello', 'utf8');
        // The volume is blind and the walk is refused too: the volume names the cause.
        await assert.rejects(
            () => resolveRealPath(file, {
                native: blindVolume,
                walk: async () => {
                    const error = new Error('EACCES: permission denied');
                    error.code = 'EACCES';
                    throw error;
                },
            }),
            (error) => error.code === 'EISDIR',
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
