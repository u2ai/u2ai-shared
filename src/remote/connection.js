/**
 * @file src/remote/connection.js
 * @module remote/connection
 * @purpose One connection of SSH: the parameters of `~/.ssh/config`, the agent or the key
 *          of the user, the key of the host, and the pool of the connections that are open.
 *
 *   The connection is the single door to a remote machine. Everything else of the remote
 *   layer — the files, the commands, the tunnels — is built on top of the object this
 *   module returns, so the rules of the host are decided in one place:
 *
 *   - **the name is resolved against `~/.ssh/config`** — an alias, a `user@host` or a
 *     plain address; an explicit value of the caller wins over the file;
 *   - **the authentication is tried in the order of OpenSSH** — what the caller gave
 *     first, then the agent of the machine (the pipe of OpenSSH on Windows, the socket of
 *     `SSH_AUTH_SOCK` elsewhere), then the identity files of the configuration;
 *   - **the key of the host is verified against `known_hosts`** — a key that replaced a
 *     known one is refused always, an unknown key is let in only when the configuration
 *     says so (`StrictHostKeyChecking no` or `accept-new`) or the caller asks for it.
 *
 *   `ssh2` and `node-ssh` are **optional** dependencies of the house: the packages that
 *   never touch a remote machine must not carry them, so they are loaded here and the
 *   error of a missing one is said in one sentence.
 *
 * @depends node:fs, node:fs/promises, node:os, node:path, remote/config
 * @usedBy remote/access, remote/tunnel, remote/mount
 * @exports loadSshModules, sshTargetKey, openSsh, acquireSsh, releaseSsh, closeAllSsh,
 *          sshPoolSize
 * @ai.tags ssh, connection, pool, remote
 * @ai.hint io
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    readSshConfig,
    resolveSshHost,
    parseKnownHosts,
    createHostVerifier,
    agentCandidates,
    sshHome,
} from './config.js';

/** How long a connection of the pool stays open after the last hand that holds it. */
const IDLE_MS = Number.parseInt(process.env.U2AI_SSH_IDLE_MS ?? '', 10) || 60_000;

/** How long the configuration of the user is held before it is read again. */
const CONFIG_TTL_MS = 5_000;

/** The connections that are open or opening: the key of the target → the entry. */
const pool = new Map();

/** The configuration of the SSH of the user, read once in a while. */
const configs = new Map();

/**
 * Load `node-ssh` (and `ssh2` with it).
 *
 * The packages are optional, so the import is dynamic and the failure is one sentence
 * that says what to do — a stack of a missing module would say nothing to the user.
 *
 * @returns {Promise<{ NodeSSH: Function }>}
 * @exports
 * @ai.hint io
 */
export async function loadSshModules() {
    try {
        const module = await import('node-ssh');
        return { NodeSSH: module.NodeSSH ?? module.default?.NodeSSH };
    } catch (error) {
        throw new Error(`The remote layer needs the packages ssh2 and node-ssh — the optional dependencies of @u2ai/shared are not installed here (${error?.message ?? error})`);
    }
}

/**
 * The key of a target in the pool: the same machine with the same user is one connection.
 * @param {{ host: string, user: string|null, port: number }} info
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function sshTargetKey(info) {
    return `${info?.user ?? ''}@${info?.host ?? ''}:${info?.port ?? 22}`;
}

/**
 * The configuration of the SSH of the user: what the caller gave, or the file read once
 * in a while. A host may be asked for many times in one run, and the file does not change.
 *
 * @param {{ env: object, config?: object[]|null, home?: string|null }} options
 * @returns {Promise<object[]>}
 */
async function configOf({ env, config = null, home = null }) {
    if (Array.isArray(config)) return config;
    const directory = home ?? sshHome(env);
    const found = configs.get(directory);
    if (found && Date.now() - found.at < CONFIG_TTL_MS) return found.blocks;
    const blocks = await readSshConfig({ env, home: directory });
    configs.set(directory, { at: Date.now(), blocks });
    return blocks;
}

/**
 * The known hosts of a target: the files the configuration names, or the two of the home.
 * @param {{ knownHostsFiles?: string[], home: string }} options
 * @returns {Promise<object[]>}
 */
async function knownHostsOf({ knownHostsFiles = [], home }) {
    const files = knownHostsFiles.length
        ? knownHostsFiles
        : [path.join(home, 'known_hosts'), path.join(home, 'known_hosts2')];
    const entries = [];
    for (const file of files) {
        const text = await readFile(file, 'utf8').catch(() => '');
        entries.push(...parseKnownHosts(text));
    }
    return entries;
}

/**
 * The ways the connection may authenticate, in the order OpenSSH tries them.
 * @param {object} asked what the caller gave
 * @param {object} info what the configuration says
 * @param {{ home: string, env: object }} options
 * @returns {object[]}
 */
function authCandidates(asked, info, { home, env }) {
    const list = [];
    if (typeof asked.password === 'string' && asked.password) list.push({ password: asked.password });
    if (asked.privateKey) list.push({ privateKey: asked.privateKey, passphrase: asked.passphrase });
    if (asked.privateKeyPath) list.push({ privateKeyPath: asked.privateKeyPath, passphrase: asked.passphrase });
    for (const agent of agentCandidates({ env, identityAgent: info.identityAgent, exists: existsSync })) {
        list.push({ agent });
    }
    for (const file of info.identityFiles) {
        if (!existsSync(file)) continue;
        list.push({ privateKeyPath: file, passphrase: asked.passphrase });
    }
    // A host without a password and without a key must still be tried: some servers
    // accept `none`, and the refusal of the server is a better answer than a silent skip.
    if (!list.length) list.push({});
    return list;
}

/**
 * Resolve what the caller asked for into the parameters of the connection.
 * @param {string|object} target
 * @param {{ env?: object, config?: object[]|null, home?: string|null }} options
 * @returns {Promise<{ asked: object, info: object, host: string, user: string, port: number,
 *   blocks: object[], home: string }>}
 */
async function resolveTarget(target, { env = process.env, config = null, home = null } = {}) {
    const asked = typeof target === 'string' ? { host: target } : { ...(target ?? {}) };
    if (!asked.host) throw new Error('The remote layer needs the name of a host.');
    const directory = home ?? sshHome(env);
    const blocks = await configOf({ env, config, home: directory });
    const info = resolveSshHost(asked.host, { config: blocks, env, home: directory });
    return {
        asked,
        info,
        host: asked.hostname ?? info.host,
        user: asked.user ?? info.user ?? os.userInfo().username,
        port: Number.isSafeInteger(asked.port) && asked.port > 0 ? asked.port : info.port,
        blocks,
        home: directory,
    };
}

/**
 * Connect to a resolved target.
 * @param {{ asked: object, info: object, host: string, user: string, port: number,
 *   blocks: object[], home: string }} resolved
 * @param {{ env: object, readyTimeoutMs: number, keepaliveIntervalMs: number,
 *   acceptUnknownHost: boolean, jump: boolean }} options
 * @returns {Promise<object>}
 */
async function connect(resolved, { env, readyTimeoutMs, keepaliveIntervalMs, acceptUnknownHost, jump }) {
    const { asked, info, host, user, port, blocks, home } = resolved;
    const { NodeSSH } = await loadSshModules();

    // The jump host: the connection goes through another machine, and the socket is a
    // channel of that connection. A jump that fails is the answer — there is no second
    // way to the host.
    let sock = null;
    let jumper = null;
    const proxyJump = asked.proxyJump ?? (jump ? info.proxyJump : null);
    if (proxyJump) {
        jumper = await openSsh(proxyJump, { env, config: blocks, home, acceptUnknownHost, jump: false });
        sock = await jumper.ssh.forwardOut('127.0.0.1', 0, host, port);
    }

    const entries = await knownHostsOf({ knownHostsFiles: asked.knownHostsFiles ?? info.knownHostsFiles, home });
    const hostVerifier = createHostVerifier({
        host,
        port,
        entries,
        strict: asked.strictHostKeyChecking ?? info.strictHostKeyChecking,
        acceptUnknown: acceptUnknownHost || asked.acceptUnknownHost === true,
    });

    const candidates = authCandidates(asked, info, { home, env });
    const tried = [];
    let lastError = null;
    for (const auth of candidates) {
        const ssh = new NodeSSH();
        try {
            await ssh.connect({
                ...auth,
                host: sock ? undefined : host,
                port,
                username: user,
                sock: sock ?? undefined,
                hostVerifier,
                readyTimeout: readyTimeoutMs,
                keepaliveInterval: keepaliveIntervalMs,
                keepaliveCountMax: 3,
            });
        } catch (error) {
            lastError = error;
            tried.push(`${Object.keys(auth)[0] ?? 'none'}: ${error?.message ?? error}`);
            // A refused key of the host is not a question of authentication: trying
            // another key would only repeat the refusal.
            if (/host verification/i.test(String(error?.message ?? ''))) break;
            try { ssh.dispose(); } catch { /* it never connected */ }
            continue;
        }
        let channel = null;
        return {
            key: sshTargetKey({ host, user, port }),
            info: { ...info, host, user, port },
            ssh,
            client: ssh.connection,
            /**
             * The channel of the files of this connection, opened once.
             * @returns {Promise<object>}
             */
            sftp: () => (channel ??= ssh.requestSFTP()),
            /**
             * Whether the connection is alive.
             * @returns {boolean}
             */
            connected: () => ssh.isConnected(),
            /**
             * Close the connection (and the jump behind it).
             * @returns {Promise<void>}
             */
            dispose: async () => {
                try { ssh.dispose(); } catch { /* it is already gone */ }
                try { sock?.destroy?.(); } catch { /* the channel is gone */ }
                try { await jumper?.dispose?.(); } catch { /* the jump is gone */ }
            },
        };
    }
    try { sock?.destroy?.(); } catch { /* the channel is gone */ }
    try { await jumper?.dispose?.(); } catch { /* the jump is gone */ }
    throw new Error(`SSH ${user}@${host}:${port} — the connection failed (${tried.join('; ') || String(lastError?.message ?? lastError)})`);
}

/**
 * Open one connection.
 *
 * The entry answers `ssh` (the facade of `node-ssh`), `client` (the client of `ssh2`
 * behind it), `sftp()` (the channel of the files, opened once) and `dispose()`.
 *
 * @param {string|object} target the name of the host, or the parameters of the connection
 * @param {{ env?: object, config?: object[]|null, home?: string|null, readyTimeoutMs?: number,
 *           keepaliveIntervalMs?: number, acceptUnknownHost?: boolean, jump?: boolean }} [options]
 * @returns {Promise<{ key: string, info: object, ssh: object, client: object,
 *   sftp: () => Promise<object>, dispose: () => Promise<void>, connected: () => boolean }>}
 * @exports
 * @ai.hint io
 */
export async function openSsh(target = {}, {
    env = process.env,
    config = null,
    home = null,
    readyTimeoutMs = 20_000,
    keepaliveIntervalMs = 15_000,
    acceptUnknownHost = false,
    jump = true,
} = {}) {
    const resolved = await resolveTarget(target, { env, config, home });
    return await connect(resolved, { env, readyTimeoutMs, keepaliveIntervalMs, acceptUnknownHost, jump });
}

/**
 * The connection of a target from the pool, opened when it is not there yet.
 *
 * The pool is what makes a run fast: a tool that reads a file and then runs a command
 * must not pay for two handshakes. The key is the **resolved** machine, so an alias and
 * the address it names are one connection. A connection that died is dropped and opened
 * again.
 *
 * @param {string|object} target
 * @param {object} [options] the options of `openSsh`
 * @returns {Promise<{ key: string, info: object, ssh: object, client: object,
 *   sftp: () => Promise<object>, dispose: () => Promise<void>, connected: () => boolean }>}
 * @exports
 * @ai.hint io
 */
export async function acquireSsh(target, options = {}) {
    const resolved = await resolveTarget(target, options);
    const key = sshTargetKey(resolved);
    const found = pool.get(key);
    if (found) {
        const entry = await found.promise.catch(() => null);
        if (entry?.connected?.()) {
            entry.hands = (entry.hands ?? 0) + 1;
            clearTimeout(entry.idle);
            entry.idle = null;
            return entry;
        }
        pool.delete(key);
        await entry?.dispose?.().catch(() => {});
    }
    const promise = connect(resolved, {
        env: options.env ?? process.env,
        readyTimeoutMs: options.readyTimeoutMs ?? 20_000,
        keepaliveIntervalMs: options.keepaliveIntervalMs ?? 15_000,
        acceptUnknownHost: options.acceptUnknownHost === true,
        jump: options.jump !== false,
    }).then((entry) => {
        entry.hands = 1;
        entry.idle = null;
        const drop = () => {
            if (pool.get(key)?.promise === promise) pool.delete(key);
        };
        entry.client?.once?.('close', drop);
        entry.client?.once?.('error', drop);
        return entry;
    });
    pool.set(key, { promise });
    try {
        return await promise;
    } catch (error) {
        pool.delete(key);
        throw error;
    }
}

/**
 * Give a connection of the pool back. It stays open for the idle time, then closes.
 * @param {{ key?: string, hands?: number, idle?: object|null, dispose?: Function }} entry
 * @returns {void}
 * @exports
 * @ai.hint pure
 */
export function releaseSsh(entry) {
    if (!entry?.key) return;
    entry.hands = Math.max(0, (entry.hands ?? 1) - 1);
    if (entry.hands > 0 || entry.idle) return;
    entry.idle = setTimeout(() => {
        if (pool.get(entry.key)?.promise) pool.delete(entry.key);
        void entry.dispose?.();
    }, IDLE_MS);
    entry.idle.unref?.();
}

/**
 * Close every connection of the pool (the end of a process, a test, a shutdown).
 * @returns {Promise<void>}
 * @exports
 * @ai.hint io
 */
export async function closeAllSsh() {
    const entries = [...pool.values()];
    pool.clear();
    for (const item of entries) {
        const entry = await item.promise.catch(() => null);
        if (!entry) continue;
        clearTimeout(entry.idle);
        await entry.dispose?.().catch(() => {});
    }
}

/**
 * How many connections the pool holds.
 * @returns {number}
 * @exports
 * @ai.hint pure
 */
export function sshPoolSize() {
    return pool.size;
}
