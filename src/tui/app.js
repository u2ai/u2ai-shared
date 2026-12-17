/**
 * @file src/tui/app.js
 * @module tui/app
 * @purpose Connect the terminal-kit terminal, the worker and the state of the shell.
 *
 *   The app owns the keyboard: ordinary text steers the next role turn, a pending
 *   question receives the answer, and the slash commands keep the vocabulary of the
 *   classic CLI. The worker runs in its own process, so a crash of the shell never
 *   takes the run with it.
 *
 * @depends tui/state, tui/render, tui/worker-client
 * @usedBy tui/cli
 * @exports createTuiApp
 * @ai.tags tui, terminal, application
 * @ai.hint io
 */

import { createTuiState, reduceTuiState } from './state.js';
import { prepareTuiFrame, renderTui } from './render.js';
import { createWorkerClient } from './worker-client.js';

/**
 * Start the graphical application.
 *
 * @param {{ term: object, args?: string[], command?: string, task?: string,
 *   cwd?: string, env?: object, ascii?: boolean, stages?: Array<{ name: string, title: string }>,
 *   worker?: string, name?: string, hints?: string, pane?: string, help?: string,
 *   steerNotice?: string }} options
 *   `stages` — the stages of the run this shell watches. The stages belong to the package,
 *   so the package says which ones they are.
 *   `worker` — the entry of the worker of the package.
 *   `name` — the name of the package in the header of the dashboard.
 *   `hints` — the row above the operator line: what the package answers at that line.
 *   `pane` — what the left pane shows: `stages` (the default) or `dialog`.
 *   `help` — the words of `/help`. Empty means the words of the shell.
 *   `steerNotice` — what the shell says when the operator sends a line while the worker
 *   is busy. Empty means the words of the shell.
 * @returns {{ run: () => Promise<object>, stop: () => void }}
 * @exports
 * @ai.hint io
 */
export function createTuiApp({
    term,
    args = [],
    command = 'run',
    task = '',
    cwd = process.cwd(),
    env = process.env,
    ascii = false,
    stages = [],
    worker = undefined,
    name = '',
    hints = '',
    pane = '',
    help = '',
    steerNotice = '',
} = {}) {
    let state = createTuiState({ command, task, stages, name, hints, pane });
    let input = '';
    let logOffset = 0;
    // The scroll of the thought: how many rows the window of the stream is moved back
    // from its end. The thought follows its end until the operator scrolls back.
    let thoughtOffset = 0;
    let client = null;
    let renderTimer = null;
    let stopped = false;
    let resultCode = null;
    // The rows of the last frame: the next frame is drawn by the difference, and a
    // row that did not change is not written at all.
    let frame = null;
    // The frame that is prepared for the next draw: the rows are built before the
    // terminal is touched, so the drawing itself only writes what changed.
    let prepared = null;

    /**
     * Prepare the frame of the dashboard.
     *
     * The rows are built while the run goes on, and the frame is kept until the state
     * moves: a draw that finds the state where it was leaves the frame alone.
     * @returns {void}
     */
    function prepare() {
        const width = Number(term?.width) > 0 ? Number(term.width) : 100;
        const height = Number(term?.height) > 0 ? Number(term.height) : 30;
        prepared = {
            state,
            input,
            logOffset,
            thoughtOffset,
            frame: prepareTuiFrame(state, { width, height, input, ascii, logOffset, thoughtOffset }),
        };
    }

    /**
     * Apply one action to the state.
     * @param {object} action
     * @returns {void}
     */
    const dispatch = (action) => {
        state = reduceTuiState(state, action);
        // The frame is prepared right away: the draw that follows only writes.
        prepare();
        requestRender();
    };

    /**
     * Draw the next frame.
     * @returns {void}
     */
    const draw = () => {
        // The frame is prepared before it is drawn, and it is reused when the state did
        // not move since the preparation.
        if (!prepared || prepared.state !== state || prepared.input !== input
            || prepared.logOffset !== logOffset || prepared.thoughtOffset !== thoughtOffset) {
            prepare();
        }
        frame = renderTui(term, state, { input, ascii, logOffset, thoughtOffset, previous: frame, layout: prepared.frame });
    };

    /**
     * Draw soon, but not once for every tiny event.
     *
     * The stream of the model paints the frame many times a second. The frame is drawn
     * at most every few hundred milliseconds: the eye reads a thought that changes a few
     * times a second, and a frame that changes ten times a second is only noise.
     * @returns {void}
     */
    function requestRender() {
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
            renderTimer = null;
            draw();
        }, 200);
        renderTimer.unref?.();
    }

    /**
     * Draw the frame at once: the operator typed something and waits for the letter.
     * @returns {void}
     */
    function drawNow() {
        if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
        prepare();
        draw();
    }

    /**
     * Handle one key of the terminal.
     * @param {string} name
     * @param {string[]} matches
     * @param {object} data
     * @returns {void}
     */
    const onKey = (name, matches = [], data = {}) => {
        if (name === 'ENTER' || name === 'KP_ENTER') {
            submit();
            return;
        }
        if (name === 'BACKSPACE') {
            const chars = Array.from(input);
            chars.pop();
            input = chars.join('');
            drawNow();
            return;
        }
        if (name === 'ESCAPE') {
            input = '';
            drawNow();
            return;
        }
        if (name === 'CTRL_C') {
            client?.command('abort');
            state = { ...state, notice: 'Stopping after the current safe operation…' };
            drawNow();
            return;
        }
        if (name === 'PAGE_UP') {
            logOffset += 10;
            drawNow();
            return;
        }
        if (name === 'PAGE_DOWN') {
            logOffset = Math.max(0, logOffset - 10);
            drawNow();
            return;
        }
        if (name === 'UP') {
            // The shifted arrows scroll the thought of the model, the plain ones the log.
            if (matches.includes('SHIFT_UP')) {
                const max = prepared?.frame?.thoughtMaxOffset ?? 0;
                thoughtOffset = Math.min(thoughtOffset + 1, Math.max(max, thoughtOffset));
                drawNow();
                return;
            }
            logOffset += 1;
            drawNow();
            return;
        }
        if (name === 'DOWN') {
            if (matches.includes('SHIFT_DOWN')) {
                thoughtOffset = Math.max(0, thoughtOffset - 1);
                drawNow();
                return;
            }
            logOffset = Math.max(0, logOffset - 1);
            drawNow();
            return;
        }
        if (data?.isCharacter && Number.isInteger(data.codepoint)) {
            const char = String.fromCodePoint(data.codepoint);
            if (input.length < 4000) input += char;
            drawNow();
            return;
        }
        if (typeof name === 'string' && Array.from(name).length === 1 && !matches.includes('CTRL')) {
            if (input.length < 4000) input += name;
            drawNow();
        }
    };

    /**
     * Submit the operator line.
     * @returns {void}
     */
    function submit() {
        const text = input.trim();
        input = '';
        if (!text) {
            requestRender();
            return;
        }
        const question = state.question;
        if (question) {
            client?.answer(question.id, text);
            dispatch({ type: 'answer' });
            return;
        }
        if (text === '/help') {
            state = {
                ...state,
                notice: help
                    || 'Text steers the next role turn · /skip [name] skips a stage or step · Shift+↑/↓ scrolls the thought · /quit stops safely',
            };
            requestRender();
            return;
        }
        const skip = text.match(/^\/skip(?:-stage)?(?:\s+(.+))?$/i);
        if (skip) {
            client?.command('skip', skip[1]?.trim() || null);
            state = { ...state, notice: skip[1] ? `Skip requested: ${skip[1].trim()}` : 'Skip requested for the current stage' };
            requestRender();
            return;
        }
        if (text === '/quit') {
            // The quit of the shell and the interrupt of the operator are the same
            // command for the worker — and the worker is told which of them it was: a
            // session that outlives one run stops the run on the interrupt and leaves
            // on the quit.
            client?.command('abort', null, { reason: 'quit' });
            state = { ...state, notice: 'Stopping after the current safe operation…' };
            requestRender();
            return;
        }
        client?.steer(text);
        state = { ...state, notice: steerNotice || 'Steering sent to the next role turn' };
        requestRender();
    }

    const onResize = () => drawNow();

    /**
     * Leave the terminal in a clean state.
     * @returns {void}
     */
    function stop() {
        if (stopped) return;
        stopped = true;
        if (renderTimer) clearTimeout(renderTimer);
        renderTimer = null;
        term.off?.('key', onKey);
        term.off?.('resize', onResize);
        try {
            term.grabInput(false);
        } catch {
            // The terminal may already be in its normal mode.
        }
        try {
            term.hideCursor(false);
        } catch {
            // The terminal may not expose a visible cursor.
        }
        try {
            term.fullscreen(false);
        } catch {
            // The terminal may not support the alternate screen.
        }
    }

    return {
        /**
         * Run the worker until it ends.
         * @returns {Promise<{ code: number, outputs: object[] }>}
         */
        async run() {
            term.fullscreen(true);
            term.grabInput({ focus: true });
            term.on('key', onKey);
            term.on('resize', onResize);
            // The screen is cleared once, at the start: every frame after this one is
            // drawn by the difference, and a clear on every frame makes the terminal blink.
            term.clear();

            client = createWorkerClient({
                args,
                cwd,
                env,
                worker,
                onFrame(frame) {
                    const event = frame?.type === 'event' ? frame.event : null;
                    // A new turn of the thought follows its end again: the scroll of the
                    // last thought had its use, the new one starts from the bottom.
                    if ((event?.type === 'reasoning.delta' || event?.type === 'text.delta')
                        && state.stream?.fresh) {
                        thoughtOffset = 0;
                    }
                    dispatch({ type: 'frame', frame });
                    if (event?.type === 'summary') {
                        const status = String(event.payload?.status ?? event.report?.status ?? '');
                        if (status === 'completed' || status === 'paused') {
                            setTimeout(() => client?.command('quit'), 20);
                        }
                    }
                    if (frame?.type === 'result') resultCode = Number(frame.code ?? 1);
                },
                onLog(log) {
                    dispatch({ type: log?.stream === 'stdout' ? 'output' : 'log', ...log });
                },
                onError(error) {
                    state = { ...state, notice: error?.message ?? String(error) };
                    requestRender();
                },
            });

            // The shell that stops must not leave the worker behind: the signal of the
            // shell reaches the worker as the abort of the run.
            const onSignal = () => client?.command('abort');
            process.on('SIGINT', onSignal);
            process.on('SIGTERM', onSignal);

            draw();
            const exit = await client.finished;
            await new Promise((resolve) => setTimeout(resolve, 180));
            draw();
            stop();
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
            return { code: resultCode ?? exit.code, outputs: state.outputs, errors: state.logs.filter((item) => item.stream === 'stderr'), notice: state.notice };
        },

        stop,
    };
}
