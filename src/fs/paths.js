/**
 * @file src/fs/paths.js
 * @module fs/paths
 * @purpose The rules of the paths: the model names a path, the access decides whether it may
 *          be touched.
 *
 *   Three rules live here, and they live here only:
 *
 *   1. a path may not leave the root of the run — neither through `..` nor through a
 *      symbolic link;
 *   2. the secret files and the secret directories are never accessible;
 *   3. the read-only directories may be read, but never written.
 *
 *   The rules do not know how the disk is reached: the caller gives the `lstat` and the
 *   `realpath` of its backend, so the same rules hold for a native disk, for a memory disk
 *   and for a remote one.
 *
 * @depends node:path, node:fs/promises, fs/realpath
 * @usedBy access/index, agent/paths, agent/fs-tools
 * @exports PROTECTED_FILES, FORBIDDEN_DIRS, READ_ONLY_DIRS, NOISY_DIRS, DEFAULT_MESSAGES,
 *          isProtectedFileName, isForbiddenDirName, isReadOnlyDirName, toPosix, isInside,
 *          realRootsOf, resolveInside, createPathAccess
 * @ai.tags paths, sandbox, access
 * @ai.hint pure
 * @changed 2026-12-11 Ссылки корня — часть проекта: путь через них не выходит за корень.
 * @changed 2026-12-13 У правил появился `pathApi`: те же правила для локального корня и
 *          для удалённого (`path.posix`).
 */

import path from 'node:path';
import { lstat as nodeLstat, readdir as nodeReaddir } from 'node:fs/promises';
import { resolveRealPath } from './realpath.js';

/** Names that are never readable or writable: the secrets and the keys. */
export const PROTECTED_FILES = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;

/** The directories that are never accessible at all. */
export const FORBIDDEN_DIRS = /^(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker)$/i;

/** The directories that may be read, but never written. */
export const READ_ONLY_DIRS = /^(?:\.git|node_modules)$/i;

/** The directories that are skipped by the listing and the search. */
export const NOISY_DIRS = /^(?:\.git|node_modules|\.hg|\.svn|dist|build|coverage|\.next|\.nuxt|\.cache|\.venv|venv|__pycache__|target|\.ai-agent|\.ai-serve|\.backup)$/i;

/**
 * The words of the refusals.
 *
 * A package may speak in its own language: the messages are a parameter, the rules are
 * not. Every message is a function, and every one of them may be replaced.
 * @type {Readonly<{ outside: Function, secret: Function, denied: Function, readOnly: Function, symlink: Function }>}
 * @exports
 * @ai.hint pure
 */
export const DEFAULT_MESSAGES = Object.freeze({
    outside: (relative) => `The path is outside the working directory: ${relative}`,
    secret: (rel) => `The file with the secret is not accessible: ${rel}`,
    denied: (rel) => `The access is denied: ${rel}`,
    readOnly: (segment, rel) => `The write into ${segment} is denied: ${rel}`,
    symlink: (rel) => `The path through a symbolic link leaves the working directory: ${rel}`,
});

/**
 * Whether the name is a secret or a key file.
 * @param {string} name the name of the file, not a path
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isProtectedFileName(name) {
    return PROTECTED_FILES.test(String(name ?? ''));
}

/**
 * Whether the name is a directory the model must never enter.
 * @param {string} name
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isForbiddenDirName(name) {
    return FORBIDDEN_DIRS.test(String(name ?? ''));
}

/**
 * Whether the name is a directory that may be read, but never written.
 * @param {string} name
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isReadOnlyDirName(name) {
    return READ_ONLY_DIRS.test(String(name ?? ''));
}

/**
 * Rewrite a relative path with forward slashes.
 * @param {string} relative
 * @param {object} [pathApi] the flavour of the paths: `path` of the machine, or
 *   `path.posix` for a remote one
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function toPosix(relative, pathApi = path) {
    return String(relative ?? '').split(pathApi.sep).join('/');
}

/**
 * Whether the candidate is the root itself or a path under it.
 * @param {string} root
 * @param {string} candidate
 * @param {object} [pathApi] the flavour of the paths: `path` of the machine, or
 *   `path.posix` for a remote one
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isInside(root, candidate, pathApi = path) {
    const relative = pathApi.relative(root, candidate);
    return relative === '' || (!pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`));
}

/** Whether a failed filesystem lookup means only that the path is absent. */
function isMissingPath(error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

/**
 * Resolve a path of the model into an absolute path inside the root.
 *
 * The escape is checked twice: once for the written path (`..`), and once for the real
 * path of the deepest existing part, so a symbolic link cannot lead out of the root.
 *
 * @param {string} root the absolute root of the run
 * @param {string} relative the path of the model
 * @param {{ forWrite?: boolean, allowRoot?: boolean,
 *           lstat?: (path: string) => Promise<unknown>,
 *           realpath?: (path: string) => Promise<string> }} [options]
 * @returns {Promise<{ abs: string, rel: string }>} the absolute path and the POSIX path
 *   relative to the root
 * @exports
 * @ai.hint io
 */
/**
 * The real roots of the run: the root itself and the folders it links to.
 *
 * The house keeps its projects **beside** the workspace and links to them: the root of the
 * run holds a link to every project of the house (`submodules -> ..\submodules`). A link of
 * the root is therefore **part of the project**, and a path through it does not leave the
 * working directory.
 *
 * A link deeper than the root is not: a link inside a project may lead anywhere, and the
 * guard of the secrets still holds there.
 *
 * @param {string} base the absolute root of the run
 * @param {{ realpath?: Function, readdir?: Function|null, pathApi?: object }} options
 * @returns {Promise<string[]>} the real paths of the roots
 * @exports
 * @ai.hint io
 */
export async function realRootsOf(base, { realpath, readdir = null, pathApi = path } = {}) {
    const roots = [];
    const realBase = await realpath(base).catch(() => base);
    roots.push(realBase);
    if (typeof readdir !== 'function') { return roots; }
    let entries = [];
    try {
        entries = await readdir(base, { withFileTypes: true });
    } catch {
        return roots;
    }
    for (const entry of entries) {
        if (!entry?.isSymbolicLink?.()) { continue; }
        const real = await realpath(pathApi.join(base, entry.name)).catch(() => null);
        if (real) { roots.push(real); }
    }
    return roots;
}

/**
 * Resolve a path of the model into an absolute path inside the root.
 *
 * The escape is checked twice: once for the written path (`..`), and once for the real
 * path of the deepest existing part, so a symbolic link cannot lead out of the root.
 *
 * **The links of the root are the project.** The house keeps its projects beside the
 * workspace and links to them, and a path through such a link is inside the working
 * directory — the check is made against the real paths of the root **and** of the folders
 * it links to.
 *
 * @param {string} root the absolute root of the run
 * @param {string} relative the path of the model
 * @param {{ forWrite?: boolean, allowRoot?: boolean,
 *           lstat?: (path: string) => Promise<unknown>,
 *           realpath?: (path: string) => Promise<string>,
 *           readdir?: ((path: string, options: object) => Promise<object[]>) | null,
 *           pathApi?: object, messages?: object }} [options]
 *   `pathApi` is the flavour of the paths: `path` of the machine by default, `path.posix`
 *   for a remote root — the rules are the same, the separators are not.
 * @returns {Promise<{ abs: string, rel: string }>} the absolute path and the POSIX path
 *   relative to the root
 * @exports
 * @ai.hint io
 */
export async function resolveInside(root, relative, {
    forWrite = false,
    allowRoot = true,
    lstat = nodeLstat,
    realpath = resolveRealPath,
    readdir = nodeReaddir,
    pathApi = path,
    messages = {},
} = {}) {
    if (typeof relative !== 'string') throw new Error('The path must be a string.');
    if (relative.includes('\0')) throw new Error('The path contains a NUL.');
    const words = { ...DEFAULT_MESSAGES, ...(messages ?? {}) };
    const base = pathApi.resolve(String(root));
    const cleaned = relative.trim() === '' || relative.trim() === '.' ? '.' : relative.trim();
    const abs = pathApi.resolve(base, cleaned);
    if (!isInside(base, abs, pathApi)) throw new Error(words.outside(relative));
    const rel = toPosix(pathApi.relative(base, abs), pathApi);
    if (rel === '' && !allowRoot) throw new Error('A path to a file is needed, not to the root.');
    const segments = rel ? rel.split('/') : [];
    for (const [index, segment] of segments.entries()) {
        if (FORBIDDEN_DIRS.test(segment)) throw new Error(words.denied(rel));
        if (index === segments.length - 1 && PROTECTED_FILES.test(segment)) throw new Error(words.secret(rel));
        if (forWrite && READ_ONLY_DIRS.test(segment)) throw new Error(words.readOnly(segment, rel));
    }
    if (lstat && realpath) {
        const realRoots = await realRootsOf(base, { realpath, readdir, pathApi });
        let probe = abs;
        for (;;) {
            // The root itself is trusted: it is the place the user gave to the run.
            if (probe === base) break;
            let info;
            try {
                info = await lstat(probe);
            } catch (error) {
                if (!isMissingPath(error)) throw error;
                info = null;
            }
            if (info) {
                const real = await realpath(probe);
                const inside = realRoots.some((realRoot) => isInside(realRoot, real, pathApi));
                if (!inside) throw new Error(words.symlink(rel));
                break;
            }
            const parent = pathApi.dirname(probe);
            if (parent === probe) break;
            probe = parent;
        }
    }
    return { abs, rel: rel || '.' };
}

/**
 * The access of one root: the root itself and the resolver of the paths.
 *
 * @param {{ root: string, lstat?: Function, realpath?: Function, pathApi?: object }} options
 * @returns {{ root: string, resolve: (relative: string, options?: object) => Promise<{ abs: string, rel: string }> }}
 * @exports
 * @ai.hint pure
 */
export function createPathAccess({ root, lstat = null, realpath = null, pathApi = path } = {}) {
    const base = pathApi.resolve(String(root ?? process.cwd()));
    return {
        root: base,
        /**
         * @param {string} relative
         * @param {{ forWrite?: boolean, allowRoot?: boolean }} [options]
         * @returns {Promise<{ abs: string, rel: string }>}
         */
        resolve: (relative, options = {}) => resolveInside(base, relative, {
            ...options,
            pathApi,
            ...(typeof options.lstat === 'function' || typeof lstat === 'function'
                ? { lstat: options.lstat ?? lstat }
                : {}),
            ...(typeof options.realpath === 'function' || typeof realpath === 'function'
                ? { realpath: options.realpath ?? realpath }
                : {}),
        }),
    };
}
