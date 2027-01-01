/**
 * @file test/model.test.js
 * @module test/model
 * @purpose Tests of the profiles of the models: the window, the output cap, the ladder of the
 *          effort and the budgets that come out of them.
 *
 *   The limits in the table are the limits of the cards of the vendors. A model that is not
 *   in the table gets the modest profile — the house errs on the side of the answer.
 *
 * @depends node:test, node:assert, model/profiles
 * @ai.tags test, models, budget, tokens, effort
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    CONTEXT_LEVELS,
    DEFAULT_PROFILE,
    EFFORT_ORDER,
    MODEL_PROFILES,
    capEffort,
    contextBytes,
    getModelProfile,
    maxOutputFor,
    snapEffort,
    supportsVideo,
    writeBudgetFor,
} from '../src/model/profiles.js';

test('the table names every model of the house', () => {
    for (const name of [
        'family:gpt',
        'openai/gpt-6.3-astra',
        'openai/gpt-6.2-sol',
        'openai/gpt-6.1-sol',
        'openai/gpt-6.1-terra',
        'openai/gpt-6-luna',
        'gpt-6.3-astra',
        'gpt-6.2-sol',
        'gpt-6.1-terra',
        'gpt-6-luna',
        'minimax/minimax-m4',
        'minimax/minimax-m3.1-flash',
        'google/gemini-4-hydrogen',
        'moonshotai/kimi-k3.1-pro',
        'deepseek/deepseek-v4.1-flash',
        'deepseek/deepseek-v4.1-flash-1214',
        'openai/gpt-image-2.6-sunburst',
    ]) {
        assert.ok(MODEL_PROFILES[name], `the table names ${name}`);
    }
});

test('the DeepSeek of the 14th of December is a card of its own, the card of the agent', () => {
    const flash = getModelProfile('deepseek/deepseek-v4.1-flash-1214');
    // 1M tokens of context is four megabytes of text, and the answer stops at 393K.
    assert.equal(flash.window, 4_194_304, '1M tokens of context');
    assert.equal(maxOutputFor('deepseek/deepseek-v4.1-flash-1214'), 393_000);
    assert.equal(maxOutputFor('deepseek/deepseek-v4.1-flash-1214', null, 10_000_000), 393_000,
        'the request may not raise the cap of the model');
    // The reasoning goes off without a refusal, so `none` stays on the ladder — the
    // completion asks for it. The card names no level above `high`.
    assert.equal(snapEffort('none', flash), 'none');
    assert.equal(snapEffort('low', flash), 'low');
    assert.equal(snapEffort('high', flash), 'high');
    assert.equal(snapEffort('xhigh', flash), 'xhigh');
    // The completion model is the other card: the date in the name is the difference.
    const completion = getModelProfile('deepseek/deepseek-v4.1-flash');
    assert.notDeepEqual(flash, completion);
    assert.equal(completion.maxOutput, 65_536);
});

test('the profiles of the models carry every field', () => {
    for (const [name, profile] of Object.entries(MODEL_PROFILES)) {
        assert.equal(typeof profile.window, 'number', `${name}.window`);
        assert.equal(typeof profile.maxOutput, 'number', `${name}.maxOutput`);
        assert.ok(profile.ceiling === null || typeof profile.ceiling === 'string', `${name}.ceiling`);
        assert.ok(Array.isArray(profile.efforts), `${name}.efforts`);
        assert.equal(typeof profile.schemaChannel, 'string', `${name}.schemaChannel`);
    }
});

test('the window of the models of GPT is a million of tokens', () => {
    // A million of tokens is four megabytes of text: the house counts bytes.
    for (const name of ['openai/gpt-6.2-sol', 'openai/gpt-6.1-sol', 'openai/gpt-6.1-terra', 'openai/gpt-6-luna']) {
        assert.equal(MODEL_PROFILES[name].window, 4_194_304, `${name}: 1M tokens of context`);
        assert.equal(MODEL_PROFILES[name].maxOutput, 128_000, `${name}: 128K of output`);
    }
});

test('the effort of the models is pulled down to what the card names', () => {
    // The card of Gemini names four levels, and there is no `none`.
    const gemini = getModelProfile('google/gemini-4-hydrogen');
    assert.equal(snapEffort('xhigh', gemini), 'xhigh');
    assert.equal(snapEffort('none', gemini), 'low');
    assert.equal(snapEffort('max', gemini), 'xhigh', 'the ceiling of the model wins');

    // The Kimi takes the reasoning off without a refusal, so `none` stays on its ladder.
    const kimi = getModelProfile('moonshotai/kimi-k3.1-pro');
    assert.equal(snapEffort('none', kimi), 'none');
    assert.equal(snapEffort('high', kimi), 'high');

    // The endpoint of MiniMax refuses to work without reasoning.
    const minimax = getModelProfile('minimax/minimax-m3.1-flash');
    assert.equal(snapEffort('none', minimax), 'low');

    // The card of Terra names six levels, from `none` to `max`.
    const terra = getModelProfile('openai/gpt-6.1-terra');
    assert.equal(snapEffort('none', terra), 'none');
    assert.equal(snapEffort('max', terra), 'max');
});

test('the video-capable models are Astra and the latest Gemini models', () => {
    assert.equal(supportsVideo('openai/gpt-6.3-astra'), true);
    assert.equal(supportsVideo('gpt-6.3-astra'), true);
    assert.equal(supportsVideo('google/gemini-4-hydrogen'), true);
    assert.equal(supportsVideo('google/gemini-helium'), true);
    assert.equal(supportsVideo('google/gemini-3.8-flash'), true);
    assert.equal(supportsVideo('gemini-4-neon'), true);
    assert.equal(supportsVideo('google/gemini-nano-banana-3'), false);
    assert.equal(supportsVideo('openai/gpt-6.2-sol'), false);
    assert.equal(supportsVideo(''), false);
    assert.equal(getModelProfile('google/gemini-4-hydrogen').video, true);
    assert.equal(getModelProfile('openai/gpt-6.3-astra').video, true);
});

test('the profile of a model that is not in the table is the modest one', () => {
    const unknown = getModelProfile('vendor/whatever');
    assert.equal(unknown.window, DEFAULT_PROFILE.window);
    assert.equal(unknown.maxOutput, DEFAULT_PROFILE.maxOutput);
    assert.equal(unknown.ceiling, DEFAULT_PROFILE.ceiling);
});

test('the config of the run is applied on top of the table', () => {
    const config = { models: { 'openai/gpt-6-luna': { window: 1024, maxOutput: 2048, ceiling: 'low' } } };
    const profile = getModelProfile('openai/gpt-6-luna', config);
    assert.equal(profile.window, 1024);
    assert.equal(profile.maxOutput, 2048);
    assert.equal(profile.ceiling, 'low');
    // The ladder is not touched by the config: it is what the card of the vendor names.
    assert.deepEqual(profile.efforts, MODEL_PROFILES['openai/gpt-6-luna'].efforts);
});

test('the budget of the context is the window of the model', () => {
    const luna = getModelProfile('openai/gpt-6-luna');
    assert.equal(contextBytes('auto', luna), luna.window);
    assert.equal(contextBytes(null, luna), luna.window);
    // A word of the levels is a fixed budget.
    assert.equal(contextBytes('small', luna), CONTEXT_LEVELS.small);
    assert.equal(contextBytes('max', luna), CONTEXT_LEVELS.max);
    // A number is a byte count.
    assert.equal(contextBytes(4096, luna), 4096);
});

test('the cap of the output is the cap of the model, and the request may lower it', () => {
    assert.equal(maxOutputFor('google/gemini-4-hydrogen'), 65_536);
    assert.equal(maxOutputFor('google/gemini-4-hydrogen', null, 32_000), 32_000);
    // The request may not raise the cap of the model.
    assert.equal(maxOutputFor('google/gemini-4-hydrogen', null, 10_000_000), 65_536);
});

test('a turn that only reads gets a share of the answer', () => {
    assert.equal(maxOutputFor('google/gemini-4-hydrogen', null, null, { readOnly: true }), 10_240);
    assert.equal(maxOutputFor('google/gemini-4-hydrogen', null, 32_000, { readOnly: true }), 5_000);
    // The share and the floor are the caller's.
    assert.equal(
        maxOutputFor('google/gemini-4-hydrogen', null, null, { readOnly: true, share: 8, floor: 1 }),
        8_192,
    );
    assert.equal(
        maxOutputFor('google/gemini-4-hydrogen', null, 16, { readOnly: true, share: 8, floor: 1 }),
        2,
    );
});

test('the budget of the write is between the floor and the cap', () => {
    const cap = maxOutputFor('openai/gpt-6-luna');
    // No estimate: the whole cap.
    assert.equal(writeBudgetFor('openai/gpt-6-luna'), cap);
    assert.equal(writeBudgetFor('openai/gpt-6-luna', null, null, 0), cap);
    assert.equal(writeBudgetFor('openai/gpt-6-luna', null, null, -5), cap);
    // A small estimate is clamped into the band: the write must be able to finish.
    const small = writeBudgetFor('openai/gpt-6-luna', null, null, 1);
    assert.ok(small >= Math.round(cap * 0.25), 'the estimate is not below the floor');
    assert.ok(small <= cap, 'the estimate is not above the cap');
    // A big estimate does not buy more than the cap.
    assert.equal(writeBudgetFor('openai/gpt-6-luna', null, null, cap * 100), cap);
});

test('the lower of two efforts is the ceiling of the run', () => {
    assert.equal(capEffort('high', 'medium'), 'medium');
    assert.equal(capEffort('low', 'medium'), 'low');
    assert.equal(capEffort(null, 'medium'), 'medium');
    assert.equal(capEffort('high', null), 'high');
});

test('the order of the efforts is the order of the cost', () => {
    assert.deepEqual(EFFORT_ORDER, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
});
