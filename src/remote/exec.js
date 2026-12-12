/**
 * @file src/remote/exec.js
 * @module remote/exec
 * @purpose The backend of the commands of a remote machine: the same shape the access of
 *          the house expects, served by the exec channel of the connection.
 *
 *   The access runs a program and its arguments **without a shell** (`fs/native.js`), and
 *   the remote side has no such luxury: an exec channel of SSH runs a command line in the
 *   shell of the login. So the arguments are quoted here the way POSIX quotes them, and
 *   nothing the model writes may become a part of the command line by accident.
 *
 *   The environment is the one of the **login of the remote machine** — the `PATH` of
 *   Windows means nothing on Linux, and sending the environment of this process would
 *   only leak it. The caller may add variables of the remote side (`env`).
 *
 * @depends remote/connection
 * @usedBy remote/access
 * @exports quoteShell, shellLine, createSshExecutor
 * @ai.tags ssh, exec, shell, access, remote
 * @ai.hint io
 */

import { quoteShell } from './quote.js';

/** The output of one stream that is kept; the facade cuts it again to its own limit. */
const OUTPUT_BYTES = 8 * 1024 * 1024;

/** The code of an exit by timeout, the one the shells of POSIX use. */
const TIMEOUT_CODE = 124;

/**
 * One command line of a program and its arguments, quoted for the shell of POSIX.
 * @param {string} command
 * @param {string[]} [args]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function shellLine(command, args = []) {
    const program = String(command ?? '').trim();
    if (!program) throw new Error('The command is missing.');
    const list = Array.isArray(args) ? args.map((item) => quoteShell(item)) : [];
    return [quoteShell(program), ...list].join(' ');
}

/**
 * The backend of the commands of one connection.
 *
 * @param {{ ssh: object, env?: object }} options `ssh` is the facade of `node-ssh`, `env`
 *   the variables of the remote side that go in front of every command
 * @returns {{ run: Function }}
 * @exports
 * @ai.hint io
 */
export function createSshExecutor({ ssh, env = {} } = {}) {
    if (!ssh || typeof ssh.execCommand !== 'function') {
        throw new Error('The remote commands need a connection.');
    }
    const pairs = Object.entries(env ?? {})
        .filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && value !== undefined && value !== null)
        .map(([key, value]) => `${key}=${quoteShell(String(value))}`);
    const prefix = pairs.length ? `env ${pairs.join(' ')} ` : '';

    /**
     * Keep the output of a stream up to the limit.
     * @param {string} current
     * @param {Buffer|string} chunk
     * @returns {string}
     */
    const append = (current, chunk) => {
        if (current.length >= OUTPUT_BYTES) return current;
        const text = `${current}${String(chunk)}`;
        return text.length > OUTPUT_BYTES ? `${text.slice(0, OUTPUT_BYTES)}\n…the output is cut` : text;
    };

    return {
        /**
         * Run one program on the remote machine.
         *
         * The environment of the call (`env`) is not sent: the login of the remote machine
         * has its own, and the one of this process is not its business.
         *
         * @param {string} command
         * @param {string[]} [args]
         * @param {{ cwd?: string, timeoutMs?: number, signal?: AbortSignal|null }} [options]
         * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut: boolean }>}
         */
        run: async (command, args = [], { cwd = '', timeoutMs = 0, signal = null } = {}) => {
            const line = `${prefix}${shellLine(command, args)}`;
            let stdout = '';
            let stderr = '';
            try {
                const answer = await ssh.execCommand(line, {
                    cwd: cwd || undefined,
                    timeout: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
                    signal: signal ?? undefined,
                    // The output is gathered here and not by the facade of the channel: a
                    // command that is stopped by the timeout still answers what it printed.
                    noBuffer: true,
                    noTrim: true,
                    onStdout: (chunk) => { stdout = append(stdout, chunk); },
                    onStderr: (chunk) => { stderr = append(stderr, chunk); },
                });
                return {
                    code: Number.isInteger(answer?.code) ? answer.code : 1,
                    stdout,
                    stderr,
                    timedOut: false,
                };
            } catch (error) {
                if (error?.code === 'ETIMEDOUT') {
                    return { code: TIMEOUT_CODE, stdout, stderr: append(stderr, error.message ?? ''), timedOut: true };
                }
                throw error;
            }
        },
    };
}
