/**
 * @file src/fs/flatfs.js
 * @module fs/flatfs
 * @purpose The flat file system of the house: the memory first, the disk after.
 *
 *   The idea is the one of a hand on the keyboard: the code that the work needs is in
 *   the memory, and the rest is marked as "still on the disk". So the system of files is
 *   **flat** — one layer, no tree of backends — and every file knows where it lives.
 *
 *   Two things live here:
 *
 *   - The **preload**: before a run, the files of the project are read into the memory
 *     and the memory is told how much of it is left. The files that do not fit stay on
 *     the disk — and the answer of the system says so.
 *   - The **marking**: every path carries a note — `ram` or `disk` — so the program of
 *     the model sees where the code is. The program may ask for the code of the memory
 *     only, and the system says what is not there.
 *
 *   The order of the answers: the memory first, the disk after. A file that is in the
 *   memory is answered from it, and the disk is not touched at all — the work of the run
 *   must not wait for the disk.
 *
 * @depends node:path, fs/ramdisk
 * @usedBy fs/index, code/code-mode
 * @exports createFlatFileSystem, FLATFS_LIMITS, flatNote
 * @ai.tags house, flatfs, ramdisk, memory
 * @ai.hint io
 */

import path from 'node:path';

import { createRamdiskFileSystem, RAMDISK_LIMITS } from './ramdisk.js';
import { createNativeFileSystem } from './native.js';

/** The limits of the flat file system. */
export const FLATFS_LIMITS = Object.freeze({
    /** The biggest block of memory the preload may take, in bytes (1 GB). */
    maxPreloadBytes: 1024 * 1024 * 1024,
    /** The number of the files the preload may take. */
    maxPreloadFiles: 50_000,
    /** The depth of the walk of the preload. */
    maxDepth: 12,
});

/**
 * The folders that are not the code of the project.
 *
 * The build of it, the dependencies of it, the cache of it — the preload walks past
 * them: the memory is for the code, and the code is not there.
 */
const NOISY_FOLDERS = /^(?:\.git|\.hg|\.svn|node_modules|dist|build|coverage|out|\.next|\.nuxt|\.cache|\.turbo|\.venv|venv|__pycache__|target|\.ai-agent|\.ai-serve|\.backup|vendor)$/i;

/**
 * The note of a path: where the file lives.
 *
 * @param {string} target
 * @param {Set<string>} inMemory
 * @param {string} [root] the root of the project: the relative paths are relative to it
 * @returns {'ram'|'disk'}
 * @ai.hint pure
 */
export function flatNote(target, inMemory, root = process.cwd()) {
    const text = String(target ?? '');
    const key = path.isAbsolute(text)
        ? path.resolve(text)
        : path.resolve(root, text);
    return inMemory.has(key) ? 'ram' : 'disk';
}

/**
 * The backend of the flat file system: the memory first, the disk after.
 *
 * The backend answers in the shape of every backend of the library — so the access of
 * the run does not know that there are two layers under it.
 *
 * @param {{ disk?: object|null, capacityBytes?: number, root?: string,
 *           preload?: boolean, maxPreloadBytes?: number }} [options]
 *   `preload` — the files of the project are read into the memory before the run.
 * @returns {{ backend: object, memory: object, preload: Function, notes: Function }}
 * @exports
 * @ai.hint io
 */
export function createFlatFileSystem({
    disk = null,
    capacityBytes = RAMDISK_LIMITS.maxFileBytes,
    root = process.cwd(),
    preload = false,
    maxPreloadBytes = FLATFS_LIMITS.maxPreloadBytes,
} = {}) {
    const memory = createRamdiskFileSystem({ capacityBytes, root });
    const cap = Math.max(1, Math.min(RAMDISK_LIMITS.maxFileBytes, Math.round(capacityBytes) || RAMDISK_LIMITS.maxFileBytes));
    /** The paths that are in the memory. */
    const inMemory = new Set();
    /** The files that did not fit — the memory is full, and they stay on the disk. */
    const spilled = [];
    const native = disk ?? createNativeFileSystem();
    /** The root of the project: the relative paths of the program are relative to it. */
    const base = path.resolve(String(root ?? process.cwd()));

    /**
     * The path of the run: an absolute path stays as it is, and a relative one is
     * relative to the root of the project — not to the working directory of the
     * process, which is something else entirely.
     *
     * @param {string} target
     * @returns {string}
     */
    const resolve = (target) => {
        const text = String(target ?? '');
        if (!text) {
            return base;
        }
        if (path.isAbsolute(text)) {
            return path.resolve(text);
        }
        return path.resolve(base, text);
    };

    /**
     * The note of a path: `ram` or `disk`.
     *
     * @param {string} target
     * @returns {'ram'|'disk'}
     */
    const note = (target) => flatNote(target, inMemory, base);

    /**
     * Read the files of the project into the memory.
     *
     * The walk stops when the memory is full: the rest of the project stays on the disk,
     * and the note of it says so. The answer is the card of the preload — how much of the
     * project is in the memory, and how much is not.
     *
     * @param {string} from the folder to read
     * @param {{ maxBytes?: number, maxFiles?: number, maxDepth?: number }} [options]
     * @returns {Promise<{ files: number, bytes: number, spilled: number, skipped: string[] }>}
     */
    const preloadProject = async (from = root, options = {}) => {
        const maxBytes = Math.max(0, Math.min(maxPreloadBytes, Number(options.maxBytes ?? maxPreloadBytes)));
        const maxFiles = Math.max(0, Math.min(FLATFS_LIMITS.maxPreloadFiles, Number(options.maxFiles ?? FLATFS_LIMITS.maxPreloadFiles)));
        const maxDepth = Math.max(1, Math.min(FLATFS_LIMITS.maxDepth, Number(options.maxDepth ?? FLATFS_LIMITS.maxDepth)));
        const base = path.resolve(String(from ?? root));
        const skipped = [];
        let files = 0;
        let bytes = 0;

        /**
         * The weight of a file: the important ones go into the memory first.
         *
         * The memory is small, and the project is not. So the order of the preload is
         * the order of the value: the manifests of the project, the source of it and the
         * docs go first, and the noisy folders — the builds, the dependencies — go last
         * or not at all.
         *
         * @param {string} name
         * @returns {number} the bigger, the sooner
         */
        const weightOf = (name) => {
            if (/^(package\.json|readme\.md|tsconfig.*\.json|vite\.config.*|.*\.config\.[jt]s)$/i.test(name)) {
                return 0;
            }
            if (/\.(md|mdx|txt)$/i.test(name)) {
                return 1;
            }
            if (/\.(ts|tsx|js|jsx|mjs|cjs|json|scss|css|html|py|rs|go)$/i.test(name)) {
                return 2;
            }
            return 4;
        };

        /**
         * The walk of the tree.
         *
         * The walk does not stop when the memory is full: the files that do not fit are
         * **marked** as spilled — they stay on the disk, and the note of them says so.
         *
         * @param {string} dir
         * @param {number} depth
         * @returns {Promise<void>}
         */
        const walk = async (dir, depth) => {
            if (depth > maxDepth) {
                return;
            }
            let entries = [];
            try {
                entries = await native.readdir(dir);
            } catch {
                return;
            }
            // The order of the weight: the important files go into the memory first.
            entries.sort((a, b) => (weightOf(a.name) - weightOf(b.name))
                || a.name.localeCompare(b.name));
            for (const entry of entries) {
                const full = path.join(dir, entry.name);
                if (entry.isSymbolicLink) {
                    continue;
                }
                if (entry.isDirectory) {
                    // The noisy folders are not the code of the project: the build of it,
                    // the dependencies of it. They stay on the disk, and they are not
                    // even marked — the program has no reason to look for them.
                    if (NOISY_FOLDERS.test(entry.name)) {
                        continue;
                    }
                    await walk(full, depth + 1);
                    continue;
                }
                if (!entry.isFile) {
                    continue;
                }
                // The memory is full: the file stays on the disk, and it is marked.
                if (bytes >= maxBytes || files >= maxFiles) {
                    spilled.push(full);
                    continue;
                }
                let content = null;
                try {
                    content = await native.readFile(full);
                } catch {
                    continue;
                }
                const data = content instanceof Uint8Array ? content : new Uint8Array(content ?? []);
                try {
                    await memory.writeFile(full, data);
                    inMemory.add(resolve(full));
                    files += 1;
                    bytes += data.byteLength;
                } catch {
                    // The file is too big for the memory: it stays on the disk, and it is
                    // marked.
                    spilled.push(full);
                }
            }
        };

        await walk(base, 1);
        return { files, bytes, spilled: spilled.length, skipped };
    };

    /**
     * The backend: the memory first, the disk after.
     */
    const backend = {
        /**
         * @param {string} target
         * @returns {Promise<Uint8Array>}
         */
        readFile: async (target) => {
            const key = resolve(target);
            if (inMemory.has(key)) {
                return await memory.readFile(key);
            }
            return await native.readFile(target);
        },

        /**
         * @param {string} target
         * @param {Uint8Array} bytes
         * @returns {Promise<void>}
         */
        writeFile: async (target, bytes) => {
            const key = resolve(target);
            // The write goes to the disk: the file must survive the run.
            await native.writeFile(target, bytes);
            // And the memory forgets it: the memory holds the code of the project, and
            // the code of the project has just changed.
            if (inMemory.has(key)) {
                inMemory.delete(key);
                await memory.unlink(key).catch(() => { });
            }
        },

        /**
         * @param {string} target
         * @returns {Promise<Array<{ name: string, isDirectory: boolean, isFile: boolean, isSymbolicLink: boolean, size: number }>>}
         */
        readdir: async (target) => {
            const key = resolve(target);
            let entries = [];
            try {
                entries = await native.readdir(target);
            } catch {
                entries = [];
            }
            // The files of the memory that are not on the disk — the program may have
            // written them there.
            const known = new Set(entries.map((entry) => entry.name));
            for (const [nodeKey, value] of memory.nodes.entries()) {
                const relative = path.relative(key, nodeKey);
                if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
                    continue;
                }
                if (relative.includes(path.sep)) {
                    continue;
                }
                const name = relative;
                if (known.has(name)) {
                    const item = entries.find((entry) => entry.name === name);
                    if (item && value.bytes && item.size === 0) {
                        item.size = value.bytes.byteLength;
                    }
                    continue;
                }
                known.add(name);
                entries.push({
                    name,
                    isDirectory: value.isDirectory,
                    isFile: !value.isDirectory,
                    isSymbolicLink: false,
                    size: value.bytes ? value.bytes.byteLength : 0,
                });
            }
            return entries;
        },

        /**
         * @param {string} target
         * @returns {Promise<object|null>}
         */
        stat: async (target) => {
            const key = resolve(target);
            if (inMemory.has(key)) {
                return await memory.stat(key);
            }
            return await native.stat(target);
        },

        /**
         * @param {string} target
         * @returns {Promise<object|null>}
         */
        lstat: async (target) => {
            const key = resolve(target);
            if (inMemory.has(key)) {
                return await memory.lstat(key);
            }
            return await native.lstat(target);
        },

        /**
         * @param {string} target
         * @returns {Promise<string>}
         */
        realpath: async (target) => {
            const key = resolve(target);
            if (inMemory.has(key)) {
                return await memory.realpath(key);
            }
            return await native.realpath(target);
        },

        /**
         * @param {string} target
         * @returns {Promise<void>}
         */
        unlink: async (target) => {
            const key = resolve(target);
            if (inMemory.has(key)) {
                inMemory.delete(key);
                await memory.unlink(key).catch(() => { });
            }
            await native.unlink(target);
        },

        /**
         * @param {string} target
         * @param {{ recursive?: boolean }} options
         * @returns {Promise<string|undefined>}
         */
        mkdir: async (target, options = {}) => {
            const key = resolve(target);
            await memory.mkdir(key, { recursive: options.recursive === true }).catch(() => { });
            return await native.mkdir(target, options);
        },

        /**
         * @param {string} from
         * @param {string} to
         * @returns {Promise<void>}
         */
        rename: async (from, to) => {
            await native.rename(from, to);
            const fromKey = resolve(from);
            const toKey = resolve(to);
            if (inMemory.has(fromKey)) {
                inMemory.delete(fromKey);
                await memory.unlink(fromKey).catch(() => { });
            }
            inMemory.delete(toKey);
        },

        /**
         * @param {string} from
         * @param {string} to
         * @param {{ recursive?: boolean, force?: boolean }} options
         * @returns {Promise<void>}
         */
        copy: async (from, to, options = {}) => {
            await native.copy(from, to, options);
            inMemory.delete(resolve(to));
        },
    };

    return {
        backend,
        memory,
        preload: preloadProject,
        note,
        /**
         * The card of the preload: how much of the project is in the memory.
         *
         * @returns {{ files: number, bytes: number, spilled: number, cap: number }}
         */
        card: () => ({
            files: inMemory.size,
            bytes: memory.used(),
            spilled: spilled.length,
            cap,
        }),
    };
}
