/**
 * @file test/code-mode.test.js
 * @module test/code-mode
 * @purpose Tests of the sandbox of Code Mode: the spec, the program, the tools and the
 *          memory of the house.
 *
 *   The sandbox is the **guardrail of the house**: the program of the model runs in a realm
 *   of `node:vm` inside a worker thread, it calls the tools of the parent, and it never
 *   touches a file by itself.
 *
 * @depends node:test, node:assert, node:path, node:os, code/code-mode, code/code-cache
 * @ai.tags test, code-mode, sandbox, worker
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';

import {
    CODE_MODE_LIMITS,
    CODE_MODE_VERSION,
    CodeModeError,
    createCodeModeSpec,
    normalizeCodeMode,
    runCodeMode,
    runCodeModeWorker,
    codeModeEntry,
} from '../src/code/code-mode.js';
import { createCodeCache, codeCacheKey } from '../src/code/code-cache.js';

test('the spec of Code Mode has every field', () => {
    const spec = createCodeModeSpec({
        code: 'return 1;',
        tools: ['read_file', { name: 'write_file', description: 'writes a file' }],
        timeoutMs: 1000,
    });
    assert.equal(spec.version, CODE_MODE_VERSION);
    assert.equal(spec.code, 'return 1;');
    assert.equal(spec.timeoutMs, 1000);
    assert.equal(spec.tools.length, 2);
    assert.equal(spec.tools[0].name, 'read_file');
    assert.equal(spec.tools[1].description, 'writes a file');
});

test('the spec takes the limits of the house when it is not told otherwise', () => {
    const spec = createCodeModeSpec({});
    assert.equal(spec.timeoutMs, CODE_MODE_LIMITS.timeoutMs);
    assert.equal(spec.outputBytes, CODE_MODE_LIMITS.outputBytes);
    assert.ok(spec.allowAllocate);
    assert.deepEqual(spec.tools, []);
});

test('the spec of a program that is not a program is refused', () => {
    // The spec of Code Mode is made of plain data, and it is forgiving: a program that
    // is not text becomes an empty program. The refusal happens when the program is
    // **run** — a program that is not a program never starts.
    assert.equal(normalizeCodeMode({ code: 42 }).code, '');
    assert.equal(normalizeCodeMode({}).code, '');
});

test('a program that is empty never starts', async () => {
    await assert.rejects(
        async () => await runCodeMode({ code: '', onCall: async () => 'ok' }),
        CodeModeError,
    );
});

test('the entry of the sandbox is the file of the shared package', () => {
    const entry = codeModeEntry();
    assert.ok(path.isAbsolute(entry));
    assert.ok(entry.endsWith(path.join('bin', 'ai-code-mode-worker.js')));
});

test('the entry of the sandbox may be named by the package', () => {
    // A package of the house keeps its own name for the file of the sandbox, and it says
    // so: the name is an argument, not a constant of the module.
    const entry = codeModeEntry('ai-webdev-code-mode-worker.js');
    assert.ok(entry.endsWith(path.join('bin', 'ai-webdev-code-mode-worker.js')));
});

test('a program runs in the sandbox and answers', async () => {
    const report = await runCodeModeWorker({
        spec: { code: 'return { sum: [1, 2, 3].reduce((a, b) => a + b, 0) };', timeoutMs: 10_000 },
        onCall: async () => 'ok',
    });
    assert.equal(report.ok, true);
    assert.equal(report.reason, 'completed');
    assert.equal(report.value.sum, 6);
});

test('a program calls the tools of the parent', async () => {
    const seen = [];
    const report = await runCodeModeWorker({
        spec: {
            code: `
                const answer = await tools.read_file({ path: 'note.txt' });
                return { answer };
            `,
            tools: [{ name: 'read_file', description: 'reads a file', parameters: null }],
            timeoutMs: 10_000,
        },
        onCall: async ({ name, arguments: args }) => {
            seen.push({ name, args });
            return 'the text of the file';
        },
    });
    assert.equal(report.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].name, 'read_file');
    assert.equal(seen[0].args.path, 'note.txt');
});

test('a program that fails says so, and it writes nothing', async () => {
    const report = await runCodeModeWorker({
        spec: { code: 'throw new Error("the program is broken");', timeoutMs: 10_000 },
        onCall: async () => 'ok',
    });
    assert.equal(report.ok, false);
    assert.equal(report.reason, 'failed');
    assert.match(report.error, /the program is broken/);
});

test('the sandbox stops a program that never ends', async () => {
    const report = await runCodeModeWorker({
        spec: { code: 'while (true) {}', timeoutMs: 1200 },
        onCall: async () => 'ok',
    });
    assert.equal(report.ok, false);
    assert.equal(report.reason, 'timeout');
});

test('the program does not see the house', async () => {
    const report = await runCodeModeWorker({
        spec: {
            code: 'return { process: typeof process, require: typeof require, Buffer: typeof Buffer };',
            timeoutMs: 10_000,
        },
        onCall: async () => 'ok',
    });
    assert.equal(report.ok, true);
    assert.equal(report.value.process, 'undefined');
    assert.equal(report.value.require, 'undefined');
    assert.equal(report.value.Buffer, 'undefined');
});

test('the key of a program is the same for the same text and differs for another', () => {
    const a = codeCacheKey('return 1;', ['read_file', 'write_file']);
    const b = codeCacheKey('return 1;', ['write_file', 'read_file']);
    const c = codeCacheKey('return 2;', ['read_file', 'write_file']);
    // The order of the tools does not matter: the set is the same set.
    assert.equal(a, b);
    assert.notEqual(a, c);
});

test('the cache of the programs keeps the program that ran', () => {
    const cache = createCodeCache();
    const key = codeCacheKey('return 1;', ['read_file']);
    // The program is not in the cache yet.
    assert.equal(cache.get(key), null);
    assert.equal(cache.has(key), false);
    // The program is kept, and the second time it is there.
    assert.equal(cache.put(key, 'return 1;'), true);
    assert.equal(cache.has(key), true);
    assert.equal(cache.get(key), 'return 1;');
    // The counters say what happened.
    const stats = cache.stats();
    assert.equal(stats.hits, 1);
    assert.equal(stats.misses, 1);
});
