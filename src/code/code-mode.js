/**
 * @file src/code/code-mode.js
 * @module code/code-mode
 * @purpose Code Mode: the model writes a program, and the program runs in a sandbox.
 *
 *   The ordinary cycle of a role asks the model for one tool call at a time. Every call
 *   costs a round trip to the API, and the model has to think about the order of the calls
 *   instead of about the work. Code Mode gives the model the whole step at once: it writes
 *   a program, the program calls the tools by itself, and the model reads the result.
 *
 *   The program does not run where the model writes it. It runs in a **sandbox** — a realm
 *   of `node:vm` inside a worker thread of its own:
 *
 *   - The realm is fresh: the program sees no global of the house, and it has no
 *     `process`, no `require`, no `Buffer` and no `fetch` unless the parent gives them.
 *   - The worker is a crash domain of its own: a program that hangs in an endless loop is
 *     stopped by `terminate()`, and the parent lives. (`node:vm` alone cannot stop a loop
 *     that never yields: only the worker can.)
 *   - The tools of the parent stay the tools of the parent: the sandbox holds *proxies*,
 *     and every call travels back to the parent, which runs it with its own rights and its
 *     own rules. The sandbox never touches a file by itself.
 *
 *   The memory of the house is available to the program too: the **RAM-FS** (a file system
 *   in the memory), the **shared block** (one `SharedArrayBuffer` the parent and the
 *   sandbox see at the same time, without a copy) and `allocate()` — a block of 1 GB,
 *   2 GB, 4 GB or 8 GB of address space, taken when the bytes are written and not before.
 *
 *   The stdio of the program is real: what it writes comes back as the output of the run,
 *   and the stdin of the sandbox is readable by the program.
 *
 *   The sandbox is a **guardrail, not a security boundary**. It keeps a careless program
 *   from touching the machine, and it keeps a runaway program from taking the parent with
 *   it. It is not a jail against a program that means harm.
 *
 *   The rule that keeps the realm a realm: **no object of the host is ever a property of
 *   the context**. A host function or a host object inside the context is an escape hatch
 *   — `hostFn.constructor.constructor('return process')()` walks straight out of the
 *   realm. The host reaches the program only through facades that return primitives, and
 *   the facades live in the closure of the install script, where the program cannot see
 *   them.
 *
 * @depends node:vm, node:worker_threads, node:path, node:url, memory/protocol, fs/ramdisk
 * @usedBy agent/code-mode, client/interface
 * @exports CODE_MODE_VERSION, CODE_MODE_LIMITS, CODE_MODE_LANGUAGES, CodeModeError,
 *          normalizeCodeModeLanguage, createCodeModeSpec, normalizeCodeMode, runCodeMode,
 *          runCodeModeWorker, codeModeMain, startCodeModeWorker, codeModeEntry
 * @ai.tags house, code-mode, sandbox, vm, worker
 * @ai.hint io
 */

import { Worker, parentPort, workerData } from 'node:worker_threads';
import vm from 'node:vm';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { createFrame, isFrame } from '../memory/protocol.js';
import { createRamdiskFileSystem, createSharedByteCache, allocateMemory, RAMDISK_LIMITS } from '../fs/ramdisk.js';
import { createLibraryBridge } from './code-libraries.js';
import {
    createVfs,
    vfsReadBytes,
    vfsWriteBytes,
    vfsReaddir,
    vfsStat,
    vfsTarget,
} from './code-vfs.js';
import fs from 'node:fs';

/**
 * The version of the contract of Code Mode.
 */
export const CODE_MODE_VERSION = 1;

/**
 * The default name of the file of the sandbox.
 *
 * Every package of the house keeps its own name for the file, so the bin of one package
 * never runs the sandbox of another. The package says its own name — see
 * `codeModeEntry()` and the `entry` option of `runCodeModeWorker()`.
 */
export const CODE_MODE_ENTRY_NAME = 'ai-code-mode-worker.js';

/**
 * The way from the module of Code Mode to the root of the package.
 *
 * The module lives in `src/code/` of the shared package, so the root of the package is
 * two levels up. A package that keeps the module deeper says so here.
 */
export const CODE_MODE_ENTRY_DEPTH = Object.freeze(['..', '..']);

/**
 * The header of the shared block of the house.
 *
 * The first word of the block holds the number of the bytes in it, so the data starts
 * after it: the view of the program starts there too, and the offsets of the program are
 * the offsets of the parent.
 */
const SHARED_HEADER_BYTES = 4;

/** The limits of Code Mode. */
export const CODE_MODE_LIMITS = Object.freeze({
    /** The time one program may run, in milliseconds. */
    timeoutMs: 60_000,
    /** The cap of the output of one program, in bytes. */
    outputBytes: 256 * 1024,
    /** The biggest block of memory a program may allocate, in bytes (8 GB). */
    maxBytes: RAMDISK_LIMITS.maxBytes,
    /** The biggest file of the RAM-FS, in bytes. */
    maxFileBytes: RAMDISK_LIMITS.maxFileBytes,
    /** The number of the calls of the tools one program may make. */
    maxCalls: 200,
    /** The cap of the stdin of the sandbox, in bytes. */
    stdinBytes: 64 * 1024,
});

/** The languages of a program of Code Mode. */
export const CODE_MODE_LANGUAGES = Object.freeze([
    'js', 'typescript', 'coffee', 'civet', 'moonbit', 'assemblyscript', 'blood', 'jsox',
]);

/**
 * Normalize the language of a Code Mode program.
 *
 * `js` (the default), `typescript` / `ts` / `mts` / `cts`, `coffee` / `coffeescript`,
 * `civet`, `moonbit` / `moon` / `mbt`, `assemblyscript` / `assembly-script` / `assembly` /
 * `as`, `blood` / `bloodlang` / `blood-lang` and `jsox` are the names the model and the
 * config may use. An unknown language stays JavaScript: the program is not silently
 * compiled as another language.
 * @param {string|null|undefined} language
 * @returns {'js'|'typescript'|'coffee'|'civet'|'moonbit'|'assemblyscript'|'blood'|'jsox'}
 * @exports
 * @ai.hint pure
 */
export function normalizeCodeModeLanguage(language) {
    const name = String(language ?? '').trim().toLowerCase();
    if (name === 'typescript' || name === 'ts' || name === 'mts' || name === 'cts') return 'typescript';
    if (name === 'coffee' || name === 'coffeescript') return 'coffee';
    if (name === 'civet' || name === 'civetlang') return 'civet';
    if (name === 'moonbit' || name === 'moon' || name === 'mbt') return 'moonbit';
    if (name === 'assemblyscript' || name === 'assembly-script' || name === 'assembly' || name === 'as') return 'assemblyscript';
    if (name === 'blood' || name === 'bloodlang' || name === 'blood-lang') return 'blood';
    if (name === 'jsox' || name === 'js0n') return 'jsox';
    return 'js';
}

/**
 * The error of Code Mode: the code did not run, or it did not finish.
 *
 * The error carries the reason of the failure in a stable word, so the caller may tell a
 * timeout from a syntax error from a refused tool call without reading the message.
 */
export class CodeModeError extends Error {
    /**
     * @param {string} message what happened
     * @param {{ reason?: string, code?: string|null, stack?: string|null }} [details]
     */
    constructor(message, { reason = 'failed', code = null, stack = null } = {}) {
        super(message);
        this.name = 'CodeModeError';
        this.reason = reason;
        this.code = code;
        this.stack = stack ?? null;
    }
}

/**
 * The entry of the sandbox of Code Mode.
 *
 * The path is resolved from this module: the sandbox lives in `bin/` of the package, and
 * the package is found from the module itself. A package of the house that keeps its own
 * name for the file passes it.
 *
 * **The sandbox of the shared package is the sandbox of the house.** The module lives in
 * `src/code/`, so the root of the package is two levels up and the file of the sandbox
 * is `bin/ai-code-mode-worker.js`. A package that wants its own sandbox says it
 * explicitly — the name and the depth are arguments, not constants of the module.
 *
 * @param {string} [name] the name of the file of the sandbox
 * @param {ReadonlyArray<string>} [depth] the way from this module to the root of the package
 * @returns {string} the absolute path
 * @exports
 * @ai.hint pure
 */
export function codeModeEntry(name = CODE_MODE_ENTRY_NAME, depth = CODE_MODE_ENTRY_DEPTH) {
    return path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        ...depth,
        'bin',
        name,
    );
}

/**
 * The spec of one run of Code Mode.
 *
 * The spec says what the program may do: the code to run, the tools it may call, the
 * memory it may use and the time it may take.
 *
 * @param {{ code?: string, language?: string|null, tools?: object[]|string[], timeoutMs?: number, outputBytes?: number,
 *   ramdiskBytes?: number, cacheBytes?: number, shared?: SharedArrayBuffer|null,
 *   allowAllocate?: boolean, stdin?: string }} [raw]
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function createCodeModeSpec(raw = {}) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const timeoutMs = Number.isSafeInteger(source.timeoutMs) && source.timeoutMs > 0
        ? source.timeoutMs
        : CODE_MODE_LIMITS.timeoutMs;
    const outputBytes = Number.isSafeInteger(source.outputBytes) && source.outputBytes > 0
        ? source.outputBytes
        : CODE_MODE_LIMITS.outputBytes;
    return {
        version: CODE_MODE_VERSION,
        code: typeof source.code === 'string' ? source.code : '',
        // The language of the program: `js` (the default), `typescript` (TypeScript:
        // erasable syntax through the native type stripping of Node.js, the full syntax
        // through TypeScript 7.1+), `coffee` (CoffeeScript 2, compiled to JavaScript
        // before it enters the realm), `civet` (Civet, compiled to JavaScript on the host
        // side), `moonbit` (compiled to JavaScript by the moon toolchain on the host
        // side), `assemblyscript` (compiled to WebAssembly by the assemblyscript compiler),
        // `blood` (compiled to WebAssembly by the blood toolchain) or `jsox` (a JSOX data
        // document parsed and returned).
        language: normalizeCodeModeLanguage(source.language),
        // The catalogue of the tools: the names, and the description of every one of them.
        tools: Array.isArray(source.tools)
            ? source.tools.map((item) => (typeof item === 'string'
                ? { name: item.trim(), description: '', parameters: null }
                : {
                    name: String(item?.name ?? '').trim(),
                    description: String(item?.description ?? ''),
                    parameters: item?.parameters && typeof item.parameters === 'object' ? item.parameters : null,
                })).filter((item) => item.name)
            : [],
        timeoutMs,
        outputBytes,
        ramdiskBytes: Number.isSafeInteger(source.ramdiskBytes) && source.ramdiskBytes > 0
            ? source.ramdiskBytes
            : CODE_MODE_LIMITS.maxFileBytes,
        cacheBytes: Number.isSafeInteger(source.cacheBytes) && source.cacheBytes > 0
            ? source.cacheBytes
            : 64 * 1024 * 1024,
        // The shared block: the parent and the sandbox see the same bytes, and neither of
        // them copies them.
        shared: source.shared instanceof SharedArrayBuffer ? source.shared : null,
        // May the program allocate a block of memory? The block is virtual memory: the
        // pages are taken when the bytes are written.
        allowAllocate: source.allowAllocate !== false,
        // The stdin of the sandbox: the program reads it with `stdin.read()`.
        stdin: typeof source.stdin === 'string' ? source.stdin : '',
        // The libraries the program may use: canvas, the wasm of ImageMagick, openvector.
        // Null means all of them — the ones this package really has.
        libraries: Array.isArray(source.libraries)
            ? source.libraries.map((item) => String(item ?? '').trim()).filter(Boolean)
            : null,
        // The facilities of the host: the calls the house offers and the libraries do not.
        // They travel as names, and the host holds the functions behind them.
        facilities: Array.isArray(source.facilities)
            ? source.facilities.map((item) => String(item ?? '').trim()).filter(Boolean)
            : [],
        // The virtual file system: `node:vfs` в памяти, с формой `node:fs`.
        // Модуль экспериментальный, и без него песочница работает и без VFS.
        vfs: source.vfs === true,
        // The key of the program in the cache of the house: хеш текста программы и
        // набора её инструментов. Пустой — программа не кешируется.
        cacheKey: typeof source.cacheKey === 'string' ? source.cacheKey : null,
        // What every facility takes: the names travel alone, and the description travels
        // beside them, so the catalogue of the program may tell the model what a call does.
        facilityDescriptions: source.facilityDescriptions && typeof source.facilityDescriptions === 'object'
            && !Array.isArray(source.facilityDescriptions)
            ? Object.fromEntries(Object.entries(source.facilityDescriptions).map(([key, value]) => [
                String(key ?? '').trim(),
                {
                    summary: String(value?.summary ?? value?.description ?? ''),
                    arguments: value?.arguments && typeof value.arguments === 'object' ? value.arguments : {},
                },
            ]).filter(([key]) => key))
            : {},
    };
}

/**
 * Normalize the spec of Code Mode: every field has a default, and the wrong type never
 * throws — a spec that names nothing is a spec of nothing.
 *
 * @param {object} raw the spec as the parent wrote it
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function normalizeCodeMode(raw = {}) {
    return createCodeModeSpec(raw);
}

/**
 * The install script of the realm.
 *
 * The script runs inside the realm and takes the host bridge as its only argument. Its own
 * scope is script-local: the bridge, the views and the helpers stay out of the reach of
 * the program, and only the facades it installs are global.
 *
 * Every facade returns a primitive. A host object crossing the border would be an escape
 * hatch, so the bytes travel as base64 and the answers as JSON.
 *
 * **The script is a template literal, and the backtick closes it.** A backtick in a
 * comment of the script breaks the module of the house — и тихо, при первом же
 * `node --check`. Поэтому скрипт собирается из кусков, и обратные кавычки в нём
 * запрещены: `assertNoBacktick` проверяет это при загрузке модуля.
 *
 * @type {string}
 * @ai.hint pure
 */
const REALM_SCRIPT = `(function (host) {
    'use strict';

    const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

    const toBase64 = (bytes) => {
        const raw = String.fromCharCode.apply(null, Array.from(bytes ?? []));
        let out = '';
        for (let i = 0; i < raw.length; i += 3) {
            const a = raw.charCodeAt(i);
            const b = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
            const c = i + 2 < raw.length ? raw.charCodeAt(i + 2) : 0;
            const n = (a << 16) | (b << 8) | c;
            out += CHARS[(n >> 18) & 63] + CHARS[(n >> 12) & 63];
            out += i + 1 < raw.length ? CHARS[(n >> 6) & 63] : '=';
            out += i + 2 < raw.length ? CHARS[n & 63] : '=';
        }
        return out;
    };

    const fromBase64 = (text) => {
        const raw = String(text ?? '').replace(/[^A-Za-z0-9+/=]/g, '');
        const out = [];
        for (let i = 0; i < raw.length; i += 4) {
            const n = (CHARS.indexOf(raw[i]) << 18)
                | (CHARS.indexOf(raw[i + 1]) << 12)
                | ((raw[i + 2] === '=' ? 0 : CHARS.indexOf(raw[i + 2])) << 6)
                | (raw[i + 3] === '=' ? 0 : CHARS.indexOf(raw[i + 3]));
            out.push((n >> 16) & 255);
            if (raw[i + 2] !== '=') out.push((n >> 8) & 255);
            if (raw[i + 3] !== '=') out.push(n & 255);
        }
        return Uint8Array.from(out);
    };

    const text = (value) => {
        if (typeof value === 'string') return value;
        if (value instanceof Error) return value.name + ': ' + value.message;
        try {
            const encoded = JSON.stringify(value);
            return encoded === undefined ? String(value) : encoded;
        } catch {
            return String(value);
        }
    };

    // The output of the program: it goes to the parent.
    const line = (...args) => host.log(args.map(text).join(' '));
    const errLine = (...args) => host.err(args.map(text).join(' '));
    globalThis.console = Object.freeze({
        log: line,
        info: line,
        debug: line,
        // The warnings and the errors of the program go to the error output: the parent
        // tells them apart from the ordinary output.
        warn: errLine,
        error: errLine,
    });
    globalThis.stdout = Object.freeze({ write: (value) => host.out(text(value)) });
    globalThis.stderr = Object.freeze({ write: (value) => host.err(text(value)) });
    globalThis.stdin = Object.freeze({
        read: () => host.in(),
        readAll: () => host.in(),
    });

    // The encoders of the realm: the globals of the host are not here.
    globalThis.TextEncoder = class TextEncoder {
        encode(input) {
            const s = String(input ?? '');
            const out = new Uint8Array(s.length);
            for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i) & 0xff;
            return out;
        }
    };
    globalThis.TextDecoder = class TextDecoder {
        decode(input) {
            const bytes = Uint8Array.from(input ?? []);
            let out = '';
            for (const byte of bytes) out += String.fromCharCode(byte);
            return out;
        }
    };
    globalThis.btoa = (value) => toBase64(
        Uint8Array.from(String(value ?? ''), (c) => c.charCodeAt(0) & 0xff),
    );
    globalThis.atob = (value) => String.fromCharCode.apply(null, Array.from(fromBase64(value)));

    // The catalogue of the tools: the program may ask what it may call.
    const catalogue = JSON.parse(host.catalogue);
    const byName = new Map(catalogue.map((entry) => [entry.name, entry]));
    const proxies = {};
    for (const entry of catalogue) {
        proxies[entry.name] = async (...args) => {
            const first = args[0];
            const payload = first && typeof first === 'object' && !Array.isArray(first) ? first : {};
            const envelope = JSON.parse(await host.call(entry.name, JSON.stringify(payload)));
            if (!envelope.ok) throw new Error(envelope.error || 'The tool failed.');
            return envelope.value;
        };
    }
    globalThis.tools = Object.freeze(proxies);
    globalThis.catalogue = Object.freeze({
        names: Object.freeze(catalogue.map((entry) => entry.name)),
        describe: (name) => byName.get(String(name ?? '')) ?? null,
    });

    // The bridge of the MoonBit program: the MoonBit compiler runs on the host side,
    // and the generated JavaScript lives in this realm. It calls the tool by name and
    // gets a string: the text of the tool, or JSON for an object. The report and the
    // failure travel back to the host as plain strings.
    globalThis.__codeModeCall = async (name, argsJson) => {
        const envelope = JSON.parse(await host.call(String(name ?? ''), String(argsJson ?? '{}')));
        if (!envelope.ok) throw new Error(envelope.error || 'The tool failed.');
        const value = envelope.value;
        if (typeof value === 'string') return value;
        return JSON.stringify(value === undefined ? null : value);
    };
    globalThis.__codeModeReport = (value) => host.report(String(value ?? ''));
    globalThis.__codeModeFail = (message) => host.fail(String(message ?? ''));

    // The libraries of the house: canvas, the wasm of ImageMagick, openvector.
    //
    // The realm cannot load a module at all, so the program names a call and the host
    // runs it. A native handle never leaves the host: it stays in a table there, and the
    // program holds an opaque id for it. Nothing of the host crosses the border — only
    // plain data, both ways.
    const library = {
        // The catalogue: the libraries that are here and the calls they offer.
        catalog: async () => JSON.parse(await host.libraryCatalog()),
        // One call: the library and its member, or the member of a handle.
        //
        // The answer of a call is the plain data of it. A native object — a canvas, a
        // document — comes back as an id, and that id is the beginning of the path of the
        // next call: the handle stays on the host side.
        call: async (path, args) => {
            const answer = JSON.parse(await host.libraryCall(
                String(path ?? ''),
                JSON.stringify(args ?? []),
            ));
            if (!answer || answer.ok !== true) {
                const error = new Error(answer?.error ?? 'the call failed');
                error.failed = true;
                throw error;
            }
            // The answer of a library is the value of the call. The answer of a facility
            // is data, and the worker has already read it back from the JSON.
            return answer.value ?? null;
        },
        // The bytes of an answer: the answer carries them as base64.
        bytes: (b64) => fromBase64(String(b64 ?? '')),
        base64: (bytes) => toBase64(Uint8Array.from(bytes ?? [])),
        text: (b64) => String.fromCharCode.apply(null, Array.from(fromBase64(String(b64 ?? '')))),
        // The bytes of an argument: a native module wants a Buffer, and the realm has
        // none — so the bytes travel as base64 and the host makes the Buffer.
        buffer: (bytes) => ({ bytes: toBase64(Uint8Array.from(bytes ?? [])) }),
    };
    globalThis.library = Object.freeze(library);

    // A block of memory: the pages are taken when the bytes are written, not before.
    // The block is made inside the realm, so it is a realm object and not a door back to
    // the host.
    globalThis.allocate = (bytes) => {
        const wanted = Math.max(0, Math.round(Number(bytes) || 0));
        const ceiling = Number(host.maxBytes());
        if (wanted > ceiling) {
            throw new Error('The block of ' + wanted + ' bytes is over the ceiling of ' + ceiling + '.');
        }
        const buffer = new SharedArrayBuffer(wanted);
        return { buffer, bytes: new Uint8Array(buffer), capacityBytes: wanted };
    };

    // The file system in the memory: the same shape as the file system of the access.
    const state = (info) => (info ? {
        size: info.size,
        isDirectory: info.isDirectory,
        isFile: info.isFile,
        isSymbolicLink: info.isSymbolicLink,
        mtimeMs: info.mtimeMs,
    } : null);
    globalThis.fs = Object.freeze({
        readFile: async (target) => fromBase64(await host.fsRead(String(target ?? ''))),
        writeFile: async (target, bytes) => {
            await host.fsWrite(String(target ?? ''), toBase64(Uint8Array.from(bytes ?? [])));
        },
        // **Текст — отдельно от байтов.** Превращение строки в массив байт даёт коды
        // символов, а не UTF-8: программа пишет текст, и текст должен лечь в файл
        // символов, а не UTF-8. Поэтому у файловой системы есть и writeText.
        writeText: async (target, text) => {
            await host.fsWriteText(String(target ?? ''), String(text ?? ''));
        },
        readText: async (target) => {
            const bytes = fromBase64(await host.fsRead(String(target ?? '')));
            let out = '';
            for (const byte of bytes) out += String.fromCharCode(byte);
            return out;
        },
        readdir: async (target) => JSON.parse(await host.fsReaddir(String(target ?? ''))).map(
            // The listing is the **names**: the house's file system answers with the full
            // state of every entry, and the program wants the names — как у node:fs.
            (entry) => (typeof entry === 'string' ? entry : String(entry?.name ?? '')),
        ),
        stat: async (target) => state(JSON.parse(await host.fsStat(String(target ?? '')))),
        lstat: async (target) => state(JSON.parse(await host.fsLstat(String(target ?? '')))),
        realpath: async (target) => await host.fsRealpath(String(target ?? '')),
        unlink: async (target) => { await host.fsUnlink(String(target ?? '')); },
        mkdir: async (target, options) => {
            await host.fsMkdir(String(target ?? ''), options?.recursive === true);
        },
        rename: async (from, to) => { await host.fsRename(String(from ?? ''), String(to ?? '')); },
        copy: async (from, to, options) => {
            await host.fsCopy(
                String(from ?? ''),
                String(to ?? ''),
                options?.recursive !== false,
                options?.force === true,
            );
        },
        used: async () => Number(await host.fsUsed()),
        // **Where the code lives.** The file system of the house is flat: the memory
        // first, the disk after. So every path carries a note — 'ram' or 'disk' — and
        // the program may ask for the code of the memory only.
        note: async (target) => {
            // The note lives in the parent: the memory of the run is there, and the
            // worker is a thread of its own. So the question travels as a facility.
            const answer = await host.facility('flat/note', { path: String(target ?? '') });
            const text = typeof answer === 'string' ? answer : '';
            return text === 'ram' || text === 'disk' ? text : 'disk';
        },
        // **The card of the preload:** how much of the project is in the memory, and
        // how much is still on the disk.
        card: async () => {
            const answer = await host.facility('flat/card', {});
            return answer && typeof answer === 'object' ? answer : { files: 0, bytes: 0, spilled: 0, cap: 0 };
        },
    });

    // The virtual file system: the shape of node:fs, в памяти.
    //
    // **VFS и RAM — разные инструменты.** RAM — это данные программы: текст, который
    // она читает, и байты, которые она пишет. VFS — это настоящая файловая система:
    // у неё есть дескрипторы, потоки и, главное, из неё **загружаются модули**.
    //
    // Всё, что VFS отдаёт, — простые данные: байты едут как base64, состояние файла
    // как простой объект. Ничего из VFS через границу не идёт.
    // The state of a file of the VFS: the house sends the flags as they are, and the
    // realm reads them as the flags — не как вызовы.
    const vfsState = (info) => (info ? {
        size: info.size,
        isDirectory: info.isDirectory,
        isFile: info.isFile,
        isSymbolicLink: info.isSymbolicLink,
        mtimeMs: info.mtimeMs,
    } : null);
    const vfs = host.vfsAvailable ? Object.freeze({
        available: true,
        // Точка монтирования: под ней лежат файлы VFS, и оттуда грузятся модули.
        mountPoint: String(host.vfsMountPoint()),
        root: String(host.vfsRoot()),
        // The asynchronous calls: the shape of node:fs.
        readFile: async (target) => fromBase64(await host.vfsRead(String(target ?? ''))),
        writeFile: async (target, bytes) => {
            await host.vfsWrite(String(target ?? ''), toBase64(Uint8Array.from(bytes ?? [])));
        },
        // **Текст — отдельно от байтов.** Превращение строки в массив байт даёт коды
        // символов, а не UTF-8: программа пишет текст, и текст должен лечь в файл
        // символов, а не UTF-8. Поэтому у VFS есть и writeText.
        writeText: async (target, text) => {
            await host.vfsWriteText(String(target ?? ''), String(text ?? ''));
        },
        readText: async (target) => {
            const bytes = fromBase64(await host.vfsRead(String(target ?? '')));
            let out = '';
            for (const byte of bytes) out += String.fromCharCode(byte);
            return out;
        },
        appendFile: async (target, bytes) => {
            await host.vfsAppend(String(target ?? ''), toBase64(Uint8Array.from(bytes ?? [])));
        },
        readdir: async (target) => JSON.parse(await host.vfsReaddir(String(target ?? ''))),
        mkdir: async (target, options) => {
            await host.vfsMkdir(String(target ?? ''), options?.recursive === true);
        },
        rmdir: async (target) => { await host.vfsRmdir(String(target ?? '')); },
        unlink: async (target) => { await host.vfsUnlink(String(target ?? '')); },
        rename: async (from, to) => { await host.vfsRename(String(from ?? ''), String(to ?? '')); },
        copyFile: async (from, to) => { await host.vfsCopyFile(String(from ?? ''), String(to ?? '')); },
        stat: async (target) => vfsState(JSON.parse(await host.vfsStat(String(target ?? '')))),
        lstat: async (target) => vfsState(JSON.parse(await host.vfsStat(String(target ?? '')))),
        exists: async (target) => await host.vfsExists(String(target ?? '')),
        realpath: async (target) => await host.vfsRealpath(String(target ?? '')),
        access: async (target) => { await host.vfsAccess(String(target ?? '')); },
        rm: async (target, options) => {
            await host.vfsRm(String(target ?? ''), options?.recursive === true);
        },
        truncate: async (target, length) => {
            await host.vfsTruncate(String(target ?? ''), Number(length) || 0);
        },
        // The synchronous calls: the same shape, without the await.
        readFileSync: (target) => fromBase64(host.vfsReadSync(String(target ?? ''))),
        writeFileSync: (target, bytes) => {
            host.vfsWriteSync(String(target ?? ''), toBase64(Uint8Array.from(bytes ?? [])));
        },
        // **Текст — отдельно от байтов,** и здесь тоже: превращение строки в массив байт
        // даёт коды символов, а не UTF-8.
        writeTextSync: (target, text) => {
            host.vfsWriteTextSync(String(target ?? ''), String(text ?? ''));
        },
        readTextSync: (target) => {
            const bytes = fromBase64(host.vfsReadSync(String(target ?? '')));
            let out = '';
            for (const byte of bytes) out += String.fromCharCode(byte);
            return out;
        },
        readdirSync: (target) => JSON.parse(host.vfsReaddirSync(String(target ?? ''))),
        mkdirSync: (target, options) => {
            host.vfsMkdirSync(String(target ?? ''), options?.recursive === true);
        },
        existsSync: (target) => host.vfsExistsSync(String(target ?? '')),
        statSync: (target) => vfsState(JSON.parse(host.vfsStatSync(String(target ?? '')))),
    }) : Object.freeze({
        // The VFS is not here: программа должна знать это, а не гадать.
        available: false,
        reason: 'The virtual file system is not available in this Node.js.',
    });
    globalThis.vfs = vfs;

    // The shared block: the parent and the program see the same bytes.
    //
    // The buffer of the house comes into the realm as an argument of the script, so the
    // realm makes its OWN typed arrays over the very same memory: one memory, no copy.
    // The data of the block starts after the word that holds its length, so the view of
    // the realm starts there too — the offsets of the program are the offsets of the
    // parent.
    //
    // The one door back to the host is the 'buffer' property, and it is shadowed — the
    // program sees no buffer at all, and the bytes it writes still land in the memory of
    // the house.
    const raw = host.sharedBuffer();
    const offset = Number(host.sharedOffset());
    const length = Number(host.sharedLength());
    const view = raw ? new Uint8Array(raw, offset, length) : null;
    const ints = raw ? new Int32Array(raw, offset, Math.floor(length / 4)) : null;
    if (view) {
        Object.defineProperty(view, 'buffer', { value: undefined, enumerable: false, configurable: false });
        Object.defineProperty(ints, 'buffer', { value: undefined, enumerable: false, configurable: false });
    }
    globalThis.shared = Object.freeze({
        view,
        ints,
        capacity: () => (view ? view.byteLength : 0),
        // The bytes travel as base64, so no host object crosses the border.
        read: async (offset, length) => fromBase64(await host.sharedRead(offset | 0, length | 0)),
        write: async (offset, bytes) => {
            await host.sharedWrite(offset | 0, toBase64(Uint8Array.from(bytes ?? [])));
        },
        release: async () => { await host.sharedRelease(); },
        available: async (count) => String(await host.sharedAvailable(count | 0)) === 'true',
    });
})`;

/**
 * The guard of the script: **ни одной обратной кавычки внутри**.
 *
 * Скрипт — это шаблонный литерал, и обратная кавычка закрыла бы его. Случится это
 * в комментарии, и модуль дома перестанет разбираться: тихо, при первом же
 * `node --check`. Поэтому проверка стоит здесь, при загрузке модуля: ошибка видна
 * сразу, а не в песочнице и не в чужом пакете.
 */
if (REALM_SCRIPT.slice(1).includes(String.fromCharCode(96))) {
    throw new Error('The script of the realm holds a backtick: it would close the literal.');
}

/**
 * The name of the tool that runs a program of Code Mode.
 *
 * The name is the same in every package of the house: the model learns it once.
 */
export const CODE_MODE_TOOL = 'code_mode';

/** The package manifest of the MoonBit program of Code Mode. */
const MOONBIT_PKG = `import {
  "moonbitlang/core/builtin",
  "moonbitlang/core/string",
  "moonbitlang/core/async",
  "moonbitlang/core/async/js_async",
  "moonbitlang/core/json",
}

pkgtype(kind: "executable")
`;

/** The package manifest of the Blood program of Code Mode. */
const BLOOD_PACKAGE = `Package {
    name: "codemode-blood"
    src: "."
    entry: "codemode.main"
    caps: []
    ffi: Ffi { symbols: ["main"] }
}
`;

/**
 * The prelude of the MoonBit program.
 *
 * The generated JavaScript runs in the realm, so the prelude calls the two bridges that
 * the realm installs: `__codeModeCall` for a tool and `__codeModeReport` for the answer.
 * `call_tool(name, args)` awaits the tool and answers with a string — the text of the
 * tool, or JSON for an object.
 */
const MOONBIT_PRELUDE = `///|
extern "js" fn __code_mode_call(name : String, args : String) -> @js_async.Promise[String] =
  #| (name, args) => globalThis.__codeModeCall(name, args)

///|
extern "js" fn __code_mode_report(value : String) -> Unit =
  #| (value) => globalThis.__codeModeReport(value)

///|
extern "js" fn __code_mode_fail(message : String) -> Unit =
  #| (message) => globalThis.__codeModeFail(message)

///|
async fn call_tool(name : String, args : String) -> String {
  @js_async.Promise::wait(__code_mode_call(name, args))
}

///|
async fn main {
  let answer = __program()
  __code_mode_report(answer)
}
`;

/**
 * Wrap the body of the MoonBit program into the function the prelude calls.
 *
 * The model writes the body of an async function whose answer is a String. The `try`
 * turns a raised error of the program into the failure of the run instead of a crash of
 * the sandbox.
 * @param {string} source
 * @returns {string}
 */
function moonBitProgramSource(source) {
    const body = String(source ?? '')
        .split(/\r?\n/)
        .map((line) => (line ? `    ${line}` : line))
        .join('\n');
    return `async fn __program() -> String {\n  try {\n${body}\n  } catch {\n    e => {\n      __code_mode_fail(e.to_string())\n      ""\n    }\n  }\n}\n`;
}

/**
 * Find the MoonBit toolchain.
 *
 * The installer puts it into `~/.moon/bin`, which is not always in PATH. The explicit
 * `U2AI_MOON_BIN` / `MOON_BIN` wins; then `MOON_HOME`; then the default home; then the
 * bare name, which lets the system PATH answer.
 * @returns {string}
 */
function moonBitBinary() {
    const explicit = String(process.env.U2AI_MOON_BIN ?? process.env.MOON_BIN ?? '').trim();
    if (explicit) return explicit;
    const bin = process.env.MOON_HOME
        ? path.join(process.env.MOON_HOME, 'bin')
        : path.join(os.homedir(), '.moon', 'bin');
    const exe = process.platform === 'win32' ? 'moon.exe' : 'moon';
    const candidate = path.join(bin, exe);
    return fs.existsSync(candidate) ? candidate : exe;
}

/**
 * Run `moon` and collect its output.
 * @param {string} binary
 * @param {string[]} args
 * @param {string} cwd
 * @param {object} env
 * @returns {Promise<{ ok: boolean, code: string|number, message: string, output: string }>}
 */
function runMoonBuild(binary, args, cwd, env) {
    return new Promise((resolve) => {
        execFile(binary, args, {
            cwd,
            env,
            timeout: 120_000,
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
        }, (error, stdout, stderr) => {
            resolve({
                ok: !error,
                code: error?.code ?? 0,
                message: error?.message ?? '',
                output: [String(stdout ?? ''), String(stderr ?? '')]
                    .filter((line) => line.trim())
                    .join('\n')
                    .trim(),
            });
        });
    });
}

/**
 * The error of the MoonBit toolchain when its working directory lies on a volume the
 * runtime cannot canonicalize.
 *
 * The RAM disk of the house (`R:`) is one such volume: `TEMP` points at it, the module is
 * created there, and `moon build` fails with `os error 1005` before it reads a line of the
 * program. Such a failure is not a syntax error of the program: the build is tried again
 * in the next directory.
 * @param {unknown} text
 * @returns {boolean}
 * @ai.hint pure
 */
function isMoonBitVolumeError(text) {
    return /failed to resolve current directory|volume does not contain a recognized file system|os error 1005/i
        .test(String(text ?? ''));
}

/**
 * The directories where the temporary MoonBit module may live.
 *
 * The temporary directory of the process comes first; on Windows the usual user and
 * system temp directories follow, so a RAM disk or another unusual volume does not stop
 * the compiler. Only directories that exist are returned.
 * @returns {string[]}
 * @ai.hint pure
 */
function moonBitTempBases() {
    const bases = [os.tmpdir()];
    if (process.platform === 'win32') {
        const local = process.env.LOCALAPPDATA
            || (os.homedir() ? path.join(os.homedir(), 'AppData', 'Local') : null);
        if (local) bases.push(path.join(local, 'Temp'));
        const systemRoot = process.env.SystemRoot || process.env.windir;
        if (systemRoot) bases.push(path.join(systemRoot, 'Temp'));
        if (os.homedir()) bases.push(os.homedir());
    }
    const seen = new Set();
    const out = [];
    for (const base of bases) {
        if (!base) continue;
        const resolved = path.resolve(base);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        if (fs.existsSync(resolved)) out.push(resolved);
    }
    return out;
}

/**
 * Compile a MoonBit program to JavaScript on the host side.
 *
 * The compiler runs in a temporary module of its own, and the generated JavaScript is
 * read back and handed to the realm. The temporary module is removed in every case.
 * @param {string} source the body of the MoonBit program
 * @returns {Promise<string>} the JavaScript of the program
 */
async function compileMoonBitProgram(source) {
    const binary = moonBitBinary();
    const env = { ...process.env };
    if (path.isAbsolute(binary)) {
        const dir = path.dirname(binary);
        const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
        env[key] = `${dir}${path.delimiter}${env[key] ?? ''}`;
    }
    const bases = moonBitTempBases();
    if (!bases.length) bases.push(os.tmpdir());
    let volumeError = null;
    for (const [index, base] of bases.entries()) {
        const root = await mkdtemp(path.join(base, 'u2ai-moonbit-'));
        try {
            await writeFile(
                path.join(root, 'moon.mod'),
                'name = "codemode/program"\nversion = "0.1.0"\npreferred_target = "js"\n',
                'utf8',
            );
            const pkg = path.join(root, 'cmd', 'main');
            await mkdir(pkg, { recursive: true });
            await writeFile(path.join(pkg, 'moon.pkg'), MOONBIT_PKG, 'utf8');
            await writeFile(path.join(pkg, 'main.mbt'), MOONBIT_PRELUDE, 'utf8');
            await writeFile(path.join(pkg, 'program.mbt'), moonBitProgramSource(source), 'utf8');
            const built = await runMoonBuild(binary, ['build', '--target', 'js'], root, env);
            if (!built.ok) {
                if (built.code === 'ENOENT' || /ENOENT/.test(built.message)) {
                    throw new CodeModeError(
                        'The language moonbit needs the moon toolchain, and it is not installed.',
                        { reason: 'language' },
                    );
                }
                const output = built.output || built.message;
                if (isMoonBitVolumeError(output) && index < bases.length - 1) {
                    volumeError = output;
                    continue;
                }
                throw new CodeModeError(
                    `The MoonBit program is not valid:\n${output}`,
                    { reason: 'syntax' },
                );
            }
            return await readFile(
                path.join(root, '_build', 'js', 'debug', 'build', 'cmd', 'main', 'main.js'),
                'utf8',
            );
        } finally {
            await rm(root, { recursive: true, force: true }).catch(() => {});
        }
    }
    throw new CodeModeError(
        `The MoonBit program is not valid:\n${volumeError ?? 'no temporary directory was usable'}`,
        { reason: 'syntax' },
    );
}

/**
 * Find the Blood toolchain.
 *
 * The installer puts it into `~/.blood/bin` (or `%LOCALAPPDATA%/Programs/Blood/bin` on
 * Windows), which is not always in PATH. The explicit `U2AI_BLOOD_BIN` / `BLOOD_BIN`
 * wins; then `BLOOD_HOME`; then the default homes; then the bare name, which lets the
 * system PATH answer.
 * @returns {string}
 */
function bloodBinary() {
    const explicit = String(process.env.U2AI_BLOOD_BIN ?? process.env.BLOOD_BIN ?? '').trim();
    if (explicit) return explicit;
    const exe = process.platform === 'win32' ? 'blood.exe' : 'blood';
    const candidates = [];
    if (process.env.BLOOD_HOME) candidates.push(path.join(process.env.BLOOD_HOME, 'bin', exe));
    candidates.push(path.join(os.homedir(), '.blood', 'bin', exe));
    if (process.env.LOCALAPPDATA) {
        candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Blood', 'bin', exe));
    }
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return exe;
}

/**
 * Run `blood` and collect its output.
 * @param {string} binary
 * @param {string[]} args
 * @param {string} cwd
 * @param {object} env
 * @returns {Promise<{ ok: boolean, code: string|number, message: string, output: string }>}
 */
function runBloodBuild(binary, args, cwd, env) {
    return new Promise((resolve) => {
        execFile(binary, args, {
            cwd,
            env,
            timeout: 120_000,
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
        }, (error, stdout, stderr) => {
            resolve({
                ok: !error,
                code: error?.code ?? 0,
                message: error?.message ?? '',
                output: [String(stdout ?? ''), String(stderr ?? '')]
                    .filter((line) => line.trim())
                    .join('\n')
                    .trim(),
            });
        });
    });
}

/**
 * Compile a Blood program to WebAssembly on the host side.
 *
 * The compiler runs in a temporary package of its own; the generated wasm is read back
 * and handed to the sandbox. The temporary package is removed in every case.
 * @param {string} source the Blood module
 * @returns {Promise<Uint8Array>} the WebAssembly of the program
 */
async function compileBloodProgram(source) {
    const binary = bloodBinary();
    const env = { ...process.env };
    if (path.isAbsolute(binary)) {
        const dir = path.dirname(binary);
        const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
        env[key] = `${dir}${path.delimiter}${env[key] ?? ''}`;
    }
    const root = await mkdtemp(path.join(os.tmpdir(), 'u2ai-blood-'));
    try {
        const wasm = path.join(root, 'program.wasm');
        await writeFile(path.join(root, 'package.blood'), BLOOD_PACKAGE, 'utf8');
        await writeFile(path.join(root, 'main.blood'), source, 'utf8');
        const built = await runBloodBuild(binary, [
            'build', 'codemode.main',
            '-o', wasm,
            '--target', 'wasm32-unknown-unknown',
            '--emit', 'cdylib',
        ], root, env);
        if (!built.ok) {
            if (built.code === 'ENOENT' || /ENOENT/.test(built.message)) {
                throw new CodeModeError(
                    'The language blood needs the blood toolchain, and it is not installed.',
                    { reason: 'language' },
                );
            }
            throw new CodeModeError(
                `The Blood program is not valid:\n${built.output || built.message}`,
                { reason: 'syntax' },
            );
        }
        return await readFile(wasm);
    } finally {
        await rm(root, { recursive: true, force: true }).catch(() => {});
    }
}

/**
 * Run one Blood program: compile it to WebAssembly, instantiate it without any host
 * imports, and call its exported `main`. The value it returns is the answer of the step.
 * @param {string} source
 * @returns {Promise<unknown>}
 */
async function runBloodProgram(source) {
    const wasm = await compileBloodProgram(source);
    let module;
    try {
        module = await WebAssembly.compile(wasm);
    } catch (error) {
        throw new CodeModeError(
            `The Blood program is not valid: ${error?.message ?? String(error)}`,
            { reason: 'syntax', stack: error?.stack ?? null },
        );
    }
    const imports = WebAssembly.Module.imports(module);
    if (imports.length) {
        throw new CodeModeError(
            'The Blood program must not import host functions: it runs with no imports.',
            { reason: 'syntax' },
        );
    }
    let exports;
    try {
        ({ exports } = await WebAssembly.instantiate(module, {}));
        if (typeof exports.__wasm_call_ctors === 'function') exports.__wasm_call_ctors();
    } catch (error) {
        throw new CodeModeError(
            `The Blood program failed: ${error?.message ?? String(error)}`,
            { reason: 'failed', stack: error?.stack ?? null },
        );
    }
    const main = exports.main ?? exports.code_mode_main;
    if (typeof main !== 'function') {
        throw new CodeModeError(
            'The Blood program must export a main function.',
            { reason: 'syntax' },
        );
    }
    try {
        return main();
    } catch (error) {
        throw new CodeModeError(
            `The Blood program failed: ${error?.message ?? String(error)}`,
            { reason: 'failed', stack: error?.stack ?? null },
        );
    }
}

/**
 * Compile an AssemblyScript program to WebAssembly on the host side.
 *
 * The compiler runs in a temporary directory of its own; the wasm and the raw bindings
 * are read back and handed to the runner. The temporary directory is removed in every
 * case.
 * @param {string} source the AssemblyScript module
 * @returns {Promise<{ wasm: Uint8Array, bindings: string }>}
 */
async function compileAssemblyScriptProgram(source) {
    let asc;
    try {
        const loaded = await import('assemblyscript/asc');
        asc = loaded?.default ?? loaded;
    } catch {
        throw new CodeModeError(
            'The language assemblyscript needs the assemblyscript package, and it is not installed.',
            { reason: 'language' },
        );
    }
    if (typeof asc?.main !== 'function') {
        throw new CodeModeError(
            'The language assemblyscript needs the assemblyscript package, and it is not installed.',
            { reason: 'language' },
        );
    }
    const root = await mkdtemp(path.join(os.tmpdir(), 'u2ai-assemblyscript-'));
    try {
        const entry = path.join(root, 'program.ts');
        const wasm = path.join(root, 'program.wasm');
        const bindings = path.join(root, 'program.js');
        await writeFile(entry, source, 'utf8');
        let result;
        try {
            result = await asc.main([
                entry,
                '--outFile', wasm,
                '--bindings', 'raw',
                '--exportRuntime',
                '--optimize',
            ]);
        } catch (error) {
            throw new CodeModeError(
                `The AssemblyScript program is not valid: ${error?.message ?? String(error)}`,
                { reason: 'syntax', stack: error?.stack ?? null },
            );
        }
        if (result?.error) {
            const message = [String(result.stderr ?? ''), String(result.stdout ?? '')]
                .filter((line) => line.trim())
                .join('\n')
                .trim() || String(result.error?.message ?? result.error);
            throw new CodeModeError(
                `The AssemblyScript program is not valid:\n${message}`,
                { reason: 'syntax' },
            );
        }
        return {
            wasm: await readFile(wasm),
            bindings: await readFile(bindings, 'utf8'),
        };
    } finally {
        await rm(root, { recursive: true, force: true }).catch(() => {});
    }
}

/**
 * Run one AssemblyScript program: compile it to WebAssembly, adapt its exports through
 * the raw bindings generated by `asc`, instantiate it with only the console and abort
 * bridge, and call its exported `main`. The value it returns is the answer of the step.
 * @param {string} source
 * @param {{ out: (line: string) => void, err: (line: string) => void }} io
 * @returns {Promise<unknown>}
 */
async function runAssemblyScriptProgram(source, { out, err }) {
    const { wasm, bindings } = await compileAssemblyScriptProgram(source);
    let module;
    try {
        module = await WebAssembly.compile(wasm);
    } catch (error) {
        throw new CodeModeError(
            `The AssemblyScript program is not valid: ${error?.message ?? String(error)}`,
            { reason: 'syntax', stack: error?.stack ?? null },
        );
    }
    const text = (args) => args.map((item) => String(item)).join(' ');
    const programConsole = Object.freeze({
        log: (...args) => out(text(args)),
        info: (...args) => out(text(args)),
        debug: (...args) => out(text(args)),
        warn: (...args) => err(text(args)),
        error: (...args) => err(text(args)),
    });
    const context = vm.createContext({
        WebAssembly,
        console: programConsole,
    }, {
        name: 'code-mode:assemblyscript',
        codeGeneration: { strings: false, wasm: false },
    });
    const script = bindings
        .replace(/^export\s+/gm, '')
        .replaceAll('Object.create(globalThis)', '{}');
    let instantiate;
    try {
        instantiate = vm.runInContext(
            `(function () {\n${script}\nreturn instantiate;\n})()`,
            context,
            { filename: 'code-mode:assemblyscript-bindings.js' },
        );
    } catch (error) {
        throw new CodeModeError(
            `The AssemblyScript program is not valid: ${error?.message ?? String(error)}`,
            { reason: 'syntax', stack: error?.stack ?? null },
        );
    }
    let exports;
    try {
        exports = await instantiate(module, {});
    } catch (error) {
        throw new CodeModeError(
            `The AssemblyScript program failed: ${error?.message ?? String(error)}`,
            { reason: 'failed', stack: error?.stack ?? null },
        );
    }
    const main = exports?.main ?? exports?._start;
    if (typeof main !== 'function') {
        throw new CodeModeError(
            'The AssemblyScript program must export a main function.',
            { reason: 'syntax' },
        );
    }
    try {
        return main();
    } catch (error) {
        throw new CodeModeError(
            `The AssemblyScript program failed: ${error?.message ?? String(error)}`,
            { reason: 'failed', stack: error?.stack ?? null },
        );
    }
}

/**
 * Format one diagnostic of the native TypeScript 7 API into one line.
 * @param {object} diagnostic
 * @param {object} sync the sync API namespace
 * @returns {string}
 */
function typeScriptDiagnosticLine(diagnostic, sync) {
    const line = diagnostic?.startPosition?.line;
    const character = diagnostic?.startPosition?.character;
    const where = Number.isInteger(line) && Number.isInteger(character)
        ? `${line + 1}:${character + 1} `
        : '';
    let message = '';
    try {
        message = String(sync?.flattenDiagnosticMessage?.(diagnostic) ?? '');
    } catch {
        message = '';
    }
    if (!message) {
        message = String(diagnostic?.text ?? diagnostic?.messageText ?? diagnostic?.message
            ?? `TypeScript error TS${diagnostic?.code ?? 'unknown'}`);
    }
    return `${where}${message}`.trim();
}

/**
 * Compile a TypeScript program of Code Mode to JavaScript on the host side.
 *
 * The program is the body of an async function (`__program`). The native type stripping
 * of Node.js runs first (the same rules as `node file.ts`); when that cannot handle a
 * feature (enums, namespaces with runtime code, parameter properties, decorators), the
 * TypeScript 7.1+ compiler (`typescript/sync`) transpiles the same wrapper. The result
 * enters the sandbox realm as JavaScript, so the program still calls the tools and awaits.
 * @param {string} source the body of the TypeScript program
 * @returns {Promise<string>} the JavaScript of the program
 */
async function compileTypeScriptProgram(source) {
    const wrapped = `async function __program() {\n${source}\n}`;
    let nativeError = null;
    if (typeof stripTypeScriptTypes === 'function') {
        try {
            const stripped = stripTypeScriptTypes(wrapped, {
                mode: 'strip',
                sourceUrl: 'code-mode:program.ts',
            });
            const prepared = `${stripped}\nreturn await __program();`;
            try {
                // Native stripping leaves decorators in place: a parse check catches what
                // the JavaScript of the realm cannot read, and the compiler below fixes it.
                new vm.Script(`(async () => {\n${prepared}\n})()`, { filename: 'code-mode:program.js' });
                return prepared;
            } catch (error) {
                nativeError = error;
            }
        } catch (error) {
            nativeError = error;
        }
    }
    let loaded;
    try {
        loaded = await import('typescript/sync');
    } catch (error) {
        throw new CodeModeError(
            `The language typescript needs TypeScript 7.1 or newer, and the typescript package is not installed: ${error?.message ?? String(error)}`,
            { reason: 'language' },
        );
    }
    const sync = loaded?.API ? loaded : loaded?.default;
    const TypeScriptAPI = sync?.API;
    if (typeof TypeScriptAPI !== 'function') {
        throw new CodeModeError(
            'The language typescript needs TypeScript 7.1 or newer (the sync API of the typescript package).',
            { reason: 'language' },
        );
    }
    let api;
    try {
        api = new TypeScriptAPI();
    } catch (error) {
        throw new CodeModeError(
            `The TypeScript compiler 7.1 or newer is not available: ${error?.message ?? String(error)}`,
            { reason: 'language', stack: error?.stack ?? null },
        );
    }
    try {
        let result;
        try {
            result = api.transpileModule(wrapped, {
                compilerOptions: {
                    target: sync.ScriptTarget?.ES2022 ?? 9,
                    module: sync.ModuleKind?.ESNext ?? 99,
                    experimentalDecorators: true,
                },
                fileName: 'code-mode:program.ts',
                reportDiagnostics: true,
            });
        } catch (error) {
            throw new CodeModeError(
                `The TypeScript program is not valid: ${error?.message ?? String(error)}`,
                { reason: 'syntax', stack: error?.stack ?? null },
            );
        }
        const diagnostics = Array.isArray(result?.diagnostics) ? result.diagnostics : [];
        const errors = diagnostics.filter((item) => item?.category === (sync.DiagnosticCategory?.Error ?? 1));
        if (errors.length) {
            throw new CodeModeError(
                `The TypeScript program is not valid:\n${errors.map((item) => typeScriptDiagnosticLine(item, sync)).join('\n')}`,
                { reason: 'syntax' },
            );
        }
        const output = String(result?.outputText ?? '');
        if (!output.trim()) {
            throw new CodeModeError(
                `The TypeScript program is not valid: ${nativeError?.message ?? 'the compiler gave no JavaScript.'}`,
                { reason: 'syntax', stack: nativeError?.stack ?? null },
            );
        }
        const prepared = `${output}\nreturn await __program();`;
        try {
            new vm.Script(`(async () => {\n${prepared}\n})()`, { filename: 'code-mode:program.js' });
        } catch (error) {
            throw new CodeModeError(
                `The TypeScript program is not valid: ${error?.message ?? String(error)}`,
                { reason: 'syntax', stack: error?.stack ?? null },
            );
        }
        return prepared;
    } finally {
        try {
            api.close?.();
        } catch {
            // the compiler process is already gone
        }
    }
}

/**
 * Run one program in the sandbox.
 *
 * The program runs in a fresh realm of `node:vm`, inside the thread that calls this
 * function. The parent must call it in the sandbox worker and not in its own thread: a
 * program that never yields cannot be stopped by anybody but the worker.
 *
 * The program is the body of an async function: it may `await`, and it may `return` the
 * answer of the step.
 *
 * @param {{ code?: string, language?: string|null, tools?: object[], shared?: SharedArrayBuffer|null,
 *   allowAllocate?: boolean, ramdiskBytes?: number, cacheBytes?: number,
 *   timeoutMs?: number, outputBytes?: number, stdin?: string,
 *   onCall?: Function|null, onLog?: Function|null, onError?: Function|null }} request
 * @returns {Promise<{ ok: boolean, value: unknown, output: string, error: string|null,
 *   reason: string, calls: Array<{ name: string, arguments: object }> }>}
 * @exports
 * @ai.hint io
 */
export async function runCodeMode({
    code = '',
    language = 'js',
    tools = [],
    shared = null,
    allowAllocate = true,
    ramdiskBytes = CODE_MODE_LIMITS.maxFileBytes,
    cacheBytes = 64 * 1024 * 1024,
    timeoutMs = CODE_MODE_LIMITS.timeoutMs,
    outputBytes = CODE_MODE_LIMITS.outputBytes,
    stdin = '',
    libraryNames = null,
    onFacility = null,
    facilityNames = null,
    facilityDescriptions = null,
    useVfs = false,
    onCall = null,
    onLog = null,
    onError = null,
    notes = null,
} = {}) {
    const source = typeof code === 'string' ? code : '';
    if (!source.trim()) {
        throw new CodeModeError('The program is empty.', { reason: 'no-code' });
    }
    const programLanguage = normalizeCodeModeLanguage(language);
    if (programLanguage === 'jsox') {
        // JSOX is a data format, not a language with statements: the program is one
        // JSOX document, parsed on the host side; its value is the answer of the step.
        let value = null;
        try {
            const loaded = await import('jsox');
            const JSOX = loaded?.default ?? loaded;
            value = JSOX.parse(source);
        } catch (error) {
            throw new CodeModeError(
                `The JSOX document is not valid: ${error?.message ?? String(error)}`,
                { reason: 'syntax', stack: error?.stack ?? null },
            );
        }
        return {
            ok: true,
            value: value ?? null,
            output: '',
            error: '',
            reason: 'completed',
            calls: [],
        };
    }

    const catalogue = (Array.isArray(tools) ? tools : [])
        .map((item) => (typeof item === 'string'
            ? { name: item.trim(), description: '', parameters: null }
            : {
                name: String(item?.name ?? '').trim(),
                description: String(item?.description ?? ''),
                parameters: item?.parameters && typeof item.parameters === 'object' ? item.parameters : null,
            }))
        .filter((item) => item.name);

    const ramdisk = createRamdiskFileSystem({ capacityBytes: ramdiskBytes });
    const cache = createSharedByteCache({
        capacityBytes: cacheBytes,
        shared: shared instanceof SharedArrayBuffer ? shared : null,
    });
    // The bridge to the libraries of the house. It lives on this side of the border, and
    // it keeps the native handles there: the program holds opaque ids, not objects.
    const bridge = createLibraryBridge({
        libraries: libraryNames,
        facilities: facilityNames,
        facilityDescriptions,
        onFacility: async (path, args) => {
            if (typeof onFacility !== 'function') {
                throw new Error(`There is no facility named ${path}.`);
            }
            return await onFacility(path, args);
        },
    });
    // **VFS.** Он живёт здесь, в воркере песочницы: монтирование по-поточное, и VFS,
    // смонтированный в родителе, в воркере не виден. Без флага `--experimental-vfs`
    // модуля нет — и тогда программа видит честное «VFS недоступен».
    const vfs = useVfs ? await createVfs({ mount: true }) : null;

    /** @type {Array<{ name: string, arguments: object }>} */
    const calls = [];
    /** @type {string[]} */
    const logs = [];
    /** @type {string[]} */
    const errors = [];
    let closed = false;
    let moonSettled = false;
    let moonResolve = null;
    let moonReject = null;
    const moonAnswer = programLanguage === 'moonbit'
        ? new Promise((resolve, reject) => {
            moonResolve = resolve;
            moonReject = reject;
        })
        : null;

    /**
     * Cut the output to the limit.
     * @param {string} value
     * @returns {string}
     */
    const cut = (value) => {
        const text = String(value ?? '');
        return text.length > outputBytes ? `${text.slice(0, outputBytes)}…` : text;
    };

    /**
     * One line of the output of the program.
     * @param {string} value
     * @returns {void}
     */
    const out = (value) => {
        if (closed) return;
        const line = cut(value);
        logs.push(line);
        onLog?.(line);
    };

    /**
     * One line of the error output of the program.
     * @param {string} value
     * @returns {void}
     */
    const err = (value) => {
        if (closed) return;
        const line = cut(value);
        errors.push(line);
        onError?.(line);
    };

    /**
     * The call of a tool: it travels to the parent, and the parent runs it.
     *
     * The answer travels back as JSON: the realm of the program never sees an object of
     * the host.
     *
     * @param {string} name the name of the tool
     * @param {string} argsJson the arguments of the call, as JSON
     * @returns {Promise<string>} the envelope of the answer, as JSON
     */
    const call = async (name, argsJson) => {
        if (closed) {
            return JSON.stringify({ ok: false, error: 'The sandbox is closed.' });
        }
        if (calls.length >= CODE_MODE_LIMITS.maxCalls) {
            return JSON.stringify({
                ok: false,
                error: `The program made more than ${CODE_MODE_LIMITS.maxCalls} calls of the tools.`,
            });
        }
        let args = {};
        try {
            args = JSON.parse(String(argsJson ?? '{}')) ?? {};
        } catch {
            args = {};
        }
        const tool = String(name ?? '');
        calls.push({ name: tool, arguments: args });
        try {
            const answer = await onCall?.({ name: tool, arguments: args });
            return JSON.stringify({ ok: true, value: answer ?? null });
        } catch (cause) {
            return JSON.stringify({
                ok: false,
                error: `The tool ${tool} failed: ${cause?.message ?? String(cause)}`,
            });
        }
    };

    if (programLanguage === 'assemblyscript' || programLanguage === 'blood') {
        // The compiled languages run as WebAssembly on the host side of the sandbox.
        // They are computation-only: a WebAssembly program cannot await an async tool.
        let answer;
        try {
            answer = programLanguage === 'assemblyscript'
                ? await runAssemblyScriptProgram(source, { out, err })
                : await runBloodProgram(source);
        } catch (error) {
            closed = true;
            if (error instanceof CodeModeError) throw error;
            throw new CodeModeError(
                `The program failed: ${error?.message ?? String(error)}`,
                { reason: 'failed', stack: error?.stack ?? null },
            );
        }
        closed = true;
        return {
            ok: true,
            value: answer ?? null,
            output: logs.join('\n'),
            error: errors.join('\n'),
            reason: 'completed',
            calls,
        };
    }

    const host = {
        catalogue: JSON.stringify(catalogue),
        log: out,
        out,
        err,
        report: (value) => {
            if (moonSettled) return;
            moonSettled = true;
            moonResolve?.(String(value ?? ''));
        },
        fail: (message) => {
            if (moonSettled) return;
            moonSettled = true;
            moonReject?.(new CodeModeError(
                `The program failed: ${String(message ?? 'the MoonBit program failed')}`,
                { reason: 'failed' },
            ));
        },
        in: () => String(stdin ?? '').slice(0, CODE_MODE_LIMITS.stdinBytes),
        maxBytes: () => String(CODE_MODE_LIMITS.maxBytes),
        call,
        fsRead: async (target) => Buffer.from(await ramdisk.readFile(target)).toString('base64'),
        fsWrite: async (target, b64) => {
            await ramdisk.writeFile(target, new Uint8Array(Buffer.from(String(b64), 'base64')));
        },
        fsReaddir: async (target) => JSON.stringify(await ramdisk.readdir(target)),
        fsStat: async (target) => JSON.stringify(await ramdisk.stat(target)),
        fsLstat: async (target) => JSON.stringify(await ramdisk.lstat(target)),
        fsRealpath: async (target) => String(await ramdisk.realpath(target)),
        fsUnlink: async (target) => { await ramdisk.unlink(target); },
        fsMkdir: async (target, recursive) => { await ramdisk.mkdir(target, { recursive: recursive === true }); },
        fsRename: async (from, to) => { await ramdisk.rename(from, to); },
        fsCopy: async (from, to, recursive, force) => {
            await ramdisk.copy(from, to, { recursive: recursive !== false, force: force === true });
        },
        fsUsed: async () => String(ramdisk.used()),
        // **Where the code lives.** The note of a path travels as a facility: the memory
        // of the run lives in the parent, and the worker is a thread of its own.
        facility: async (path, args) => {
            if (typeof onFacility !== 'function') {
                throw new Error(`There is no facility named ${path}.`);
            }
            return await onFacility(String(path ?? ''), args ?? {});
        },
        // **Текст как текст.** Байты едут как байты, а текст — как текст в UTF-8.
        fsWriteText: async (target, text) => {
            await ramdisk.writeFile(target, new Uint8Array(Buffer.from(String(text ?? ''), 'utf8')));
        },
        // **The virtual file system.** The VFS of the sandbox: it lives in this thread,
        // and everything it gives goes back as plain data.
        //
        // **After the mount the operations go through `node:fs` under the mount point:**
        // the instance itself answers `ENOENT` on its own root once it is mounted.
        vfsAvailable: vfs !== null,
        vfsMountPoint: () => String(vfs?.mountPoint ?? ''),
        vfsRoot: () => String(vfs?.root ?? '/'),
        vfsRead: async (target) => vfsReadBytes(vfs, target).toString('base64'),
        vfsWrite: async (target, b64) => {
            vfsWriteBytes(vfs, target, new Uint8Array(Buffer.from(String(b64), 'base64')));
        },
        // **Текст как текст.** `node:fs` пишет строку в UTF-8, и программа ждёт того
        // же: прочитанный файл должен совпасть с записанным.
        vfsWriteText: async (target, text) => {
            fs.writeFileSync(vfsTarget(vfs, target), Buffer.from(String(text ?? ''), 'utf8'));
        },
        vfsAppend: async (target, b64) => {
            fs.appendFileSync(
                vfsTarget(vfs, target),
                Buffer.from(String(b64), 'base64'),
            );
        },
        vfsReaddir: async (target) => JSON.stringify(vfsReaddir(vfs, target)),
        vfsMkdir: async (target, recursive) => {
            fs.mkdirSync(vfsTarget(vfs, target), { recursive: recursive === true });
        },
        vfsRmdir: async (target) => { fs.rmdirSync(vfsTarget(vfs, target)); },
        vfsUnlink: async (target) => { fs.unlinkSync(vfsTarget(vfs, target)); },
        vfsRename: async (from, to) => { fs.renameSync(vfsTarget(vfs, from), vfsTarget(vfs, to)); },
        vfsCopyFile: async (from, to) => { fs.copyFileSync(vfsTarget(vfs, from), vfsTarget(vfs, to)); },
        vfsStat: async (target) => JSON.stringify(vfsStat(vfs, target)),
        vfsExists: async (target) => String(fs.existsSync(vfsTarget(vfs, target))),
        vfsRealpath: async (target) => String(fs.realpathSync(vfsTarget(vfs, target))),
        vfsAccess: async (target) => { fs.accessSync(vfsTarget(vfs, target)); },
        vfsRm: async (target, recursive) => {
            fs.rmSync(vfsTarget(vfs, target), { recursive: recursive === true });
        },
        vfsTruncate: async (target, length) => { fs.truncateSync(vfsTarget(vfs, target), length); },
        // **The synchronous calls go through the mount point too.** После монтирования
        // сам экземпляр VFS отвечает `ENOENT` на свой корень, и синхронные вызовы не
        // исключение. Они идут тем же путём, что и асинхронные.
        vfsReadSync: (target) => vfsReadBytes(vfs, target).toString('base64'),
        vfsWriteSync: (target, b64) => {
            vfsWriteBytes(vfs, target, new Uint8Array(Buffer.from(String(b64), 'base64')));
        },
        // **Текст как текст,** и в синхронной форме тоже.
        vfsWriteTextSync: (target, text) => {
            fs.writeFileSync(vfsTarget(vfs, target), Buffer.from(String(text ?? ''), 'utf8'));
        },
        vfsReaddirSync: (target) => JSON.stringify(vfsReaddir(vfs, target)),
        vfsMkdirSync: (target, recursive) => {
            fs.mkdirSync(vfsTarget(vfs, target), { recursive: recursive === true });
        },
        vfsExistsSync: (target) => String(fs.existsSync(vfsTarget(vfs, target))),
        vfsStatSync: (target) => JSON.stringify(vfsStat(vfs, target)),
        // The buffer of the house: the realm makes its own view over it.
        sharedBuffer: () => cache.buffer,
        // The data of the block starts after the word that holds its length.
        sharedOffset: () => String(SHARED_HEADER_BYTES),
        sharedLength: () => String(cache.view().byteLength),
        sharedCapacity: async () => String(cache.capacityBytes),
        sharedSize: async () => String(cache.size()),
        sharedRead: async (offset, length) => {
            const view = cache.view();
            const from = Math.max(0, offset);
            const to = Math.max(from, Math.min(view.byteLength, offset + Math.max(0, length)));
            return Buffer.from(view.subarray(from, to)).toString('base64');
        },
        sharedWrite: async (offset, b64) => {
            const data = new Uint8Array(Buffer.from(String(b64), 'base64'));
            const view = cache.view();
            if (offset < 0 || offset + data.byteLength > view.byteLength) {
                throw new Error(`The bytes do not fit the shared block: ${offset} + ${data.byteLength}.`);
            }
            view.set(data, offset);
        },
        sharedRelease: async () => { cache.release(); },
        sharedAvailable: async (count) => String(cache.available(count)),
        // The libraries of the house: the catalogue and the calls. The bridge keeps the
        // native handles on this side of the border.
        libraryCatalog: async () => JSON.stringify(await bridge.catalog()),
        libraryCall: async (path, argsJson) => bridge.call(path, argsJson),
    };

    // The realm of the sandbox: it has no `process`, no `require`, no `Buffer` and no
    // `fetch` — only what the parent gave it.
    const context = vm.createContext(Object.create(null), {
        name: 'code-mode',
        codeGeneration: { strings: false, wasm: false },
    });

    // The globals of the realm are installed first: the program must find `tools` in its
    // scope. The script lives in the closure of the realm, and the host lives in the
    // closure of the script.
    const install = vm.runInContext(REALM_SCRIPT, context, { filename: 'code-mode:realm.js' });
    install(host);

    // The program is the body of an async function of the realm: it may `await`, and it
    // may `return` the answer of the step.
    //
    // **Программа компилируется заново в каждом realm, и это правильно.** Скомпилированный
    // `vm.Script` не переходит через границу потока: в воркере он приходит обычным
    // объектом, и `runInContext` у него нет (проверено). А и компилировать дёшево:
    // 0.002 мс, тогда как поднятие воркера — десять.
    //
    // Кеш программ живёт **в родителе** (`agent/code-mode.js`): там он и держит готовую
    // программу — с целью и назначением на её голове.
    let script;
    try {
        let prepared = source;
        if (programLanguage === 'typescript') {
            // TypeScript: the native type stripping of Node.js runs first, and the
            // TypeScript 7.1+ compiler answers for the syntax that needs generation.
            prepared = await compileTypeScriptProgram(source);
        } else if (programLanguage === 'coffee') {
            // CoffeeScript 2 is compiled on the host side, before the realm: the sandbox
            // has no import and no require. The `do ->` wrapper makes the last expression
            // the answer of the program (the implicit return of CoffeeScript), and the
            // explicit `return` of a program works inside it as well.
            let CoffeeScript;
            try {
                const loaded = await import('coffeescript');
                CoffeeScript = loaded?.default ?? loaded;
            } catch {
                throw new CodeModeError(
                    'The language coffee needs the coffeescript package, and it is not installed.',
                    { reason: 'language' },
                );
            }
            const indented = source.split(/\r?\n/).map((line) => (line ? `  ${line}` : line)).join('\n');
            try {
                prepared = CoffeeScript.compile(`return await do ->\n${indented}`, { bare: true });
            } catch (error) {
                throw new CodeModeError(
                    `The CoffeeScript program is not valid: ${error?.message ?? String(error)}`,
                    { reason: 'syntax', stack: error?.stack ?? null },
                );
            }
        } else if (programLanguage === 'civet') {
            // Civet is a TypeScript superset in the family of CoffeeScript: the compiler
            // runs on the host side and the JavaScript of the program enters the realm.
            // The wrapper gives the implicit return of the last expression and lets the
            // explicit return and await work.
            let Civet;
            try {
                const loaded = await import('@danielx/civet');
                Civet = loaded?.default ?? loaded;
            } catch {
                throw new CodeModeError(
                    'The language civet needs the @danielx/civet package, and it is not installed.',
                    { reason: 'language' },
                );
            }
            if (typeof Civet?.compile !== 'function') {
                throw new CodeModeError(
                    'The language civet needs the @danielx/civet package, and it is not installed.',
                    { reason: 'language' },
                );
            }
            const indented = source.split(/\r?\n/).map((line) => (line ? `  ${line}` : line)).join('\n');
            try {
                const compiled = await Civet.compile(`return await (->\n${indented}\n)()`, { js: true });
                prepared = typeof compiled === 'string' ? compiled : String(compiled?.code ?? '');
            } catch (error) {
                throw new CodeModeError(
                    `The Civet program is not valid: ${error?.message ?? String(error)}`,
                    { reason: 'syntax', stack: error?.stack ?? null },
                );
            }
        } else if (programLanguage === 'moonbit') {
            // MoonBit is compiled to JavaScript by the toolchain of the host: the realm
            // has no compiler and no process. The prelude of the program is in main.mbt,
            // and the body of the model is in program.mbt.
            prepared = await compileMoonBitProgram(source);
        }
        script = new vm.Script(`(async () => {\n${prepared}\n})()`, { filename: 'code-mode:program.js' });
    } catch (error) {
        if (error instanceof CodeModeError) throw error;
        throw new CodeModeError(
            `The program is not valid: ${error?.message ?? String(error)}`,
            { reason: 'syntax', stack: error?.stack ?? null },
        );
    }

    let value = null;
    let timer = null;
    try {
        if (programLanguage === 'moonbit') {
            // The generated program runs its async main by itself, and calls the report
            // bridge when it is done. The timeout of the script covers the synchronous
            // part; the timer covers the waits of the tools.
            script.runInContext(context, { timeout: timeoutMs });
            value = await Promise.race([
                moonAnswer,
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new CodeModeError(
                        `The program did not finish in ${timeoutMs} ms.`,
                        { reason: 'timeout' },
                    )), timeoutMs);
                    timer.unref?.();
                }),
            ]);
        } else {
            value = await script.runInContext(context, { timeout: timeoutMs });
        }
    } catch (error) {
        closed = true;
        if (error instanceof CodeModeError) throw error;
        const reason = error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'timeout' : 'failed';
        throw new CodeModeError(
            reason === 'timeout'
                ? `The program did not finish in ${timeoutMs} ms.`
                : `The program failed: ${error?.message ?? String(error)}`,
            { reason, code: error?.code ?? null, stack: error?.stack ?? null },
        );
    } finally {
        if (timer) clearTimeout(timer);
    }
    closed = true;

    return {
        ok: true,
        value: value ?? null,
        output: logs.join('\n'),
        error: errors.join('\n'),
        reason: 'completed',
        calls,
    };
}

/**
 * The entry of the sandbox: the worker that runs the program of the model.
 *
 * The spec comes with the thread. The worker runs the program, sends the calls of the
 * tools back to the parent, and answers with the report of the run.
 *
 * @param {{ data?: object|null, port?: object|null }} [request]
 * @returns {Promise<object>}
 * @exports
 * @ai.hint io
 */
export async function codeModeMain({ data = null, port = null } = {}) {
    const payload = data ?? workerData ?? null;
    const spec = createCodeModeSpec(payload?.spec ?? payload ?? {});
    const channel = port ?? parentPort;
    if (!channel) throw new CodeModeError('The sandbox was started with no channel.', { reason: 'no-channel' });

    const pending = new Map();
    let counter = 0;
    let closed = false;

    /**
     * The call of a tool: it travels to the parent, and the parent runs it.
     *
     * A tool that failed is a failure of the call, not a value: the error travels with
     * the answer, and the program catches it like any other error.
     *
     * @param {{ name?: string, arguments?: object }} call
     * @returns {Promise<unknown>}
     */
    const onCall = async (call) => {
        counter += 1;
        const id = `c-${counter}`;
        const answer = new Promise((resolve) => pending.set(id, resolve));
        channel.postMessage(createFrame('call', {
            id,
            name: call?.name,
            arguments: call?.arguments ?? {},
        }));
        const envelope = await answer;
        if (envelope?.error) throw new Error(String(envelope.error));
        return envelope?.value ?? null;
    };

    /**
     * The answer of the parent to a call of a tool.
     * @param {object} frame
     * @returns {void}
     */
    const onMessage = (frame) => {
        if (!isFrame(frame) || frame.type !== 'result') return;
        const key = String(frame.id ?? '');
        const resolve = pending.get(key);
        if (!resolve) return;
        pending.delete(key);
        resolve({ value: frame.output ?? null, error: frame.error ?? null });
    };
    channel.on('message', onMessage);

    /**
     * The line of the output of the program.
     * @param {string} line
     * @returns {void}
     */
    const onLog = (line) => {
        if (closed) return;
        channel.postMessage(createFrame('log', { line }));
    };

    /**
     * The line of the error output of the program.
     * @param {string} line
     * @returns {void}
     */
    const onError = (line) => {
        if (closed) return;
        channel.postMessage(createFrame('log', { line, stream: 'stderr' }));
    };

    /**
     * The call of a facility of the host: it travels to the parent, the same way a tool
     * call does, and the parent runs it.
     *
     * The facility cannot be run here: the worker is a thread of its own, and the function
     * behind the facility lives in the parent — the client of the pictures is there.
     *
     * @param {string} path the path of the call
     * @param {object} args the arguments of the call
     * @returns {Promise<unknown>}
     */
    const askFacility = async (path, args) => {
        counter += 1;
        const id = `c-${counter}`;
        const answer = new Promise((resolve) => pending.set(id, resolve));
        channel.postMessage(createFrame('call', {
            id,
            name: path,
            arguments: args ?? {},
            facility: true,
        }));
        const envelope = await answer;
        if (envelope?.error) throw new Error(String(envelope.error));
        // The answer of the parent travels as JSON: it is read back here, so the bridge
        // gets the data of the answer and not the text of it.
        const raw = envelope?.value ?? null;
        if (typeof raw !== 'string') return raw;
        try {
            return JSON.parse(raw);
        } catch {
            return raw;
        }
    };

    let report;
    try {
        report = await runCodeMode({
            code: spec.code,
            language: spec.language,
            tools: spec.tools,
            shared: spec.shared,
            allowAllocate: spec.allowAllocate,
            ramdiskBytes: spec.ramdiskBytes,
            cacheBytes: spec.cacheBytes,
            timeoutMs: spec.timeoutMs,
            outputBytes: spec.outputBytes,
            stdin: spec.stdin,
            libraryNames: spec.libraries,
            facilityNames: spec.facilities,
            facilityDescriptions: spec.facilityDescriptions,
            // The virtual file system: it lives in this thread, and it needs the flag.
            useVfs: spec.vfs === true,
            // The facility of the host: the function behind it lives in the parent, so the
            // call travels back there over the frame protocol.
            onFacility: askFacility,
            onCall,
            onLog,
            onError,
            // The note of the paths: where the code lives — the memory or the disk.
            notes: payload?.notes ?? null,
        });
    } catch (error) {
        report = {
            ok: false,
            value: null,
            output: '',
            error: error?.message ?? String(error),
            reason: error?.reason ?? 'failed',
            calls: [],
        };
    }
    closed = true;
    channel.off?.('message', onMessage);
    channel.postMessage(createFrame('report', { report }));
    return report;
}

/**
 * Start the sandbox of Code Mode and give back one channel.
 *
 * The sandbox is a thread of the parent: it has the shared memory of the house, and the
 * program inside it can be stopped without touching the parent.
 *
 * The stdio of the sandbox is real: `stdin` is a writable stream the parent writes into,
 * and `stdout` and `stderr` are the streams of the worker.
 *
 * @param {{ spec?: object, env?: object, cwd?: string, entry?: string }} [options]
 * @returns {{ post: Function, postBytes: Function, on: Function, off: Function, stop: Function,
 *   alive: Function, pid: number|null, stdin: object|null, stdout: object|null, stderr: object|null }}
 * @exports
 * @ai.hint io
 */
export function startCodeModeWorker({ spec = null, env = null, cwd = null, entry = null } = {}) {
    const file = entry ?? codeModeEntry();
    // **The flag of the VFS.** `node:vfs` is experimental: without `--experimental-vfs`
    // the module is not there at all (`ERR_UNKNOWN_BUILTIN_MODULE`). The worker needs the
    // flag for itself — the realm cannot load a module, so the flag cannot be added
    // from the inside.
    //
    // **The flag goes through `NODE_OPTIONS`, and not through `execArgv`.** Когда
    // `execArgv` задан явно, Node проверяет список и **отвергает свои собственные
    // флаги**: `ERR_WORKER_INVALID_EXEC_ARGV` на `--use-largepages`, `--v8-pool-size` и
    // на всём остальном, что Node подставляет сам. Проверено: воркер принимает только
    // пустой список или `--experimental-vfs`.
    //
    // `NODE_OPTIONS` идёт через окружение, и Node разбирает его сам: флаг доходит до
    // воркера, и ничего лишнего не ломается.
    const wantsVfs = spec?.vfs === true;
    const knowsVfs = process.allowedNodeEnvironmentFlags?.has('--experimental-vfs') === true;
    const workerEnv = env ?? process.env;
    let workerEnvironment = workerEnv;
    if (wantsVfs && knowsVfs) {
        const options = String(workerEnv.NODE_OPTIONS ?? '');
        if (!options.includes('--experimental-vfs')) {
            workerEnvironment = {
                ...workerEnv,
                NODE_OPTIONS: options ? `${options} --experimental-vfs` : '--experimental-vfs',
            };
        }
    }
    const worker = new Worker(file, {
        workerData: { spec },
        env: workerEnvironment,
        cwd: cwd ?? undefined,
        stdout: true,
        stderr: true,
        stdin: true,
    });
    return {
        post: (frame) => worker.postMessage(frame),
        postBytes: (frame, transfer = []) => worker.postMessage(frame, transfer),
        on: (kind, fn) => worker.on(kind, fn),
        off: (kind, fn) => worker.off?.(kind, fn),
        stop: () => { worker.terminate?.(); },
        alive: () => true,
        pid: worker.threadId ?? null,
        stdin: worker.stdin ?? null,
        stdout: worker.stdout ?? null,
        stderr: worker.stderr ?? null,
    };
}

/**
 * Run one program of Code Mode in the sandbox, and wait for its report.
 *
 * This is the side of the parent: the program runs in the worker, every call of a tool
 * travels back here, and `onCall` runs it with the rights of the parent.
 *
 * A program that does not finish in its time is stopped: the worker is terminated, and the
 * run ends with the reason `timeout`.
 *
 * @param {{ spec?: object, onCall?: Function|null, onFacility?: Function|null,
 *   onEvent?: Function|null, signal?: AbortSignal|null, entry?: string, env?: object,
 *   cwd?: string }} request
 * @returns {Promise<{ ok: boolean, value: unknown, output: string, error: string|null,
 *   reason: string, calls: Array<{ name: string, arguments: object }> }>}
 * @exports
 * @ai.hint io
 */
export async function runCodeModeWorker({
    spec: rawSpec = null,
    onCall = null,
    onFacility = null,
    onEvent = null,
    signal = null,
    entry = null,
    env = null,
    cwd = null,
} = {}) {
    const spec = createCodeModeSpec(rawSpec ?? {});
    const emit = typeof onEvent === 'function' ? onEvent : () => {};
    const worker = startCodeModeWorker({ spec, env, cwd, entry });

    return await new Promise((resolve) => {
        let settled = false;
        let timer = null;

        /**
         * The end of the run: the report of the program, or the reason it ended.
         * @param {object} report
         * @returns {void}
         */
        const finish = (report) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            worker.stop();
            resolve(report);
        };

        /**
         * The stop of the run: the worker is terminated, and the report says so.
         * @returns {void}
         */
        const onAbort = () => {
            finish({
                ok: false,
                value: null,
                output: '',
                error: 'The sandbox was stopped before it answered.',
                reason: 'aborted',
                calls: [],
            });
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        // The time of the program: the parent counts it, and the worker is the thing that
        // gets stopped. A program that never yields cannot be stopped from the inside.
        timer = setTimeout(() => {
            finish({
                ok: false,
                value: null,
                output: '',
                error: `The program did not finish in ${spec.timeoutMs} ms.`,
                reason: 'timeout',
                calls: [],
            });
        }, spec.timeoutMs);
        timer.unref?.();

        worker.on('message', async (frame) => {
            if (!isFrame(frame)) return;
            if (frame.type === 'call') {
                // The call of a tool of the program, or of a facility of the host: the
                // parent runs it either way.
                let output = '';
                let failure = null;
                try {
                    const name = String(frame.name ?? '');
                    const args = frame.arguments ?? {};
                    const answer = frame.facility === true
                        ? await onFacility?.(name, args)
                        : await onCall?.({ name, arguments: args });
                    // The answer of a tool is the text of the tool: the realm reads it as
                    // it is. The answer of a facility is data, and it travels as JSON.
                    output = frame.facility === true
                        ? JSON.stringify(answer ?? null)
                        : String(answer ?? '');
                } catch (error) {
                    // A tool that failed is a failure of the call: the program catches it.
                    failure = error?.message ?? String(error);
                    output = '';
                }
                worker.post(createFrame('result', { id: frame.id, output, error: failure }));
                return;
            }
            if (frame.type === 'log') {
                emit({ type: 'code.log', line: String(frame.line ?? ''), stream: frame.stream ?? 'stdout' });
                return;
            }
            if (frame.type === 'report') {
                finish(frame.report ?? {
                    ok: false,
                    value: null,
                    output: '',
                    error: 'No report.',
                    reason: 'no-report',
                    calls: [],
                });
            }
        });

        worker.on('error', (error) => {
            finish({
                ok: false,
                value: null,
                output: '',
                error: `The sandbox died: ${error?.message ?? String(error)}`,
                reason: 'failed',
                calls: [],
            });
        });

        worker.on('exit', () => {
            finish({
                ok: false,
                value: null,
                output: '',
                error: 'The sandbox ended without a report.',
                reason: 'no-report',
                calls: [],
            });
        });
    });
}
