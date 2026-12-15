/**
 * @file src/tui/worker-client.js
 * @module tui/worker-client
 * @purpose The client of the internal worker used by the graphical shell.
 *
 *   The worker is a real child process. Its stdout and stderr stay classic and are
 *   read line by line for the log pane. The IPC channel carries the structured
 *   events, the questions of the operator and the commands of the shell.
 *
 * @depends node:child_process, node:path, node:url, cli/protocol, shared/child-log
 * @usedBy tui/app, tui/cli
 * @exports WORKER_PATH, createWorkerClient
 * @ai.tags tui, worker, process
 * @ai.hint io
 */

import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKER_FRAME, createWorkerFrame, isWorkerFrame } from '../cli/protocol.js';
import { createLineReader } from '../utils/child-log.js';
import { killTreeByPid } from '../fs/native.js';

/**
 * The entry of the internal worker of the shared package.
 *
 * **The worker of the shell belongs to the package.** The shell of the house is the same
 * everywhere, but the worker it watches is the worker of the package: the webdev has its
 * own, and the measurer has its own. So the path is an argument, and the default is the
 * worker of the shared package.
 */
export const WORKER_PATH = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'bin',
    'ai-shared-worker.js',
);

/**
 * Start the internal worker and connect the shell to it.
 *
 * @param {{ args?: string[], cwd?: string, env?: object, worker?: string, onFrame?: Function,
 *   onLog?: Function, onError?: Function }} [options]
 *   `worker` — the entry of the worker of the package.
 * @returns {object}
 * @exports
 * @ai.hint io
 */
export function createWorkerClient({
    args = [],
    cwd = process.cwd(),
    env = process.env,
    worker = undefined,
    onFrame = () => {},
    onLog = () => {},
    onError = () => {},
} = {}) {
    const child = fork(worker ?? WORKER_PATH, args.map(String), {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        execArgv: [],
        windowsHide: true,
    });

    const stdout = createLineReader((line) => onLog({ stream: 'stdout', line }));
    const stderr = createLineReader((line) => onLog({ stream: 'stderr', line }));
    child.stdout?.on('data', (chunk) => stdout.push(chunk));
    child.stderr?.on('data', (chunk) => stderr.push(chunk));

    let exit = null;
    let resolveExit = null;
    const finished = new Promise((resolve) => { resolveExit = resolve; });

    child.on('message', (frame) => {
        if (!isWorkerFrame(frame)) {
            onError(new Error(`The worker sent an invalid protocol frame: ${JSON.stringify(frame)}`));
            return;
        }
        onFrame(frame);
    });
    child.on('error', (error) => {
        onError(error);
    });
    child.on('exit', (code, signal) => {
        stdout.flush();
        stderr.flush();
        exit = { code: Number(code ?? (signal ? 1 : 0)), signal: signal ?? null };
        resolveExit(exit);
    });

    return {
        child,
        pid: child.pid ?? null,
        finished,

        /**
         * Send one frame to the worker.
         * @param {string} type
         * @param {object} [payload]
         * @returns {boolean}
         */
        send(type, payload = {}) {
            if (!child.connected) return false;
            try {
                child.send(createWorkerFrame(type, payload));
                return true;
            } catch (error) {
                onError(error);
                return false;
            }
        },

        /**
         * Send operator text to the worker.
         * @param {string} text
         * @returns {boolean}
         */
        steer(text) {
            return this.send(WORKER_FRAME.input, { text: String(text ?? '') });
        },

        /**
         * Answer a question of the worker.
         * @param {string} id
         * @param {string} text
         * @returns {boolean}
         */
        answer(id, text) {
            return this.send(WORKER_FRAME.answer, { id: String(id ?? ''), text: String(text ?? '') });
        },

        /**
         * Send a control command to the worker.
         * @param {string} name
         * @param {string|null} [target]
         * @param {object} [extra] the other fields of the command
         * @returns {boolean}
         */
        command(name, target = null, extra = {}) {
            return this.send(WORKER_FRAME.command, { name: String(name ?? ''), target, ...extra });
        },

        /**
         * Stop the worker.
         * @returns {void}
         */
        close() {
            // The worker is a child of the process, and the child may have a tree of its
            // own: the whole tree goes, and the kill is synchronous.
            if (!child.connected) {
                killTreeByPid(child.pid);
                return;
            }
            try {
                child.disconnect();
            } catch {
                // The worker is already gone.
            }
            killTreeByPid(child.pid);
        },
    };
}
