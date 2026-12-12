/**
 * @file src/remote/tunnel.js
 * @module remote/tunnel
 * @purpose A port of a remote machine, opened on this one through the SSH connection.
 *
 *   A service that listens on the loopback of another machine — the debugging port of a
 *   browser (`9222`), an inspector of Node.js (`9229`), a dev server — cannot be reached
 *   from here. The tunnel is the answer: a port of this machine is opened, and everything
 *   that connects to it travels through the SSH connection to the port of the other one.
 *
 *   ```js
 *   const tunnel = await openSshTunnel({ host: '192.168.0.200' }, { remotePort: 9222 });
 *   // tunnel.url → http://127.0.0.1:53124  (the devtools of the remote browser)
 *   await tunnel.close();
 *   ```
 *
 *   The local port is `0` by default: the system gives a free one, and the caller reads
 *   it from the answer. The tunnel closes with the connection behind it.
 *
 * @depends node:net, remote/connection
 * @usedBy external
 * @exports openSshTunnel
 * @ai.tags ssh, tunnel, ports, devtools, remote
 * @ai.hint io
 */

import net from 'node:net';
import { acquireSsh, releaseSsh, openSsh } from './connection.js';

/**
 * Open a tunnel to a port of a remote machine.
 *
 * @param {string|object} target the name of the host, or the parameters of the connection
 * @param {{ remoteHost?: string, remotePort: number, localPort?: number, localHost?: string,
 *           pool?: boolean, acceptUnknownHost?: boolean, config?: object[]|null,
 *           home?: string|null }} options
 *   `remoteHost` is the address **on the remote side** (`127.0.0.1` by default: a service
 *   that listens on the loopback of that machine); `pool` — take the connection from the
 *   pool of the process instead of opening one for this tunnel.
 * @returns {Promise<{ host: string, port: number, url: string, remoteHost: string,
 *   remotePort: number, close: () => Promise<void> }>}
 * @exports
 * @ai.hint io
 */
export async function openSshTunnel(target, {
    remoteHost = '127.0.0.1',
    remotePort,
    localPort = 0,
    localHost = '127.0.0.1',
    pool = false,
    acceptUnknownHost = false,
    config = null,
    home = null,
} = {}) {
    const wanted = Number(remotePort);
    if (!Number.isInteger(wanted) || wanted <= 0 || wanted > 65535) {
        throw new Error(`The tunnel needs the port of the remote side (1…65535): ${remotePort}`);
    }
    const entry = pool
        ? await acquireSsh(target, { acceptUnknownHost, config, home })
        : await openSsh(target, { acceptUnknownHost, config, home });

    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        entry.ssh.forwardOut(localHost, socket.remotePort ?? 0, remoteHost, wanted)
            .then((channel) => {
                channel.on('error', () => socket.destroy());
                socket.on('error', () => channel.destroy());
                socket.pipe(channel).pipe(socket);
            })
            .catch(() => socket.destroy());
    });
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(localPort, localHost, resolve);
        });
    } catch (error) {
        if (pool) releaseSsh(entry); else await entry.dispose();
        throw error;
    }
    const port = server.address()?.port ?? localPort;
    let closed = false;
    return {
        host: localHost,
        port,
        url: `http://${localHost}:${port}`,
        remoteHost,
        remotePort: wanted,
        /**
         * Close the tunnel and the connection behind it.
         * @returns {Promise<void>}
         */
        close: async () => {
            if (closed) return;
            closed = true;
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            await new Promise((resolve) => server.close(() => resolve()));
            if (pool) releaseSsh(entry); else await entry.dispose();
        },
    };
}
