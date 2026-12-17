import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeExecutor } from '../src/fs/native.js';

test('native executor finds the Windows npm shim', { skip: process.platform !== 'win32' }, async () => {
    const result = await createNativeExecutor().run('npm', ['--version'], { cwd: process.cwd(), env: process.env });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout.trim(), /^\d+\./);
});

test('native executor rejects shell metacharacters in Windows npm arguments', { skip: process.platform !== 'win32' }, async () => {
    await assert.rejects(createNativeExecutor().run('npm', ['--version & echo unsafe'], { cwd: process.cwd(), env: process.env }), /Unsafe characters/);
});
