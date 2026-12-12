/**
 * @file src/remote/mount.js
 * @module remote/mount
 * @purpose A directory of a remote machine as a directory (or a disk) of this one, through
 *          a program of the system that mounts it.
 *
 *   The files of a remote machine are reachable through the SFTP backend of the house
 *   (`remote/fs`), and that is the way the agent works with them. Sometimes the user wants
 *   the files to be **there** — to open them in an editor, to build them with a tool of
 *   this machine. That is a mount, and a mount is a job for a program of the system:
 *
 *   - **Windows** — `SSHFS-Win` (`net use X: \\sshfs\user@host\path`) or `rclone mount`;
 *   - **POSIX** — `sshfs` (`sshfs user@host:/path /mnt`) or `rclone mount`.
 *
 *   `node:vfs` is not an answer here: its providers are synchronous, and a file system
 *   over a network cannot be. So the mount is delegated, the program is found in the
 *   `PATH`, and the answer says which one was used and how to unmount it.
 *
 *   The mount is **explicit**: nothing is mounted because a host was named. A tool that
 *   mounts a disk is a tool the user asked for.
 *
 * @depends node:child_process, node:fs, node:path, remote/config, remote/quote
 * @usedBy external
 * @exports detectMountBackend, freeDriveLetter, mountRemote, mountCommandLine
 * @ai.tags ssh, sshfs, rclone, mount, remote
 * @ai.hint io
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveSshHost, readSshConfig, sshHome } from './config.js';
import { quoteShell } from './quote.js';

/** How long the mount may take before it is declared failed. */
const MOUNT_TIMEOUT_MS = 20_000;

/** The extensions a program of Windows may have. */
const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat', '.com'];

/**
 * Find a program in the `PATH`.
 * @param {string} name
 * @param {object} env
 * @returns {string|null} the full path of the program
 */
function findProgram(name, env) {
    const raw = env?.PATH ?? env?.Path ?? '';
    const directories = String(raw).split(path.delimiter).filter(Boolean);
    const extensions = process.platform === 'win32' ? WINDOWS_EXTENSIONS : [''];
    for (const directory of directories) {
        for (const extension of extensions) {
            const candidate = path.join(directory, `${name}${extension}`);
            if (existsSync(candidate)) return candidate;
        }
    }
    return null;
}

/**
 * The program that may mount a remote directory on this machine.
 *
 * The order is the order of the house: the SSHFS of the system first (it is the same
 * `ssh` the user already configured), `rclone` after it (it takes a port and an agent
 * without a configuration file).
 *
 * @param {{ env?: object }} [options]
 * @returns {{ name: 'sshfs-win'|'sshfs'|'rclone', command: string }|null}
 * @exports
 * @ai.hint pure
 */
export function detectMountBackend({ env = process.env } = {}) {
    const windows = process.platform === 'win32';
    const sshfs = findProgram(windows ? 'sshfs-win' : 'sshfs', env);
    if (sshfs) return { name: windows ? 'sshfs-win' : 'sshfs', command: sshfs };
    const rclone = findProgram('rclone', env);
    if (rclone) return { name: 'rclone', command: rclone };
    return null;
}

/**
 * The first free letter of a disk of Windows, from `Z` down to `G`.
 * @returns {string|null} the letter with a colon (`Z:`), or `null` when none is free
 * @exports
 * @ai.hint pure
 */
export function freeDriveLetter() {
    if (process.platform !== 'win32') return null;
    for (let code = 'Z'.charCodeAt(0); code >= 'G'.charCodeAt(0); code -= 1) {
        const letter = `${String.fromCharCode(code)}:`;
        if (!existsSync(`${letter}\\`)) return letter;
    }
    return null;
}

/**
 * Run a program and wait for its end.
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeoutMs?: number, env?: object }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function runOnce(command, args, { timeoutMs = MOUNT_TIMEOUT_MS, env = process.env } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { env, windowsHide: true, shell: false });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => child.kill(), timeoutMs);
        timer.unref?.();
        child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', (error) => { clearTimeout(timer); reject(error); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ code: Number.isInteger(code) ? code : 1, stdout, stderr }); });
    });
}

/**
 * Wait until a directory (or a disk) answers.
 * @param {string} point
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function waitForMount(point, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (existsSync(point)) return true;
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => { const timer = setTimeout(resolve, 250); timer.unref?.(); });
    }
}

/**
 * Mount a directory of a remote machine.
 *
 * @param {string|object} target the name of the host, or the parameters of the connection
 * @param {{ remotePath?: string, mountPoint?: string|null, backend?: string|null,
 *           volume?: string, env?: object, config?: object[]|null, home?: string|null,
 *           timeoutMs?: number }} [options]
 *   `mountPoint` — where to mount: a directory of POSIX, a letter of a disk on Windows
 *   (the first free one by default). `backend` — `sshfs-win`, `sshfs` or `rclone`; the
 *   first one that is installed is used.
 * @returns {Promise<{ backend: string, mountPoint: string, command: string, args: string[],
 *   host: string, user: string, port: number, remotePath: string,
 *   unmount: () => Promise<{ code: number, stdout: string, stderr: string }|null> }>}
 * @exports
 * @ai.hint io
 */
export async function mountRemote(target, {
    remotePath = '/',
    mountPoint = null,
    backend = null,
    volume = null,
    env = process.env,
    config = null,
    home = null,
    timeoutMs = MOUNT_TIMEOUT_MS,
} = {}) {
    const asked = typeof target === 'string' ? { host: target } : { ...(target ?? {}) };
    const directory = home ?? sshHome(env);
    const blocks = config ?? await readSshConfig({ env, home: directory });
    const info = resolveSshHost(asked.host, { config: blocks, env, home: directory });
    const host = asked.hostname ?? info.host;
    const user = asked.user ?? info.user;
    const port = Number.isSafeInteger(asked.port) && asked.port > 0 ? asked.port : info.port;
    const remote = String(remotePath || '/');

    const found = backend
        ? { name: backend, command: findProgram(backend === 'sshfs-win' ? 'sshfs-win' : backend, env) }
        : detectMountBackend({ env });
    if (!found?.command) {
        throw new Error('No program of this machine can mount a remote directory: install SSHFS-Win (Windows), sshfs (Linux) or rclone.');
    }
    const windows = process.platform === 'win32';
    const point = mountPoint ?? (windows ? freeDriveLetter() : null);
    if (!point) throw new Error('The mount needs a place: a free letter of a disk is not found, name the mountPoint.');

    // The UNC form of SSHFS-Win has no place for a port: a host on another port goes
    // through rclone, which takes one.
    const name = found.name === 'sshfs-win' && port !== 22 && backend === null ? 'rclone' : found.name;
    const command = name === found.name ? found.command : findProgram('rclone', env);
    if (!command) throw new Error(`The mount of ${host}:${port} needs rclone (SSHFS-Win takes the port 22 only).`);

    if (name === 'sshfs-win') {
        // `net use X: \\sshfs\user@host\path` — the network provider of SSHFS-Win mounts
        // the directory and the command ends when the disk is there.
        const unc = `\\\\sshfs\\${user ? `${user}@` : ''}${host}${remote.replace(/\//g, '\\')}`;
        const answer = await runOnce('net', ['use', point, unc], { timeoutMs, env });
        if (answer.code !== 0) throw new Error(`The mount of ${unc} on ${point} failed: ${answer.stderr || answer.stdout}`);
        return {
            backend: name,
            mountPoint: point,
            command: 'net',
            args: ['use', point, unc],
            host,
            user,
            port,
            remotePath: remote,
            unmount: () => runOnce('net', ['use', point, '/delete', '/y'], { timeoutMs, env }),
        };
    }

    if (name === 'sshfs') {
        const source = `${user ? `${user}@` : ''}${host}:${remote}`;
        const args = ['-p', String(port), source, point, '-o', 'reconnect'];
        const child = spawn(command, args, { env, windowsHide: true, stdio: 'ignore', detached: false });
        child.unref?.();
        if (!await waitForMount(point, timeoutMs)) {
            child.kill();
            throw new Error(`The mount of ${source} on ${point} did not answer in ${timeoutMs} ms.`);
        }
        return {
            backend: name,
            mountPoint: point,
            command,
            args,
            host,
            user,
            port,
            remotePath: remote,
            unmount: async () => {
                child.kill();
                return await runOnce('fusermount', ['-u', point], { timeoutMs, env })
                    .catch(() => runOnce('umount', [point], { timeoutMs, env }))
                    .catch(() => null);
            },
        };
    }

    // rclone: the connection string carries everything, the agent of the machine is used
    // for the key, and the known hosts of OpenSSH keep the check of the host.
    const parts = [`host=${host}`, `port=${port}`];
    if (user) parts.push(`user=${user}`);
    parts.push('key_use_agent=true');
    const known = info.knownHostsFiles[0] ?? path.join(directory, 'known_hosts');
    if (existsSync(known)) parts.push(`known_hosts_file=${known}`);
    const source = `:sftp,${parts.join(',')}:${remote}`;
    const args = ['mount', source, point, '--vfs-cache-mode', 'writes'];
    if (volume) args.push('--volname', volume);
    const child = spawn(command, args, { env, windowsHide: true, stdio: 'ignore', detached: false });
    child.unref?.();
    if (!await waitForMount(point, timeoutMs)) {
        child.kill();
        throw new Error(`The mount of ${source} on ${point} did not answer in ${timeoutMs} ms.`);
    }
    return {
        backend: 'rclone',
        mountPoint: point,
        command,
        args,
        host,
        user,
        port,
        remotePath: remote,
        unmount: async () => {
            child.kill();
            return await runOnce('fusermount', ['-u', point], { timeoutMs, env }).catch(() => null);
        },
    };
}

/**
 * The command line of a mount, as the user would write it in a terminal.
 * @param {{ command: string, args: string[] }} mount
 * @returns {string}
 */
export function mountCommandLine(mount) {
    return [quoteShell(mount?.command ?? ''), ...(mount?.args ?? []).map((item) => quoteShell(item))].join(' ');
}
