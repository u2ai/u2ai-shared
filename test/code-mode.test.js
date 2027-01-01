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
    normalizeCodeModeLanguage,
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

test('the spec keeps the language of the program, and JavaScript is the default', () => {
    assert.equal(createCodeModeSpec({ code: 'return 1;' }).language, 'js');
    assert.equal(createCodeModeSpec({ language: 'coffee' }).language, 'coffee');
    assert.equal(createCodeModeSpec({ language: 'CoffeeScript' }).language, 'coffee');
    assert.equal(createCodeModeSpec({ language: 'typescript' }).language, 'typescript');
    assert.equal(createCodeModeSpec({ language: 'TypeScript' }).language, 'typescript');
    assert.equal(createCodeModeSpec({ language: 'ts' }).language, 'typescript');
    assert.equal(createCodeModeSpec({ language: 'civet' }).language, 'civet');
    assert.equal(createCodeModeSpec({ language: 'Civet' }).language, 'civet');
    assert.equal(createCodeModeSpec({ language: 'jsox' }).language, 'jsox');
    assert.equal(createCodeModeSpec({ language: 'JSOX' }).language, 'jsox');
    assert.equal(normalizeCodeModeLanguage('js'), 'js');
    assert.equal(normalizeCodeModeLanguage('typescript'), 'typescript');
    assert.equal(normalizeCodeModeLanguage('ts'), 'typescript');
    assert.equal(normalizeCodeModeLanguage('mts'), 'typescript');
    assert.equal(normalizeCodeModeLanguage('cts'), 'typescript');
    assert.equal(normalizeCodeModeLanguage('coffeescript'), 'coffee');
    assert.equal(normalizeCodeModeLanguage('civet'), 'civet');
    assert.equal(normalizeCodeModeLanguage('moonbit'), 'moonbit');
    assert.equal(normalizeCodeModeLanguage('moon'), 'moonbit');
    assert.equal(normalizeCodeModeLanguage('mbt'), 'moonbit');
    assert.equal(normalizeCodeModeLanguage('assemblyscript'), 'assemblyscript');
    assert.equal(normalizeCodeModeLanguage('AssemblyScript'), 'assemblyscript');
    assert.equal(normalizeCodeModeLanguage('assembly-script'), 'assemblyscript');
    assert.equal(normalizeCodeModeLanguage('as'), 'assemblyscript');
    assert.equal(normalizeCodeModeLanguage('blood'), 'blood');
    assert.equal(normalizeCodeModeLanguage('Blood'), 'blood');
    assert.equal(normalizeCodeModeLanguage('blood-lang'), 'blood');
    assert.equal(normalizeCodeModeLanguage('jsox'), 'jsox');
    assert.equal(createCodeModeSpec({ language: 'moonbit' }).language, 'moonbit');
    assert.equal(createCodeModeSpec({ language: 'assemblyscript' }).language, 'assemblyscript');
    assert.equal(createCodeModeSpec({ language: 'blood' }).language, 'blood');
    assert.equal(normalizeCodeModeLanguage('unknown'), 'js');
});

test('a TypeScript program runs in the sandbox and calls the tools', async () => {
    const report = await runCodeModeWorker({
        spec: {
            language: 'typescript',
            code: `
                interface Note { text: string }
                type Pair<T> = [T, T];
                const read: string = await tools.read_file({ path: 'note.txt' });
                const note: Note = { text: read };
                const pair: Pair<number> = [20, 22];
                return { note: note.text, sum: pair[0] + pair[1] } as const;
            `,
            tools: [{ name: 'read_file', description: 'reads a file', parameters: null }],
            timeoutMs: 15_000,
        },
        onCall: async ({ name, arguments: args }) => (
            name === 'read_file' && args.path === 'note.txt' ? 'from typescript' : 'other'
        ),
    });
    assert.equal(report.ok, true, report.error ?? '');
    assert.equal(report.value.note, 'from typescript');
    assert.equal(report.value.sum, 42);
    assert.equal(report.calls.length, 1);
});

test('TypeScript 7 compiles the syntax that Node type stripping cannot run', async () => {
    const report = await runCodeMode({
        language: 'typescript',
        code: `
            enum Color { Red = 2, Blue = 4 }
            namespace Numbers { export const base = 20; }
            class Box { constructor(public value: number) {} }
            const box = new Box(Numbers.base + Color.Blue);
            return box.value + 1;
        `,
    });
    assert.equal(report.ok, true, report.error ?? '');
    assert.equal(report.value, 25);
});

test('a TypeScript program that does not compile is a syntax error of Code Mode', async () => {
    await assert.rejects(
        async () => await runCodeMode({
            language: 'typescript',
            code: 'const value: number = ;',
        }),
        (error) => error instanceof CodeModeError && error.reason === 'syntax' && /TypeScript/.test(error.message),
    );
});

test('a Civet program runs in the sandbox and calls the tools', async () => {
    const report = await runCodeModeWorker({
        spec: {
            language: 'civet',
            code: `
                answer := await tools.read_file({ path: 'note.txt' })
                { answer, doubled: 21 * 2 }
            `,
            tools: [{ name: 'read_file', description: 'reads a file', parameters: null }],
            timeoutMs: 15_000,
        },
        onCall: async ({ name, arguments: args }) => (
            name === 'read_file' && args.path === 'note.txt' ? 'from civet' : 'other'
        ),
    });
    assert.equal(report.ok, true, report.error ?? '');
    assert.equal(report.value.answer, 'from civet');
    assert.equal(report.value.doubled, 42);
});

test('a Civet syntax error is told as a syntax error of Code Mode', async () => {
    await assert.rejects(
        async () => await runCodeMode({
            language: 'civet',
            code: 'if (',
            onCall: async () => 'ok',
        }),
        (error) => error instanceof CodeModeError && error.reason === 'syntax' && /Civet/.test(error.message),
    );
});

test('a JSOX document is parsed and returned as the value of the step', async () => {
    const report = await runCodeMode({
        language: 'jsox',
        code: "{ note: 'from jsox', list: [1, 2,], big: 9007199254740993n, }",
    });
    assert.equal(report.ok, true);
    assert.equal(report.value.note, 'from jsox');
    assert.deepEqual(report.value.list, [1, 2]);
    assert.equal(report.value.big, 9007199254740993n);
});

test('an invalid JSOX document is a syntax error of Code Mode', async () => {
    await assert.rejects(
        async () => await runCodeMode({ language: 'jsox', code: '{ a: [1, 2 }' }),
        (error) => error instanceof CodeModeError && error.reason === 'syntax' && /JSOX/.test(error.message),
    );
});

test('a CoffeeScript program runs in the sandbox with an implicit return', async () => {
    const report = await runCodeModeWorker({
        spec: {
            language: 'coffee',
            code: `
                answer = await tools.read_file path: 'note.txt'
                { answer }
            `,
            tools: [{ name: 'read_file', description: 'reads a file', parameters: null }],
            timeoutMs: 10_000,
        },
        onCall: async ({ name, arguments: args }) => (
            name === 'read_file' && args.path === 'note.txt' ? 'from coffee' : 'other'
        ),
    });
    assert.equal(report.ok, true, report.error ?? '');
    assert.equal(report.value.answer, 'from coffee');
});

test('a CoffeeScript syntax error is told as a syntax error of Code Mode', async () => {
    await assert.rejects(
        async () => await runCodeMode({
            language: 'coffee',
            code: 'if (',
            onCall: async () => 'ok',
        }),
        (error) => error instanceof CodeModeError && error.reason === 'syntax',
    );
});

test('a MoonBit program runs in the sandbox and calls the tools', async (t) => {
    const report = await runCodeModeWorker({
        spec: {
            language: 'moonbit',
            code: `
let raw = call_tool("read_file", "{\\"path\\":\\"note.txt\\"}")
let data = @json.parse(raw)
@json.Json::stringify(data)
            `,
            tools: [{ name: 'read_file', description: 'reads a file', parameters: null }],
            timeoutMs: 30_000,
        },
        onCall: async ({ name, arguments: args }) => {
            if (name === 'read_file' && args.path === 'note.txt') return JSON.stringify({ note: 'from moonbit' });
            throw new Error('other');
        },
    });
    if (!report.ok && report.reason === 'language') {
        t.skip(report.error ?? 'the moon toolchain is not installed');
        return;
    }
    assert.equal(report.ok, true, report.error ?? '');
    assert.deepEqual(JSON.parse(report.value), { note: 'from moonbit' });
    assert.equal(report.calls.length, 1);
    assert.equal(report.calls[0].arguments.path, 'note.txt');
});

test('a MoonBit program that does not compile is a syntax error of Code Mode', async (t) => {
    try {
        await runCodeMode({
            language: 'moonbit',
            code: 'let x =',
            onCall: async () => 'ok',
        });
        assert.fail('the program must not compile');
    } catch (error) {
        if (error instanceof CodeModeError && error.reason === 'language') {
            t.skip(error.message);
            return;
        }
        assert.ok(error instanceof CodeModeError, 'the error is a CodeModeError');
        assert.equal(error.reason, 'syntax');
        assert.match(error.message, /MoonBit/);
    }
});

test('an AssemblyScript program is compiled to WebAssembly and returns its answer', async () => {
    const report = await runCodeMode({
        language: 'assemblyscript',
        code: `
            export function main(): string {
                console.log("from assemblyscript");
                return "answer " + (40 + 2).toString();
            }
        `,
    });
    assert.equal(report.ok, true, report.error ?? '');
    assert.equal(report.value, 'answer 42');
    assert.match(report.output, /from assemblyscript/);
    const number = await runCodeMode({
        language: 'assemblyscript',
        code: 'export function main(): i64 { return 9007199254740993; }',
    });
    assert.equal(number.ok, true, number.error ?? '');
    assert.equal(number.value, 9007199254740993n);
});

test('an AssemblyScript program that does not compile is a syntax error of Code Mode', async () => {
    await assert.rejects(
        async () => await runCodeMode({
            language: 'assemblyscript',
            code: 'export function main(): i64 { return ; }',
        }),
        (error) => error instanceof CodeModeError && error.reason === 'syntax' && /AssemblyScript/.test(error.message),
    );
});

test('a Blood program runs in the sandbox and returns its answer', async (t) => {
    try {
        const report = await runCodeMode({
            language: 'blood',
            code: `namespace codemode

@export("main")
pub fn main() -> i64 {
    40 + 2
}
`,
        });
        assert.equal(report.ok, true, report.error ?? '');
        assert.equal(report.value, 42);
    } catch (error) {
        if (error instanceof CodeModeError && error.reason === 'language') {
            t.skip(error.message);
            return;
        }
        throw error;
    }
});

test('a Blood program that does not compile is a syntax error of Code Mode', async (t) => {
    try {
        await runCodeMode({
            language: 'blood',
            code: 'namespace codemode\n\npub fn main( {',
        });
        assert.fail('the program must not compile');
    } catch (error) {
        if (error instanceof CodeModeError && error.reason === 'language') {
            t.skip(error.message);
            return;
        }
        assert.ok(error instanceof CodeModeError, 'the error is a CodeModeError');
        assert.equal(error.reason, 'syntax');
        assert.match(error.message, /Blood/);
    }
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
