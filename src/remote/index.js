/**
 * @file src/remote/index.js
 * @module remote/index
 * @purpose The remote layer of the house: a machine of the user reached over SSH, with its
 *          files, its commands, its ports and its disks.
 *
 *   One question is answered here — *how does this process reach another machine?* — and
 *   the answer is SSH, because it is the door the user already has: the same
 *   `~/.ssh/config`, the same keys, the same agent, the same `known_hosts`.
 *
 *   The layer has four faces, and every one of them is a thin thing over `node-ssh`
 *   (`ssh2` behind it):
 *
 *   - **the connection** (`connection.js`) — the parameters, the authentication, the key
 *     of the host, the pool of the open connections;
 *   - **the access** (`access.js`) — the files and the commands of a remote machine with
 *     the rules of the house, built on the backends of `fs/` (SFTP and an exec channel);
 *   - **the tunnel** (`tunnel.js`) — a port of the remote machine opened on this one;
 *   - **the mount** (`mount.js`) — a directory of the remote machine as a directory of
 *     this one, through `sshfs`/`rclone` when they are installed.
 *
 *   ```js
 *   import { createSshAccess } from '@u2ai/shared/remote';
 *
 *   const access = await createSshAccess({ host: '192.168.0.200' }, { root: '/home/u2re-dev/TestDir' });
 *   const answer = await access.exec.run('uname', ['-srm']);
 *   await access.close();
 *   ```
 *
 * @depends remote/config, remote/connection, remote/quote, remote/fs, remote/exec,
 *          remote/access, remote/tunnel, remote/mount
 * @usedBy external
 * @exports see the modules
 * @ai.tags ssh, remote, access, tunnel, mount
 * @ai.hint keep
 */

export * from './config.js';
export * from './connection.js';
export * from './quote.js';
export * from './fs.js';
export * from './exec.js';
export * from './access.js';
export * from './tunnel.js';
export * from './mount.js';
