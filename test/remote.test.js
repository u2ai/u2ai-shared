/**
 * @file test/remote.test.js
 * @module test/remote
 * @purpose Tests of the remote layer: the configuration of the SSH of the user, the key of
 *          a host, the quoting of a command, the backend of SFTP and the access with the
 *          paths of POSIX — all of it without a network. The live part (a real host) runs
 *          only when `U2AI_SSH_TEST_HOST` names one.
 *
 *   The rules of the paths, the limits and the atomic write are the ones of the house and
 *   are tested there; here they are checked once more with `path.posix`, because a remote
 *   root is a POSIX path even when the process runs on Windows.
 *
 * @depends node:test, node:assert, node:crypto, node:path, src/remote/*, src/fs/*
 * @ai.tags test, ssh, remote, access
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import {
    parseSshConfig,
    listSshHosts,
    resolveSshHost,
    matchHostPattern,
    parseKnownHosts,
    keyTypeOf,
    verifyHostKey,
    createHostVerifier,
    agentCandidates,
    quoteShell,
    shellLine,
    translateSftpError,
    createSshFileSystem,
    createSshAccess,
    withSsh,
} from '../src/remote/index.js';
import { createAccess } from '../src/fs/index.js';
import { createMemoryFileSystem, createMemoryExecutor } from '../src/fs/memory.js';

const CONFIG = `
# the house
Host 192.168.0.200 u2re-dev
    HostName 192.168.0.200
    User u2re-dev
    Port 2222
    StrictHostKeyChecking no
    IdentityFile ~/.ssh/id_ed25519

Host !closed *
    Port 2022

Host *
    User nobody
    Port 2200
    IdentityFile ~/.ssh/id_rsa

Match host secret
    User root
`;

/** A key of a host in the wire format: a length, the name of the algorithm, the bytes. */
function keyBlob(type = 'ssh-ed25519', tail = 'the-key') {
    const name = Buffer.from(type, 'ascii');
    const head = Buffer.alloc(4);
    head.writeUInt32BE(name.length, 0);
    return Buffer.concat([head, name, Buffer.from(tail, 'ascii')]);
}

test('the configuration of the SSH is parsed: the first value wins and Match is skipped', () => {
    const blocks = parseSshConfig(CONFIG);
    assert.equal(blocks.length, 3, 'three Host lines');
    assert.deepEqual(blocks[0].patterns, ['192.168.0.200', 'u2re-dev']);
    assert.equal(blocks[1].patterns[0], '!closed');
    assert.equal(blocks[2].patterns[0], '*');
    assert.equal(blocks[2].options.user[0], 'nobody');
    // The options of a Match block do not leak into the block above.
    assert.equal(blocks[0].options.user[0], 'u2re-dev');
    assert.equal(blocks[0].options.root, undefined);
});

test('a name is resolved against the configuration', () => {
    const config = parseSshConfig(CONFIG);
    const host = resolveSshHost('u2re-dev', { config, env: { USERPROFILE: '/home/me' } });
    assert.equal(host.host, '192.168.0.200');
    assert.equal(host.user, 'u2re-dev');
    assert.equal(host.port, 2222, 'the port of the block of the host wins over the one of *');
    assert.equal(host.strictHostKeyChecking, 'no');
    assert.deepEqual(host.identityFiles, [path.join('/home/me', '.ssh', 'id_ed25519')]);

    const other = resolveSshHost('example.org', { config, env: { USERPROFILE: '/home/me' } });
    assert.equal(other.user, 'nobody', 'the block of * fills what the host did not name');
    assert.equal(other.port, 2022, 'the first block that applies is the one with the negation');
    assert.equal(other.fromConfig, true);

    const closed = resolveSshHost('closed', { config, env: { USERPROFILE: '/home/me' } });
    assert.equal(closed.port, 2200, 'a negated pattern refuses the block');

    const plain = resolveSshHost('root@10.0.0.1', { config: [], env: { USER: 'me' } });
    assert.equal(plain.user, 'root');
    assert.equal(plain.host, '10.0.0.1');
    assert.equal(plain.port, 22);
    assert.equal(plain.identityFiles.length, 3, 'the three identities of the house');
});

test('the list of the hosts names the hosts without a wildcard', () => {
    const hosts = listSshHosts({ config: parseSshConfig(CONFIG) });
    assert.deepEqual(hosts, ['192.168.0.200', 'u2re-dev']);
    assert.equal(matchHostPattern('192.168.0.*', '192.168.0.200'), true);
    assert.equal(matchHostPattern('192.168.1.*', '192.168.0.200'), false);
});

test('the key of a host is verified against known_hosts', () => {
    const key = keyBlob();
    const encoded = key.toString('base64');
    const salt = Buffer.from('the-salt-of-the-line', 'ascii');
    const hashed = createHmac('sha1', salt).update('192.168.0.200').digest('base64');
    const text = [
        '# a comment',
        `192.168.0.200 ssh-ed25519 ${encoded}`,
        `|1|${salt.toString('base64')}|${hashed} ssh-ed25519 ${keyBlob('ssh-ed25519', 'another').toString('base64')}`,
        `@revoked 10.0.0.9 ssh-ed25519 ${encoded}`,
    ].join('\n');
    const entries = parseKnownHosts(text);
    assert.equal(entries.length, 2, 'a revoked key is dropped');
    assert.equal(keyTypeOf(key), 'ssh-ed25519');
    assert.equal(verifyHostKey({ host: '192.168.0.200', port: 22, key, entries }), 'known');
    assert.equal(verifyHostKey({ host: '10.0.0.1', port: 22, key, entries }), 'unknown');
    // The hashed line names the same host with another key: the key is known to be
    // another one, and that is a changed key.
    assert.equal(verifyHostKey({ host: '192.168.0.200', port: 22, key: keyBlob('ssh-ed25519', 'changed'), entries }), 'changed');
});

test('the verifier lets an unknown host in only when it is asked to', () => {
    const key = keyBlob();
    const entries = parseKnownHosts(`192.168.0.200 ssh-ed25519 ${key.toString('base64')}`);
    assert.equal(createHostVerifier({ host: '192.168.0.200', entries })(key), true);
    assert.equal(createHostVerifier({ host: '10.0.0.1', entries })(key), false, 'strict by default');
    assert.equal(createHostVerifier({ host: '10.0.0.1', entries, strict: 'no' })(key), true);
    assert.equal(createHostVerifier({ host: '10.0.0.1', entries, strict: 'accept-new' })(key), true);
    assert.equal(createHostVerifier({ host: '10.0.0.1', entries, acceptUnknown: true })(key), true);
    // A key that replaced a known one is refused whatever the strictness is.
    const changed = keyBlob('ssh-ed25519', 'changed');
    assert.equal(createHostVerifier({ host: '192.168.0.200', entries, strict: 'no' })(changed), false);
});

test('the agents of the machine are named in the order they are tried', () => {
    const list = agentCandidates({ env: { SSH_AUTH_SOCK: '/run/agent.sock' }, exists: () => true });
    assert.ok(list.length >= 1);
    if (process.platform === 'win32') {
        assert.equal(list[0], '\\\\.\\pipe\\openssh-ssh-agent', 'the pipe of OpenSSH comes first');
    } else {
        assert.deepEqual(list, ['/run/agent.sock']);
    }
});

test('a word of a command line is quoted for the shell of POSIX', () => {
    assert.equal(quoteShell('uname'), 'uname');
    assert.equal(quoteShell('a b'), "'a b'");
    assert.equal(quoteShell("it's"), "'it'\\''s'");
    assert.equal(quoteShell(''), "''");
    assert.equal(quoteShell('$(rm -rf /)'), "'$(rm -rf /)'");
    assert.equal(shellLine('echo', ['a b', "it's"]), "echo 'a b' 'it'\\''s'");
});

test('an error of SFTP becomes the error the rules of the house read', () => {
    const missing = translateSftpError(Object.assign(new Error('No such file'), { code: 2 }), '/a/b');
    assert.equal(missing.code, 'ENOENT');
    assert.equal(missing.sftpCode, 2);
    assert.equal(translateSftpError(Object.assign(new Error('Permission denied'), { code: 3 })).code, 'EACCES');
    const network = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    assert.equal(translateSftpError(network), network, 'an error of the connection is passed as it is');
});

/** A channel of SFTP in the memory: the calls of `ssh2`, with callbacks. */
function fakeSftp() {
    const nodes = new Map([
        ['/', { dir: true }],
        ['/home', { dir: true }],
        ['/home/u2re-dev', { dir: true }],
        ['/home/u2re-dev/TestDir', { dir: true }],
        ['/home/u2re-dev/TestDir/readme.md', { bytes: Buffer.from('# readme\n') }],
    ]);
    const missing = (target) => Object.assign(new Error('No such file'), { code: 2 });
    const attrs = (node) => ({
        mode: node.dir ? 0o040755 : (node.link ? 0o120777 : 0o100644),
        size: node.bytes ? node.bytes.length : 0,
        mtime: 1_700_000_000,
    });
    const answer = (callback, error, result) => queueMicrotask(() => callback(error, result));
    return {
        nodes,
        readFile: (target, callback) => (nodes.has(target) ? answer(callback, null, nodes.get(target).bytes) : answer(callback, missing(target))),
        writeFile: (target, bytes, callback) => { nodes.set(target, { bytes: Buffer.from(bytes) }); answer(callback, null); },
        readdir: (target, callback) => {
            if (!nodes.get(target)?.dir) { answer(callback, missing(target)); return; }
            const prefix = target === '/' ? '/' : `${target}/`;
            const items = [...nodes.entries()]
                .filter(([key]) => key !== target && key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
                .map(([key, node]) => ({ filename: key.slice(prefix.length), attrs: attrs(node) }));
            answer(callback, null, items);
        },
        stat: (target, callback) => (nodes.has(target) ? answer(callback, null, attrs(nodes.get(target))) : answer(callback, missing(target))),
        lstat: (target, callback) => (nodes.has(target) ? answer(callback, null, attrs(nodes.get(target))) : answer(callback, missing(target))),
        realpath: (target, callback) => (nodes.has(target) ? answer(callback, null, target) : answer(callback, missing(target))),
        unlink: (target, callback) => (nodes.delete(target) ? answer(callback, null) : answer(callback, missing(target))),
        mkdir: (target, callback) => {
            if (nodes.has(target)) { answer(callback, Object.assign(new Error('Failure'), { code: 4 })); return; }
            nodes.set(target, { dir: true });
            answer(callback, null);
        },
        rename: (from, to, callback) => {
            if (nodes.has(to)) { answer(callback, Object.assign(new Error('File exists'), { code: 11 })); return; }
            nodes.set(to, nodes.get(from));
            nodes.delete(from);
            answer(callback, null);
        },
        // The server speaks the extension: the rename replaces the target.
        ext_openssh_rename: (from, to, callback) => {
            nodes.set(to, nodes.get(from));
            nodes.delete(from);
            answer(callback, null);
        },
    };
}

test('the backend of SFTP answers in the shape of the access', async () => {
    const sftp = fakeSftp();
    const backend = createSshFileSystem(sftp);
    const root = '/home/u2re-dev/TestDir';

    const state = await backend.stat(`${root}/readme.md`);
    assert.deepEqual(state, { size: 9, isDirectory: false, isFile: true, isSymbolicLink: false, mtimeMs: 1_700_000_000_000 });
    assert.equal(await backend.stat(`${root}/nope.md`), null, 'a path that is not there is null');
    assert.equal((await backend.readdir(root)).map((item) => item.name).join(','), 'readme.md');

    await backend.mkdir(`${root}/a/b/c`, { recursive: true });
    assert.equal((await backend.stat(`${root}/a/b/c`)).isDirectory, true);
    await assert.rejects(() => backend.mkdir(`${root}/readme.md/x`, { recursive: true }));

    // The rename replaces the target when the server speaks the extension.
    await backend.writeFile(`${root}/a/b/c/new.md`, new Uint8Array([65, 66]));
    await backend.rename(`${root}/a/b/c/new.md`, `${root}/readme.md`);
    assert.equal(Buffer.from(await backend.readFile(`${root}/readme.md`)).toString(), 'AB');
    assert.equal(await backend.stat(`${root}/a/b/c/new.md`), null);

    await backend.writeFile(`${root}/a/b/c/one.md`, new Uint8Array([49]));
    await backend.copy(`${root}/a/b`, `${root}/copy`, { recursive: true });
    assert.equal(Buffer.from(await backend.readFile(`${root}/copy/c/one.md`)).toString(), '1');
    await assert.rejects(() => backend.copy(`${root}/a/b`, `${root}/copy`, { recursive: true }), /EEXIST/);
});

test('the access of a remote root uses the paths of POSIX on any machine', async () => {
    const sftp = fakeSftp();
    const access = createAccess({
        root: '/home/u2re-dev/TestDir',
        fs: createSshFileSystem(sftp),
        exec: createMemoryExecutor(),
        pathApi: path.posix,
    });
    assert.equal(access.root, '/home/u2re-dev/TestDir');

    const read = await access.fs.readText('readme.md');
    assert.equal(read.path, 'readme.md');
    assert.equal(read.text, '# readme\n');

    const wrote = await access.fs.writeText('notes/todo.md', '# todo');
    assert.equal(wrote.path, 'notes/todo.md', 'the path of the answer is POSIX');
    assert.equal(wrote.created, true);
    assert.equal((await access.fs.listFiles('.', { depth: 3 })).entries.some((entry) => entry.path === 'notes/todo.md'), true);

    await assert.rejects(() => access.fs.readText('../.ssh/id_rsa'), /denied|outside/i);
    await assert.rejects(() => access.fs.readText('/etc/passwd'), /outside/i);
    await assert.rejects(() => access.fs.writeText('.env', 'x'), /secret/i);
    assert.equal((await access.exec.run('uname', ['-srm'])).ok, true);
});

test('a live host answers when U2AI_SSH_TEST_HOST names one', async (t) => {
    const host = process.env.U2AI_SSH_TEST_HOST;
    if (!host) {
        t.skip('U2AI_SSH_TEST_HOST is not set');
        return;
    }
    const root = process.env.U2AI_SSH_TEST_ROOT || null;
    const answer = await withSsh({ host }, async (access) => {
        const uname = await access.exec.run('uname', ['-srm']);
        const wrote = await access.fs.writeText('.u2ai-remote-test', `host ${host}\n`);
        const read = await access.fs.readText('.u2ai-remote-test');
        await access.fs.remove('.u2ai-remote-test');
        return { uname, wrote, read, root: access.root };
    }, { root });
    assert.equal(answer.uname.ok, true, answer.uname.stderr);
    assert.match(answer.uname.stdout, /Linux/);
    assert.equal(answer.read.text, `host ${host}\n`);
    assert.ok(answer.root.startsWith('/'), 'the root of a remote machine is a POSIX path');
    assert.equal(typeof createSshAccess, 'function');
});
