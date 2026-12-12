/**
 * @file src/remote/fs.js
 * @module remote/fs
 * @purpose The backend of the files of a remote machine: the same shape the access of the
 *          house expects, served by the SFTP channel of the connection.
 *
 *   The access does not know how the disk is reached (`fs/fs.js`), so a remote machine is
 *   a **backend** like the memory one: the rules of the paths, the limits of the reads
 *   and the atomic write stay the same, and only the bytes travel over the network.
 *
 *   Two things are translated here, because the two worlds name them differently:
 *
 *   - **the state of a path** — SFTP answers a mode, a size and a time in seconds; the
 *     facade reads `isDirectory`, `isFile`, `isSymbolicLink`, `size` and `mtimeMs`;
 *   - **the errors** — SFTP answers a number (`2` is "no such file"); the rules of the
 *     paths of the house read `ENOENT`, `ENOTDIR` and `EACCES`.
 *
 *   The rename is the one that needs care: the facade writes a file next to the target
 *   and renames it over the target, and a plain SFTP rename refuses a target that
 *   exists. The server of OpenSSH speaks `posix-rename@openssh.com`, which replaces the
 *   target atomically; when a server does not, the target is removed first — the write
 *   is then not atomic, and the note of the module says so.
 *
 * @depends node:path, remote/connection
 * @usedBy remote/access
 * @exports SFTP_ERRORS, translateSftpError, createSshFileSystem
 * @ai.tags ssh, sftp, filesystem, access, remote
 * @ai.hint io
 */

import path from 'node:path';

/** The numbers of SFTP that mean something to the rules of the house. */
export const SFTP_ERRORS = Object.freeze({
    2: 'ENOENT',
    3: 'EACCES',
    4: 'EIO',
    5: 'EIO',
    6: 'ENOTCONN',
    7: 'ENOTCONN',
    8: 'ENOTSUP',
    11: 'EEXIST',
});

/** The masks of the mode of a file: S_IFMT and the kinds of the house. */
const KIND_MASK = 0o170000;
const KIND_DIR = 0o040000;
const KIND_FILE = 0o100000;
const KIND_LINK = 0o120000;

/**
 * Translate an error of SFTP into the error the house reads.
 *
 * An error that is not a number is not an answer of the file system (the connection
 * died, the channel closed): it is passed as it is, so the caller sees the truth.
 *
 * @param {Error} error the error of SFTP
 * @param {string} [target] the path of the operation
 * @returns {Error}
 * @exports
 * @ai.hint pure
 */
export function translateSftpError(error, target = '') {
    const code = error?.code;
    if (typeof code !== 'number') return error;
    const mapped = SFTP_ERRORS[code] ?? 'EIO';
    const out = new Error(`${mapped}: ${error?.message ?? 'the remote file system refused'}, '${target}'`);
    out.code = mapped;
    out.sftpCode = code;
    if (target) out.path = target;
    return out;
}

/**
 * The state of a path in the shape the facade expects.
 * @param {object} attrs the attributes of SFTP
 * @returns {{ size: number, isDirectory: boolean, isFile: boolean, isSymbolicLink: boolean, mtimeMs: number }}
 */
function stateOf(attrs) {
    const mode = Number(attrs?.mode ?? 0);
    const kind = mode & KIND_MASK;
    const hasKind = kind !== 0;
    return {
        size: Number.isFinite(attrs?.size) ? Number(attrs.size) : 0,
        isDirectory: hasKind ? kind === KIND_DIR : Boolean(attrs?.isDirectory?.()),
        isFile: hasKind ? kind === KIND_FILE : Boolean(attrs?.isFile?.()),
        isSymbolicLink: hasKind ? kind === KIND_LINK : Boolean(attrs?.isSymbolicLink?.()),
        // SFTP sends the time in whole seconds.
        mtimeMs: Number.isFinite(attrs?.mtime) ? Number(attrs.mtime) * 1000 : 0,
    };
}

/**
 * The backend of the files of one SFTP channel.
 *
 * @param {object} sftp the channel of the files (`entry.sftp()` of a connection)
 * @returns {object} the backend of the access
 * @exports
 * @ai.hint io
 */
export function createSshFileSystem(sftp) {
    if (!sftp) throw new Error('The remote file system needs an SFTP channel.');

    /**
     * One call of SFTP as a promise, with the error translated.
     * @param {string} method the method of the channel
     * @param {...unknown} args the arguments of the method
     * @returns {Promise<unknown>}
     */
    const call = (method, ...args) => new Promise((resolve, reject) => {
        const target = typeof args[0] === 'string' ? args[0] : '';
        try {
            sftp[method](...args, (error, result) => (error ? reject(translateSftpError(error, target)) : resolve(result)));
        } catch (error) {
            reject(translateSftpError(error, target));
        }
    });

    /** A path that is not there. */
    const missing = (target) => {
        const error = new Error(`ENOENT: no such file or directory, '${target}'`);
        error.code = 'ENOENT';
        error.path = target;
        return error;
    };

    /** The state of a path, or `null` when it is not there. */
    const stateOrNull = async (method, target) => {
        try {
            return stateOf(await call(method, target));
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
            throw error;
        }
    };

    /** Whether the target of a rename already exists. */
    const exists = async (target) => Boolean(await stateOrNull('stat', target));

    const backend = {
        /**
         * @param {string} target
         * @returns {Promise<Uint8Array>}
         */
        readFile: async (target) => new Uint8Array(await call('readFile', target)),
        /**
         * @param {string} target
         * @param {Uint8Array} bytes
         * @returns {Promise<void>}
         */
        writeFile: async (target, bytes) => {
            await call('writeFile', target, Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? [])));
        },
        /**
         * @param {string} target
         * @returns {Promise<{ name: string, isDirectory: boolean, isFile: boolean, isSymbolicLink: boolean, size: number }[]>}
         */
        readdir: async (target) => {
            const items = await call('readdir', target);
            return (Array.isArray(items) ? items : []).map((item) => {
                const state = stateOf(item?.attrs);
                return {
                    name: String(item?.filename ?? ''),
                    isDirectory: state.isDirectory,
                    isFile: state.isFile,
                    isSymbolicLink: state.isSymbolicLink,
                    size: state.size,
                };
            });
        },
        /**
         * @param {string} target
         * @returns {Promise<object|null>}
         */
        stat: (target) => stateOrNull('stat', target),
        /**
         * @param {string} target
         * @returns {Promise<object|null>}
         */
        lstat: (target) => stateOrNull('lstat', target),
        /**
         * The real name of a path. A path that is not there is its own real name: the
         * rules of the house resolve the deepest part that exists.
         * @param {string} target
         * @returns {Promise<string>}
         */
        realpath: async (target) => {
            try {
                return String(await call('realpath', target));
            } catch (error) {
                if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return target;
                throw error;
            }
        },
        /**
         * @param {string} target
         * @returns {Promise<void>}
         */
        unlink: async (target) => {
            await call('unlink', target);
        },
        /**
         * @param {string} target
         * @param {{ recursive?: boolean }} options
         * @returns {Promise<string>}
         */
        mkdir: async (target, { recursive = false } = {}) => {
            if (!recursive) {
                await call('mkdir', target);
                return target;
            }
            // SFTP makes one directory at a time: the path is built from the root down,
            // and a directory that is already there is not an error.
            const parts = String(target).split('/').filter(Boolean);
            let built = '';
            for (const part of parts) {
                built += `/${part}`;
                const state = await stateOrNull('stat', built);
                if (state?.isDirectory) continue;
                if (state) {
                    const error = new Error(`EEXIST: the path exists and is not a directory, '${built}'`);
                    error.code = 'EEXIST';
                    error.path = built;
                    throw error;
                }
                try {
                    await call('mkdir', built);
                } catch (error) {
                    const again = await stateOrNull('stat', built);
                    if (!again?.isDirectory) throw error;
                }
            }
            return target;
        },
        /**
         * Rename, replacing the target when it is there.
         * @param {string} from
         * @param {string} to
         * @returns {Promise<void>}
         */
        rename: async (from, to) => {
            const replaced = await new Promise((resolve) => {
                try {
                    sftp.ext_openssh_rename(from, to, (error) => resolve(!error));
                } catch {
                    // The server does not speak the extension: the plain rename follows.
                    resolve(false);
                }
            });
            if (replaced) return;
            if (await exists(to)) await call('unlink', to);
            await call('rename', from, to);
        },
        /**
         * Copy a file or a tree.
         *
         * SFTP has no copy on the server: the bytes travel through this process. The
         * rules are the ones of the facade — the destination must not exist unless the
         * caller asks for the overwrite.
         *
         * @param {string} from
         * @param {string} to
         * @param {{ recursive?: boolean, force?: boolean }} [options]
         * @returns {Promise<void>}
         */
        copy: async (from, to, { recursive = true, force = false } = {}) => {
            const info = await stateOrNull('lstat', from);
            if (!info) throw missing(from);
            const taken = await exists(to);
            if (taken && !force) {
                const error = new Error(`EEXIST: file already exists, '${to}'`);
                error.code = 'EEXIST';
                error.path = to;
                throw error;
            }
            if (!info.isDirectory) {
                await backend.writeFile(to, await backend.readFile(from));
                return;
            }
            if (!recursive) {
                const error = new Error(`EISDIR: the copy of a directory needs the recursive mode, '${from}'`);
                error.code = 'EISDIR';
                error.path = from;
                throw error;
            }
            await backend.mkdir(to, { recursive: true });
            for (const item of await backend.readdir(from)) {
                if (!item.name) continue;
                await backend.copy(path.posix.join(from, item.name), path.posix.join(to, item.name), { recursive, force: true });
            }
        },
    };
    return backend;
}
