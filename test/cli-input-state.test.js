/**
 * @file test/cli-input-state.test.js
 * @purpose The operator state of a run: steering, skips and their listeners.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInputState } from '../src/cli/input-state.js';

test('onSkip calls a listener the moment the skip is requested and returns an unsubscriber', () => {
    const state = createInputState();
    const seen = [];
    const off = state.onSkip((request) => seen.push(request));

    state.addSkip('scan', { stage: 'scan' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].target, 'scan');

    off();
    state.addSkip('plan', { stage: 'plan' });
    assert.equal(seen.length, 1);
});

test('a broken skip listener never breaks the operator', () => {
    const state = createInputState();
    state.onSkip(() => { throw new Error('boom'); });
    assert.doesNotThrow(() => state.addSkip(null, { stage: 'plan' }));
    assert.equal(state.takeSkip({ stage: 'plan' }).target, null);
});

test('onSkip ignores a non-function and returns a no-op unsubscriber', () => {
    const state = createInputState();
    const off = state.onSkip(null);
    assert.equal(typeof off, 'function');
    assert.doesNotThrow(() => off());
});
