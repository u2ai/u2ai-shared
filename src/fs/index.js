/**
 * @file src/fs/index.js
 * @module fs/index
 * @purpose The access of a run: the files and the commands under one root.
 *
 *   The access is the only door between the model and the machine. It has two halves —
 *   the files and the commands — and both of them work through a backend. The default
 *   backend is the disk and the processes of Node.js; another one may be put in its place
 *   without touching a line of the rules.
 *
 *   ```js
 *   const access = createAccess({ root: process.cwd() });
 *   await access.fs.writeText('notes/todo.md', '# todo');
 *   const answer = await access.exec.run('node', ['--version']);
 *   ```
 *
 * @depends node:path, access/paths, access/fs, access/exec, access/native
 * @usedBy access/index, agent/paths, agent/fs-tools
 * @exports createAccess, ACCESS_LIMITS, EXEC_LIMITS
 * @ai.tags access, filesystem, exec
 * @ai.hint io
 */

import path from 'node:path';
import { createFileSystem, ACCESS_LIMITS } from './fs.js';
import { createCommandRunner, EXEC_LIMITS } from './exec.js';
import { createNativeFileSystem, createNativeExecutor } from './native.js';
import { createFlatFileSystem } from './flatfs.js';

export { ACCESS_LIMITS, EXEC_LIMITS };
export { resolveInside, isInside, toPosix, NOISY_DIRS } from './paths.js';
export { createFlatFileSystem, FLATFS_LIMITS, flatNote } from './flatfs.js';

/**
 * Create the access of one root.
 *
 * @param {{ root?: string, fs?: object|null, exec?: object|null, env?: object,
 *           limits?: object, timeoutMs?: number, messages?: object,
 *           flat?: boolean, preload?: boolean, preloadBytes?: number, pathApi?: object }} [options]
 *   `flat` — the files are served from the memory first, and the disk after. The
 *   memory is filled by the preload.
 *   `preload` — the files of the project are read into the memory before the run.
 *   `pathApi` — the flavour of the paths: `path` of the machine by default, `path.posix`
 *   for a remote root (the backends of a remote machine are built in `remote/`).
 * @returns {{ root: string, fs: object, exec: object, flat: object|null }}
 * @exports
 * @ai.hint io
 */
export function createAccess({
    root = process.cwd(),
    fs = null,
    exec = null,
    env = process.env,
    limits = {},
    timeoutMs = EXEC_LIMITS.timeoutMs,
    messages = {},
    flat = false,
    preload = false,
    preloadBytes = undefined,
    pathApi = path,
} = {}) {
    const base = pathApi.resolve(String(root ?? process.cwd()));
    // The flat file system: the memory first, the disk after. The preload fills the
    // memory before the run, and the note of a path says where the code lives.
    const flatFs = flat ? createFlatFileSystem({ disk: fs, root: base, maxPreloadBytes: preloadBytes }) : null;
    const fileBackend = flatFs ? flatFs.backend : (fs ?? createNativeFileSystem());
    const execBackend = exec ?? createNativeExecutor();
    const access = {
        root: base,
        fs: createFileSystem({ root: base, backend: fileBackend, limits, messages, pathApi }),
        exec: createCommandRunner({
            root: base,
            backend: execBackend,
            env,
            timeoutMs,
            messages,
            pathApi,
            probe: {
                lstat: typeof fileBackend.lstat === 'function' ? fileBackend.lstat : null,
                realpath: typeof fileBackend.realpath === 'function' ? fileBackend.realpath : null,
            },
        }),
        flat: flatFs,
    };
    // The preload: the files of the project go into the memory before the run.
    if (flatFs && preload) {
        access.preload = () => flatFs.preload(base, {
            maxBytes: preloadBytes ?? flatFs.card().cap,
        });
    }
    return access;
}
