/**
 * @file src/fs/realpath.js
 * @module fs/realpath
 * @purpose Resolve a path into its real name on any volume: the disk of the system, a RAM disk,
 *          a network share.
 *
 *   Node.js has two realpaths, and they are not the same.
 *
 *   The native one (`fs/promises.realpath`) asks the driver of the volume for the identity of
 *   the file and answers with the path of the file itself. It is fast, and it is exact. But a
 *   driver that does not know the files of the volume the way NTFS knows them — a RAM disk,
 *   some network mounts, some virtual drives — has no answer to give, and says `EISDIR` about
 *   a file that is plainly there. Every path of the house breaks at once, and the reason is
 *   written far from the cause: the volume, not the path.
 *
 *   The second one (`fs.realpath`) is written in JavaScript: it walks the path and reads the
 *   links by itself, and it asks the volume nothing it cannot answer. It is slower, and it
 *   works everywhere.
 *
 *   So the house asks the native one first and falls back to the second one when the volume
 *   cannot answer. The path that comes back is the same path either way, and a path that is
 *   not there is still a path that is not there: the error of the volume is passed on as it is.
 *
 * @depends node:fs, node:fs/promises
 * @usedBy fs/native, fs/paths
 * @exports resolveRealPath
 * @ai.tags filesystem, paths, portability
 * @ai.hint io
 */

import { realpath as legacyRealpath } from 'node:fs';
import { realpath as nativeRealpath } from 'node:fs/promises';

/**
 * The walk of Node.js: it reads the path by itself, link by link.
 *
 * The callback form is used on purpose: it is the one that carries the JavaScript walk of
 * Node.js, and it is not the one that asks the driver of the volume for the identity of the
 * file.
 *
 * @param {string} target the path to resolve
 * @returns {Promise<string>} the real name of the path
 * @ai.hint io
 */
function walkRealpath(target) {
    return new Promise((resolve, reject) => {
        legacyRealpath(target, (error, resolved) => (error ? reject(error) : resolve(resolved)));
    });
}

/**
 * Resolve a path into its real name.
 *
 * The native realpath answers first. When the volume cannot answer it — a RAM disk, a mount
 * that does not know the files of the volume — the walk of Node.js answers instead. When the
 * path is simply not there, the error of the volume is thrown as it is: there is nothing to
 * resolve, and every implementation says the same about it.
 *
 * @param {string} target the path to resolve
 * @param {{ native?: (path: string) => Promise<string>,
 *           walk?: (path: string) => Promise<string> }} [options] the resolver of the volume
 *   and the walk of Node.js; they are parameters so that the fallback may be tested without
 *   a RAM disk
 * @returns {Promise<string>} the real name of the path
 * @throws {Error} the error of the volume, when the path cannot be resolved at all
 * @exports
 * @ai.hint io
 */
export async function resolveRealPath(target, { native = nativeRealpath, walk = walkRealpath } = {}) {
    const wanted = String(target ?? '');
    try {
        return await native(wanted);
    } catch (error) {
        // The path is not there: there is nothing to walk, and the walk would say the same.
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw error;
        try {
            return await walk(wanted);
        } catch (walkError) {
            // A path that is not there is a path that is not there on every volume: the answer
            // of the walk is the truthful one, and the facade of the files counts on it.
            if (walkError?.code === 'ENOENT' || walkError?.code === 'ENOTDIR') throw walkError;
            // Any other failure is the failure of the volume, and the volume is the one to
            // name: its error is the one that says why.
            throw error;
        }
    }
}
