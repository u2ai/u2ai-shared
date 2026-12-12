/**
 * @file src/remote/config.js
 * @module remote/config
 * @purpose The configuration of the SSH of the user: `~/.ssh/config`, the known hosts and
 *          the resolution of a name into the parameters of a connection.
 *
 *   The house does not keep a second list of hosts. The user already has one — the
 *   configuration of the OpenSSH client (`~/.ssh/config`) — and the agent must read the
 *   same file the terminal reads, or the two would disagree about a host. So this module
 *   only **reads**: it parses the file, resolves a name against it and verifies the key of
 *   a host against `~/.ssh/known_hosts`. Nothing here writes to the disk.
 *
 *   The rules of OpenSSH that matter here:
 *
 *   - **the first value wins** — the first line that names an option is the one that
 *     holds, the lines after it are ignored (so a `Host *` block at the end of the file
 *     only fills what the blocks above left empty);
 *   - **a negated pattern refuses** — `Host * !secret` applies to every host but `secret`;
 *   - **`Match` is not `Host`** — the options of a `Match` block belong to no host here,
 *     and they are skipped instead of leaking into the block above.
 *
 * @depends node:fs/promises, node:os, node:path, node:crypto
 * @usedBy remote/connection, remote/access, remote/mount
 * @exports SSH_PORT, sshHome, expandHome, matchHostPattern, parseSshConfig, readSshConfig,
 *          listSshHosts, resolveSshHost, parseKnownHosts, keyTypeOf, verifyHostKey,
 *          createHostVerifier, agentCandidates, defaultIdentityFiles
 * @ai.tags ssh, config, known-hosts, remote
 * @ai.hint pure
 */

import path from 'node:path';
import os from 'node:os';
import { createHmac } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';

/** The port of SSH when the configuration names none. */
export const SSH_PORT = 22;

/** The names the client tries when the configuration names no identity file. */
const DEFAULT_IDENTITIES = ['id_ed25519', 'id_ecdsa', 'id_rsa'];

/**
 * The directory of the SSH of the user.
 *
 * The home is read from the environment the way the tools of the house read it: the
 * profile of Windows first, the home of POSIX after — a process of the house may run with
 * either, and the two name the same place.
 *
 * @param {object} [env]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function sshHome(env = process.env) {
    const home = env?.USERPROFILE
        || (env?.HOMEDRIVE && env?.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : '')
        || env?.HOME
        || os.homedir();
    return path.join(String(home), '.ssh');
}

/**
 * Expand the `~` and the `%d` of a path of the configuration.
 * @param {string} value
 * @param {{ home?: string, env?: object }} [options]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function expandHome(value, { home = null, env = process.env } = {}) {
    const text = String(value ?? '').trim();
    if (!text) return '';
    const directory = home ?? sshHome(env);
    const userHome = path.dirname(directory);
    if (text === '~') return userHome;
    if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(userHome, text.slice(2));
    return text.replace(/%d/g, userHome);
}

/**
 * Whether a pattern of a `Host` line names the host.
 *
 * The pattern is a glob: `*` is any run of characters, `?` is one character. A pattern
 * that starts with `!` is a refusal — it matches the same way, and the caller decides.
 *
 * @param {string} pattern
 * @param {string} name
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function matchHostPattern(pattern, name) {
    const text = String(pattern ?? '').trim();
    const target = String(name ?? '');
    if (!text) return false;
    const source = text
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
    return new RegExp(`^${source}$`).test(target);
}

/**
 * Whether the block applies to the host: a refusal wins over a permission.
 * @param {{ patterns: string[] }} block
 * @param {string} name
 * @returns {boolean}
 */
function blockApplies(block, name) {
    const patterns = block?.patterns ?? [];
    let allowed = false;
    for (const pattern of patterns) {
        if (pattern.startsWith('!')) {
            if (matchHostPattern(pattern.slice(1), name)) return false;
            continue;
        }
        if (matchHostPattern(pattern, name)) allowed = true;
    }
    return allowed;
}

/**
 * Parse the text of a configuration of the SSH client.
 *
 * A block starts at a `Host` line and holds the options under it. The keys are written in
 * lower case, and every value is kept in a list: an option may be given more than once
 * (`IdentityFile` of several keys), and the first one is the one OpenSSH uses.
 *
 * @param {string} text
 * @returns {{ patterns: string[], options: Record<string, string[]> }[]}
 * @exports
 * @ai.hint pure
 */
export function parseSshConfig(text) {
    const blocks = [];
    let current = null;
    for (const raw of String(text ?? '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const match = /^(\S+)\s*(.*)$/.exec(line);
        if (!match) continue;
        const keyword = match[1].toLowerCase();
        const value = match[2].trim();
        if (keyword === 'host') {
            current = { patterns: value.split(/\s+/).filter(Boolean), options: {} };
            blocks.push(current);
            continue;
        }
        // The options of a `Match` block belong to a condition this reader does not
        // evaluate: they are skipped, and they never leak into the block above.
        if (keyword === 'match') {
            current = null;
            continue;
        }
        if (!current || !value) continue;
        const list = current.options[keyword] ?? [];
        list.push(value);
        current.options[keyword] = list;
    }
    return blocks;
}

/**
 * The files an `Include` line names, in the order they are named.
 *
 * The pattern of an include is a glob of the shell, and it is relative to the directory of
 * the SSH. Only `*` and `?` are honoured — the bracket forms are rare in a configuration
 * of SSH and are not worth a second parser.
 *
 * @param {string} pattern
 * @param {string} directory
 * @returns {Promise<string[]>}
 */
async function includeTargets(pattern, directory) {
    const text = String(pattern ?? '').trim();
    if (!text) return [];
    const absolute = path.isAbsolute(text) ? text : path.join(directory, text);
    const dir = path.dirname(absolute);
    const name = path.basename(absolute);
    if (!/[*?]/.test(name)) {
        return await stat(absolute).then((info) => (info.isFile() ? [absolute] : [])).catch(() => []);
    }
    const entries = await readdir(dir).catch(() => []);
    return entries
        .filter((entry) => matchHostPattern(name, entry))
        .sort()
        .map((entry) => path.join(dir, entry));
}

/**
 * Read the configuration of the SSH client of the user.
 *
 * A file that is not there is not an error: a machine without `~/.ssh/config` has one
 * host — the one it is told about. The includes are followed once deep: a configuration
 * that includes itself must not spin.
 *
 * @param {{ path?: string, env?: object, home?: string, depth?: number }} [options]
 * @returns {Promise<{ patterns: string[], options: Record<string, string[]> }[]>}
 * @exports
 * @ai.hint io
 */
export async function readSshConfig({ path: file = null, env = process.env, home = null, depth = 0 } = {}) {
    const directory = home ?? sshHome(env);
    const target = file ?? path.join(directory, 'config');
    const text = await readFile(target, 'utf8').catch(() => '');
    if (!text) return [];
    const blocks = parseSshConfig(text);
    const out = [];
    for (const block of blocks) {
        const includes = block.options.include ?? [];
        if (!includes.length || depth > 0) {
            out.push(block);
            continue;
        }
        // A block that includes files is a block of its own (it may name a host) and the
        // files come after it: the first value wins, and the block of the file itself
        // comes before the files it includes.
        out.push({ patterns: block.patterns, options: { ...block.options, include: undefined } });
        for (const pattern of includes) {
            for (const included of await includeTargets(expandHome(pattern, { home: directory, env }), directory)) {
                out.push(...await readSshConfig({ path: included, env, home: directory, depth: depth + 1 }));
            }
        }
    }
    return out;
}

/**
 * The hosts the configuration names: the patterns without a wildcard.
 *
 * A pattern with a wildcard is not a host a user may ask for by name — it is a rule for
 * the hosts he did not name. They are kept out of the list, and the list is in the order
 * of the file.
 *
 * @param {{ config?: object[] }} [options]
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function listSshHosts({ config = [] } = {}) {
    const seen = new Set();
    for (const block of config) {
        for (const pattern of block?.patterns ?? []) {
            if (!pattern || pattern.startsWith('!') || /[*?]/.test(pattern)) continue;
            seen.add(pattern);
        }
    }
    return [...seen];
}

/**
 * The identity files a host tries when the configuration names none.
 * @param {{ home?: string, env?: object }} [options]
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function defaultIdentityFiles({ home = null, env = process.env } = {}) {
    const directory = home ?? sshHome(env);
    return DEFAULT_IDENTITIES.map((name) => path.join(directory, name));
}

/**
 * Resolve a name of a host into the parameters of a connection.
 *
 * The name may be an alias of `~/.ssh/config`, a plain host (`192.168.0.200`) or a
 * `user@host`. The parameters given by the caller are not resolved here — the connection
 * lets an explicit value win over the file.
 *
 * @param {string} name
 * @param {{ config?: object[], env?: object, home?: string }} [options]
 * @returns {{ name: string, user: string|null, host: string, port: number,
 *   identityFiles: string[], identityAgent: string|null, strictHostKeyChecking: string|null,
 *   proxyJump: string|null, knownHostsFiles: string[], fromConfig: boolean }}
 * @exports
 * @ai.hint pure
 */
export function resolveSshHost(name, { config = [], env = process.env, home = null } = {}) {
    const directory = home ?? sshHome(env);
    const text = String(name ?? '').trim();
    const [explicitUser, explicitHost] = text.includes('@') ? text.split('@') : [null, text];
    const found = {};
    for (const block of config) {
        if (!blockApplies(block, explicitHost)) continue;
        for (const [key, values] of Object.entries(block.options ?? {})) {
            if (found[key] !== undefined || !values?.length) continue;
            found[key] = values;
        }
    }
    const expand = (value) => expandHome(value, { home: directory, env });
    const identityFiles = (found.identityfile ?? []).map(expand).filter(Boolean);
    return {
        name: explicitHost,
        user: explicitUser || found.user?.[0] || env?.USER || env?.USERNAME || null,
        host: found.hostname?.[0] || explicitHost,
        port: Number.parseInt(found.port?.[0] ?? '', 10) || SSH_PORT,
        identityFiles: identityFiles.length ? identityFiles : defaultIdentityFiles({ home: directory, env }),
        identityAgent: found.identityagent?.[0] ? expand(found.identityagent[0]) : null,
        strictHostKeyChecking: found.stricthostkeychecking?.[0]?.toLowerCase() ?? null,
        proxyJump: found.proxyjump?.[0] ?? null,
        knownHostsFiles: (found.userknownhostsfile ?? [])
            .join(' ')
            .split(/\s+/)
            .map(expand)
            .filter(Boolean),
        fromConfig: Object.keys(found).length > 0,
    };
}

/**
 * Parse the text of a `known_hosts` file.
 *
 * A line is `hosts keytype key [comment]`; a line may carry a marker (`@cert-authority`,
 * `@revoked`). A revoked key is dropped here: a revoked key must never let a host in.
 *
 * @param {string} text
 * @returns {{ marker: string|null, patterns: string[], type: string, key: string }[]}
 * @exports
 * @ai.hint pure
 */
export function parseKnownHosts(text) {
    const entries = [];
    for (const raw of String(text ?? '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(/\s+/);
        let index = 0;
        let marker = null;
        if (parts[0]?.startsWith('@')) {
            marker = parts[0].slice(1);
            index = 1;
        }
        const [hosts, type, key] = [parts[index], parts[index + 1], parts[index + 2]];
        if (!hosts || !type || !key) continue;
        if (marker === 'revoked') continue;
        entries.push({ marker, patterns: hosts.split(',').filter(Boolean), type, key });
    }
    return entries;
}

/**
 * The type of a key of a host, read from the blob itself.
 *
 * The blob is the wire format of SSH: a length, then the name of the algorithm. The
 * server may sign with a newer name of the same key (`rsa-sha2-512` for an `ssh-rsa`
 * key), and `known_hosts` names the old one — so the type is read from the blob and not
 * from the negotiation.
 *
 * @param {Uint8Array|Buffer} key
 * @returns {string|null}
 * @exports
 * @ai.hint pure
 */
export function keyTypeOf(key) {
    const bytes = key instanceof Uint8Array ? key : new Uint8Array(key ?? []);
    if (bytes.byteLength < 4) return null;
    const length = ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
    if (length <= 0 || bytes.byteLength < 4 + length) return null;
    return new TextDecoder('ascii').decode(bytes.subarray(4, 4 + length));
}

/**
 * Whether the pattern of a line of `known_hosts` names the host.
 *
 * A hashed line (`|1|salt|hash`) is an HMAC-SHA1 of the name under the salt of the line —
 * the name is not stored, so it is computed and compared. A name with a port is written
 * `[host]:port`, and a host on the port 22 is written without it.
 *
 * @param {string} pattern
 * @param {string} host
 * @param {number} port
 * @returns {boolean}
 */
function knownPatternMatches(pattern, host, port) {
    const text = String(pattern ?? '');
    const names = port === SSH_PORT ? [host, `[${host}]:${port}`] : [`[${host}]:${port}`, host];
    if (text.startsWith('|1|')) {
        const [, salt, hash] = text.split('|');
        if (!salt || !hash) return false;
        const saltBytes = Buffer.from(salt, 'base64');
        return names.some((name) => createHmac('sha1', saltBytes).update(name).digest('base64') === hash);
    }
    if (text.startsWith('|')) return false;
    return names.some((name) => matchHostPattern(text, name));
}

/**
 * The verdict of the key of a host against the known hosts.
 *
 * `changed` is never accepted by the caller: a key that replaced a known one is a key
 * nobody vouched for, and the user has to remove the old line himself.
 *
 * @param {{ host: string, port?: number, key: Uint8Array|Buffer, entries?: object[] }} options
 * @returns {'known'|'unknown'|'changed'}
 * @exports
 * @ai.hint pure
 */
export function verifyHostKey({ host, port = SSH_PORT, key, entries = [] }) {
    const type = keyTypeOf(key);
    const encoded = Buffer.from(key instanceof Uint8Array ? key : new Uint8Array(key ?? [])).toString('base64');
    const matched = entries.filter((entry) => (entry?.patterns ?? []).some((pattern) => knownPatternMatches(pattern, host, port)));
    if (!matched.length) return 'unknown';
    return matched.some((entry) => entry.key === encoded && (!type || entry.type === type || entry.type.startsWith('ssh-rsa')))
        ? 'known'
        : 'changed';
}

/**
 * The verifier of the key of a host for `ssh2`.
 *
 * The strictness is the one of the configuration: `StrictHostKeyChecking no` (or `off`)
 * lets an unknown host in, `accept-new` lets a **new** host in, and anything else asks
 * for a key that is already known. `acceptUnknown` is the explicit way of saying yes for
 * one connection.
 *
 * @param {{ host: string, port?: number, entries?: object[], strict?: string|null,
 *           acceptUnknown?: boolean }} options
 * @returns {(key: Buffer) => boolean}
 * @exports
 * @ai.hint pure
 */
export function createHostVerifier({ host, port = SSH_PORT, entries = [], strict = null, acceptUnknown = false }) {
    const mode = String(strict ?? '').toLowerCase();
    const letsUnknownIn = acceptUnknown || mode === 'no' || mode === 'off' || mode === 'accept-new';
    return (key) => {
        const verdict = verifyHostKey({ host, port, key, entries });
        if (verdict === 'known') return true;
        if (verdict === 'changed') return false;
        return letsUnknownIn;
    };
}

/**
 * The agents the connection may try, in the order it tries them.
 *
 * On Windows the agent of OpenSSH is a named pipe (`\\.\pipe\openssh-ssh-agent`) and
 * Pageant is a window: `ssh2` speaks to both, and the pipe comes first because it is the
 * agent of the `ssh` of the machine. On POSIX the socket is named by `SSH_AUTH_SOCK`.
 *
 * @param {{ env?: object, identityAgent?: string|null, exists?: (target: string) => boolean }} [options]
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function agentCandidates({ env = process.env, identityAgent = null, exists = null } = {}) {
    const list = [];
    if (identityAgent) list.push(identityAgent);
    if (process.platform === 'win32') {
        list.push('\\\\.\\pipe\\openssh-ssh-agent', 'pageant');
    } else if (env?.SSH_AUTH_SOCK) {
        list.push(env.SSH_AUTH_SOCK);
    }
    const seen = new Set();
    const out = [];
    for (const candidate of list) {
        if (!candidate || seen.has(candidate)) continue;
        seen.add(candidate);
        // Pageant is not a file, and a named pipe of Windows is not visible to `stat`:
        // nothing may check those two. A socket of POSIX is a file, and a socket that is
        // not there would only cost a failed attempt.
        const isPipe = /^[/\\][/\\]\.[/\\]pipe[/\\]/i.test(candidate);
        if (candidate === 'pageant' || isPipe || typeof exists !== 'function' || exists(candidate)) out.push(candidate);
    }
    return out;
}
