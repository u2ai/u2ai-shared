/**
 * @file test/openai.test.js
 * @module test/openai
 * @purpose Tests of the layer of the API of the house: the error, the request body, the
 *          answer, the stream and the chain of the models.
 *
 *   These modules are the ones every package of the house speaks the API through, so the
 *   tests here are the tests of the house: a change in them changes every package.
 *
 * @depends node:test, node:assert
 * @ai.tags test, openai
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { ApiError, bodyStatus, isAbortError, outOfCredit } from '../src/openai/errors.js';
import { apiErrorFrom, normalizeBaseURL, normalizeHeaders, retryDelayMs } from '../src/openai/http.js';
import {
    buildResponsesBody,
    createStreamReducer,
    extractToolCalls,
    imagePart,
    parseJsonText,
    parseResponse,
    textPart,
} from '../src/openai/responses.js';
import { fallbackChain, fallbackModels, fallbackWorthy, modelRefusal } from '../src/openai/fallback.js';
import { requestTimeoutMs, resolveBackends, streamUnsupported } from '../src/openai/client.js';
import { buildDecisionBody, parseDecisionAnswer } from '../src/openai/decision.js';

const SCHEMA = {
    type: 'object',
    properties: { verdict: { type: 'string' } },
    required: ['verdict'],
    additionalProperties: false,
};

test('the error of the API carries the status and the code of the refusal', () => {
    const error = new ApiError('Too many.', {
        status: 429, requestId: 'req_1', retryAfter: '1', apiCode: 'rate_limit', retryable: true,
    });
    assert.equal(error.name, 'ApiError');
    assert.equal(error.status, 429);
    assert.equal(error.apiCode, 'rate_limit');
    assert.equal(error.retryable, true);
    // The body of the answer and the prompt stay out of the log.
    assert.equal(error.toJSON().message, 'Too many.');
    assert.equal('details' in error.toJSON(), false);
    assert.equal(isAbortError(new Error('x')), false);
    assert.equal(isAbortError({ name: 'AbortError' }), true);
});

test('the status of a refusal is read from the body of the answer', () => {
    assert.equal(bodyStatus({ error: { code: 402, message: 'no money' } }), 402);
    assert.equal(bodyStatus({ error: { status: 429 } }), 429);
    assert.equal(bodyStatus({ status: 500 }), 500);
    assert.equal(bodyStatus({ error: { message: 'no money' } }), null);
    assert.equal(bodyStatus(null), null);
});

test('a host without money is told apart from a host that is down', () => {
    assert.equal(outOfCredit({ status: 402 }), true);
    assert.equal(outOfCredit({ apiCode: 'insufficient_quota' }), true);
    assert.equal(outOfCredit({ message: 'Insufficient balance' }), true);
    assert.equal(outOfCredit({ status: 500, message: 'the gateway is down' }), false);
});

test('the base URL is normalized and the headers of a backend are checked', () => {
    assert.equal(normalizeBaseURL('https://example.test/v1').href, 'https://example.test/v1/');
    assert.throws(() => normalizeBaseURL('https://user:pass@example.test/v1'), TypeError);
    const headers = normalizeHeaders({ Authorization: 'nope', 'X-Custom': 'yes', 'Bad Name': 'x' });
    assert.deepEqual(headers, { 'X-Custom': 'yes' });
});

test('the delay of a retry honors Retry-After', () => {
    assert.equal(retryDelayMs(0, '2'), 2000);
    assert.ok(retryDelayMs(0, null, 429) >= 3000);
    assert.ok(retryDelayMs(0, null, 500) > 0);
});

test('the error of a refused answer is built out of the body', () => {
    const error = apiErrorFrom({
        status: 429,
        headers: { 'retry-after': '1', 'x-request-id': 'req_1' },
        text: JSON.stringify({ error: { message: 'Too many.', code: 'rate_limit' } }),
    }, new Set([429]));
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 429);
    assert.equal(error.apiCode, 'rate_limit');
    assert.equal(error.retryable, true);
});

test('the request body is built in the words of the API', () => {
    const body = buildResponsesBody({
        model: 'm',
        instructions: 'Be brief.',
        input: 'Hello.',
        tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
    });
    assert.equal(body.model, 'm');
    assert.equal(body.instructions, 'Be brief.');
    assert.equal(body.input[0].role, 'user');
    assert.equal(body.tools.length, 1);
});

test('the schema travels as a tool when the role has other tools', () => {
    const body = buildResponsesBody({
        model: 'm', schema: SCHEMA, schemaName: 'answer', tools: [{ type: 'function', name: 'read' }],
    });
    assert.equal(body.text, undefined);
    assert.equal(body.tools.length, 2);
    assert.equal(body.tools[1].name, 'answer');
    assert.deepEqual(body.tools[1].parameters, SCHEMA);
});

test('the schema travels as the rule of the text when the role has no other tool', () => {
    const body = buildResponsesBody({ model: 'm', schema: SCHEMA, schemaName: 'answer' });
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.text.format.name, 'answer');
    assert.equal(body.tools, undefined);
});

test('the two doors of the schema are open at once when the role asks for it', () => {
    const body = buildResponsesBody({ model: 'm', schema: SCHEMA, schemaName: 'answer', schemaChannel: 'both' });
    assert.equal(body.text.format.name, 'answer');
    assert.equal(body.tools.length, 1);
});

test('the input parts are built', () => {
    assert.deepEqual(textPart('hi'), { type: 'input_text', text: 'hi' });
    assert.ok(imagePart(Buffer.from('x'), 'image/png').image_url.startsWith('data:image/png;base64,'));
});

test('the answer is read: the text, the JSON and the calls', () => {
    const raw = {
        id: 'resp_1',
        status: 'completed',
        model: 'm',
        output: [
            { type: 'message', content: [{ type: 'output_text', text: 'Hello.' }] },
            { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{"path":"a.txt"}' },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };
    const parsed = parseResponse(raw);
    assert.equal(parsed.text, 'Hello.');
    assert.equal(parsed.toolCalls.length, 1);
    assert.deepEqual(parsed.toolCalls[0].arguments, { path: 'a.txt' });
    assert.equal(parsed.usage.total, 15);
});

test('the ids of a call are both named: the one of the house and the one of the API', () => {
    const calls = extractToolCalls({
        output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{}' }],
    });
    // The id of the house is the id of the item: it is stable from the beginning of the call
    // to its end.
    assert.equal(calls[0].callId, 'fc_1');
    // The id of the API is the one that goes back in the `function_call_output`.
    assert.equal(calls[0].apiCallId, 'call_1');
});

test('a JSON answer is found inside a fence and inside a prose', () => {
    assert.deepEqual(parseJsonText('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(parseJsonText('Here it is: {"a":1} — done'), { a: 1 });
    assert.equal(parseJsonText('nothing here'), null);
});

test('the stream reducer turns the events into application events', () => {
    const events = [];
    const reducer = createStreamReducer({ emit: (event) => events.push(event) });
    reducer.handle({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } });
    reducer.handle({ type: 'response.output_text.delta', delta: 'Hel', item_id: 'msg_1' });
    reducer.handle({ type: 'response.output_text.delta', delta: 'lo', item_id: 'msg_1' });
    assert.equal(reducer.partialText(), 'Hello');
    assert.equal(events.filter((event) => event.type === 'text.delta').length, 2);
});

test('a stream that ends without the body of the answer keeps its items', () => {
    const reducer = createStreamReducer({});
    reducer.handle({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } });
    reducer.handle({
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'message', content: [{ type: 'output_text', text: 'ready' }] },
    });
    reducer.handle({ type: 'response.completed', response: { id: 'resp_1', status: 'completed' } });
    const response = reducer.finalResponse();
    assert.equal(response.output.length, 1);
    assert.equal(response.output[0].content[0].text, 'ready');
});

test('the chain of the models is the list of the model and then its fallbacks', () => {
    const config = {
        fallback: {
            enabled: true,
            models: { 'a/b': ['c/d'], '*': ['e/f'] },
        },
    };
    assert.deepEqual(fallbackChain(config, 'a/b'), ['a/b', 'c/d', 'e/f']);
    assert.deepEqual(fallbackModels(config, 'a/b'), ['c/d', 'e/f']);
    assert.deepEqual(fallbackChain({ fallback: { enabled: false } }, 'a/b'), ['a/b']);
});

test('a refusal of the model is worth another model, a refusal of the request is not', () => {
    assert.equal(modelRefusal({ param: 'model' }), true);
    assert.equal(modelRefusal({ apiCode: 'model_not_found' }), true);
    assert.equal(modelRefusal({ status: 400, message: 'the request is wrong' }), false);
    assert.equal(fallbackWorthy({ status: 500 }), true);
    assert.equal(fallbackWorthy({ status: 401 }), false);
    assert.equal(fallbackWorthy({ code: 'ABORTED' }), false);
});

test('the backends of a route are the list of the config', () => {
    const chain = resolveBackends({
        baseURL: 'https://primary.example/v1',
        apiKey: 'k',
        backends: [{ baseURL: 'https://a.example/v1', env: 'A_KEY' }],
    }, { env: { A_KEY: 'a-key' } });
    assert.equal(chain.length, 1);
    assert.equal(chain[0].apiKey, 'a-key');
});

test('the window of silence and the refusal of the stream are told apart', () => {
    assert.ok(requestTimeoutMs({}, 'text') >= 5_000);
    assert.equal(streamUnsupported({ status: 400, message: 'stream is not supported' }), true);
    assert.equal(streamUnsupported({ status: 400, message: 'the request is wrong' }), false);
});

test('the decision route asks a question with a reason', () => {
    const body = buildDecisionBody({
        model: 'm',
        state: 'a picture',
        questions: { q: { type: 'noul', instructions: 'Is it clean?', criteria: { true: 'yes', false: 'no' } } },
    });
    assert.equal(body.model, 'm');
    assert.equal(body.questions.q.type, 'noul');
    const answer = parseDecisionAnswer({ answers: { q: 0.9 }, model: 'm' });
    assert.equal(answer.answers.q, 0.9);
});
