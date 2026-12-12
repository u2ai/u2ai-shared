/**
 * @file src/remote/access.js
 * @module remote/access
 * @purpose The access of a remote machine: the files and the commands under one root of
 *          another machine, with the rules of the house.
 *
 *   The access of the house (`fs/index`) does not know how the disk is reached, so a
 *   remote machine is the same access with two other backends and with `path.posix` as
 *   the flavour of the paths. Everything above it — the limits, the rules of the paths,
 *   the secret files, the atomic write — is the code every package of the house already
 *   uses; nothing is re-implemented for the network.
 *
 *   ```js
 *   const access = await createSshAccess({ host: '192.168.0.200' }, { root: '/home/u2re-dev/TestDir' });
 *   await access.fs.writeText('notes/todo.md', '# todo');
 *   const answer = await access.exec.run('uname', ['-srm']);
 *   await access.close();
 *   ```
 *
 *   The flat file system (the memory first, the disk after) is not offered here: it
 *   resolves its keys with the paths of this machine and would read the whole project of
 *   another machine into the memory before the first question.
 *
 * @depends node:path, fs/index, remote/connection, remote/exec, remote/fs
 * @usedBy external
 * @exports createSshAccess, withSsh
 * @ai.tags ssh, access, filesystem, exec, remote
 * @ai.hint io
 */

import path from 'node:path';
import { createAccess } from '../fs/index.js';
import { acquireSsh, releaseSsh, openSsh } from './connection.js';
import { createSshFileSystem } from './fs.js';
import { createSshExecutor } from './exec.js';

/**
 * The home directory of the remote user: where the SFTP channel starts.
 * @param {object} sftp
 * @returns {Promise<string|null>}
 */
function remoteHome(sftp) {
    return new Promise((resolve) => {
        try {
            sftp.realpath('.', (error, value) => resolve(error || !value ? null : String(value)));
        } catch {
            resolve(null);
        }
    });
}

/**
 * The access of a remote machine.
 *
 * @param {string|object} target the name of the host, or the parameters of the connection
 * @param {{ root?: string|null, env?: object, limits?: object, timeoutMs?: number,
 *           messages?: object, pool?: boolean, acceptUnknownHost?: boolean,
 *           config?: object[]|null, home?: string|null }} [options]
 *   `root` is the directory of the remote machine the run may not leave — `null` (the
 *   default) takes the home directory of the remote user, `env` the variables of the
 *   remote side, `pool` — keep the connection in the pool of the process (the default)
 *   instead of closing it with the access.
 * @returns {Promise<{ root: string, fs: object, exec: object, remote: object,
 *   close: () => Promise<void> }>}
 * @exports
 * @ai.hint io
 */
export async function createSshAccess(target = {}, {
    root = null,
    env = {},
    limits = {},
    timeoutMs = undefined,
    messages = {},
    pool = true,
    acceptUnknownHost = false,
    config = null,
    home = null,
} = {}) {
    const entry = pool
        ? await acquireSsh(target, { acceptUnknownHost, config, home })
        : await openSsh(target, { acceptUnknownHost, config, home });
    let sftp;
    let base;
    try {
        sftp = await entry.sftp();
        base = root ?? await remoteHome(sftp) ?? '/';
        if (!String(base).startsWith('/')) {
            throw new Error(`The root of a remote machine is an absolute POSIX path: ${base}`);
        }
    } catch (error) {
        if (pool) releaseSsh(entry); else await entry.dispose();
        throw error;
    }
    const access = createAccess({
        root: base,
        fs: createSshFileSystem(sftp),
        exec: createSshExecutor({ ssh: entry.ssh, env }),
        pathApi: path.posix,
        limits,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        messages,
    });
    access.remote = { ...entry.info, key: entry.key, ssh: entry.ssh, client: entry.client, sftp };
    access.close = async () => {
        if (pool) releaseSsh(entry);
        else await entry.dispose();
    };
    return access;
}

/**
 * The access of a remote machine for the time of one function.
 *
 * The connection is not pooled here: it belongs to the function, and it is closed when
 * the function is done, whatever it answered.
 *
 * @template T
 * @param {string|object} target
 * @param {(access: object) => Promise<T>|T} body
 * @param {object} [options] the options of `createSshAccess`
 * @returns {Promise<T>}
 * @exports
 * @ai.hint io
 */
export async function withSsh(target, body, options = {}) {
    const access = await createSshAccess(target, { ...options, pool: false });
    try {
        return await body(access);
    } finally {
        await access.close();
    }
}
