/**
 * @file test/tui.test.js
 * @module test/tui
 * @purpose Tests of the shell that waits for the work of the operator: the name of the
 *          package in the header, the hints of the package, and the dialog in the left
 *          pane.
 *
 *   The shell of the house is one, and every package speaks its own name in it. A shell
 *   that has no stages — the agent of a terminal, which does nothing until the first
 *   task is typed — shows the dialog instead, and the worker reports it with the events
 *   `session.*`. A shell that does not know them must not change: the stages stay the
 *   stages.
 *
 * @depends node:test, node:assert, node:os, node:path, node:fs/promises, tui/state, tui/render, tui/app
 * @ai.tags test, tui, dialog
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createTuiState, reduceTuiState, DIALOG_LIMIT } from '@u2ai/shared/tui-state';
import { createTuiLayout, formatStatusRow } from '@u2ai/shared/tui-render';
import { createTuiApp } from '@u2ai/shared/tui-app';

/**
 * The text of the dashboard as one string.
 * @param {object} state
 * @param {object} [options]
 * @returns {string}
 */
function textOf(state, options = {}) {
    return createTuiLayout(state, { width: 120, height: 30, ...options }).lines.map((line) => line.text).join('\n');
}

test('the header names the package, and the hints are the words of the package', () => {
    const plain = textOf(createTuiState({ command: 'agent' }));
    assert.match(plain, /ai-webdev · agent/);
    assert.match(plain, /\/skip/);

    const own = textOf(createTuiState({
        command: 'agent',
        task: 'C:\\work\\site',
        name: 'ai-serve',
        hints: 'text: a task · /mode · /quit',
    }));
    assert.match(own, /^ai-serve · agent/m);
    assert.match(own, /C:\\work\\site/);
    assert.match(own, /text: a task · \/mode · \/quit/);
    assert.doesNotMatch(own, /ai-webdev|\/skip/);
});

test('the dialog grows with the prompts and the answers of the session', () => {
    let state = createTuiState({ command: 'agent', name: 'ai-serve', pane: 'dialog' });
    assert.equal(state.pane, 'dialog');

    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.prompt', text: 'name the entry points' } } });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.answer', text: 'src/index.js is the entry.', status: 'completed' } } });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.prompt', text: 'add a test' } } });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.answer', text: '', status: 'cancelled' } } });

    assert.deepEqual(state.dialog, [
        { role: 'user', text: 'name the entry points' },
        { role: 'assistant', text: 'src/index.js is the entry.', status: 'completed' },
        { role: 'user', text: 'add a test' },
        { role: 'assistant', text: '', status: 'cancelled' },
    ]);

    const text = textOf(state);
    assert.match(text, /^Dialog\s+│ Live log/m);
    assert.match(text, /› name the entry points/);
    assert.match(text, /✓ src\/index\.js is the entry\./);
    assert.match(text, /› add a test/);
    // A run that ended without an answer says so in its row.
    assert.match(text, /→ cancelled/);
    assert.doesNotMatch(text, /Stages/);
});

test('a new dialog forgets the prompts, the answers and the stream', () => {
    let state = createTuiState({ pane: 'dialog' });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.prompt', text: 'one' } } });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'text.delta', text: 'the answer' } } });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.reset' } } });
    assert.deepEqual(state.dialog, []);
    assert.equal(state.stream.text, '');
});

test('a question of the waiting session is over when a task begins', () => {
    let state = createTuiState({ pane: 'dialog' });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'question', id: 'q-1', kind: 'prompt', question: 'The agent waits for a task' } });
    assert.equal(state.question?.id, 'q-1');
    // The dashboard drops the question on its own too: a shell that did not clear it
    // must not keep offering a line that nobody reads.
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.prompt', text: 'a task' } } });
    assert.equal(state.question, null);
});

test('a note of the session is the last word above the status row', () => {
    let state = createTuiState({ pane: 'dialog' });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.note', message: 'Mode: plan' } } });
    assert.equal(state.notice, 'Mode: plan');
    // An empty note says nothing: the last word stays.
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.note', message: '' } } });
    assert.equal(state.notice, 'Mode: plan');
});

test('the dialog is bounded, and the pane shows its newest entries', () => {
    let state = createTuiState({ pane: 'dialog' });
    for (let index = 0; index < DIALOG_LIMIT + 10; index += 1) {
        state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.prompt', text: `task ${index}` } } });
    }
    assert.equal(state.dialog.length, DIALOG_LIMIT);
    assert.equal(state.dialog[0].text, 'task 10');

    const text = textOf(state);
    assert.doesNotMatch(text, /› task 10\b/);
    assert.match(text, new RegExp(`› task ${DIALOG_LIMIT + 9}`));
});

test('in a crowded status row the fields that say nothing give way first', () => {
    // The row of the agent of the terminal: no stage and no role, and a question on top.
    const state = {
        ...createTuiState({ command: 'agent' }),
        question: { id: 'q-1', kind: 'prompt', question: 'The agent waits for a task' },
        location: { model: 'minimax/minimax-m3.1-flash', effort: 'medium', mode: 'auto' },
        statusText: 'idle',
    };
    const whole = formatStatusRow(state);
    assert.match(whole, /Stage: —/);

    const narrow = formatStatusRow(state, { maxWidth: 110 });
    assert.ok(narrow.length <= 110, `the row does not fit: ${narrow.length}`);
    // The unknown stage is gone before the model is.
    assert.doesNotMatch(narrow, /Stage: —/);
    assert.match(narrow, /Model: minimax\/minimax-m3\.1-flash/);
    assert.match(narrow, /Status: idle/);

    // The known fields keep their old order of leaving: the mode is the first to go.
    const tight = formatStatusRow({ ...state, question: null }, { maxWidth: 70 });
    assert.ok(tight.length <= 70, `the row does not fit: ${tight.length}`);
    assert.doesNotMatch(tight, /Mode: auto/);
    assert.match(tight, /Effort: medium/);
});

test('a shell without the dialog pane keeps its stages, and the events of a session change nothing', () => {
    let state = createTuiState({ command: 'run', stages: [{ name: 'collect', title: 'Collect' }] });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'stage.start', stage: 'collect' } } });
    const before = textOf(state);
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.prompt', text: 'a task' } } });
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.reset' } } });
    // The state has the dialog, but the pane is the pane of the stages.
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.prompt', text: 'a task' } } });
    assert.equal(state.dialog.length, 1);
    assert.equal(textOf(state), before);
    state = reduceTuiState(state, { type: 'frame', frame: { type: 'event', event: { type: 'session.reset' } } });
    assert.equal(textOf(state), before);
    assert.match(before, /^Stages\s+│ Live log/m);
});

test('the application speaks the help and the notice of its package', async () => {
    // A worker that does nothing and leaves on the command of the shell: the shell is
    // what the test watches, not the work.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-shared-tui-'));
    const worker = path.join(dir, 'idle-worker.js');
    await writeFile(worker, [
        "process.on('message', (frame) => { if (frame && frame.name === 'abort') process.exit(0); });",
        'setInterval(() => {}, 1000);',
        '',
    ].join('\n'), 'utf8');

    const handlers = new Map();
    const writes = [];
    const term = Object.assign(function (text) { writes.push(String(text)); }, {
        width: 120,
        height: 30,
        fullscreen() {},
        grabInput() {},
        clear() {},
        moveTo() {},
        eraseLineAfter() {},
        hideCursor() {},
        on(name, handler) { handlers.set(name, handler); },
        off(name) { handlers.delete(name); },
        bold(text) { writes.push(String(text)); return text; },
        dim(text) { writes.push(String(text)); return text; },
        good(text) { writes.push(String(text)); return text; },
        bad(text) { writes.push(String(text)); return text; },
        warn(text) { writes.push(String(text)); return text; },
    });
    const app = createTuiApp({ term, args: [], command: 'agent', worker, help: 'AGENT HELP', steerNotice: 'QUEUED' });
    const running = app.run();
    const key = handlers.get('key');

    /**
     * Type one line and press Enter.
     * @param {string} line
     * @returns {Promise<void>}
     */
    const submit = async (line) => {
        for (const char of Array.from(line)) key(char, [], { isCharacter: true, codepoint: char.codePointAt(0) });
        key('ENTER', [], {});
        // The frame is drawn soon after the submit, not at once.
        await new Promise((resolve) => setTimeout(resolve, 350));
    };

    try {
        await submit('/help');
        assert.ok(writes.some((line) => line.includes('AGENT HELP')), 'the help of the package is not shown');
        assert.ok(!writes.some((line) => line.includes('skips a stage')), 'the help of the shell is shown');

        await submit('one more thing');
        assert.ok(writes.some((line) => line === 'QUEUED'), 'the notice of the package is not shown');
        assert.ok(!writes.some((line) => line === 'Steering sent to the next role turn'));

        await submit('/quit');
        const result = await running;
        assert.equal(result.code, 0);
        assert.equal(handlers.size, 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
