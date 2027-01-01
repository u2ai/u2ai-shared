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
import http from 'node:http';

import { ApiError, bodyStatus, isAbortError, outOfCredit } from '../src/openai/errors.js';
import { apiErrorFrom, createHttp, normalizeBaseURL, normalizeHeaders, retryDelayMs } from '../src/openai/http.js';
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
import { createClient, requestTimeoutMs, resolveBackends, streamUnsupported } from '../src/openai/client.js';
import { toChatBody, fromChatCompletion, createChatStreamReducer, responsesRouteUnsupported } from '../src/openai/chat.js';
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
    assert.equal(body.text.format.type, 'json_schema');    assert.equal(body.text.format.name, 'answer');
    assert.equal(body.tools, undefined);
});

test('the two doors of the schema are open at once when the role asks for it', () => {
    const body = buildResponsesBody({ model: 'm', schema: SCHEMA, schemaName: 'answer', schemaChannel: 'both' });
    assert.equal(body.text.format.name, 'answer');
    assert.equal(body.tools.length, 1);
});

test('the session of the provider travels when the caller names it', () => {
    const body = buildResponsesBody({ model: 'm', input: 'x', sessionId: 'run-42' });
    assert.equal(body.session_id, 'run-42');
    // The id is bounded the way the gateway bounds it.
    const long = buildResponsesBody({ model: 'm', input: 'x', sessionId: 'x'.repeat(400) });
    assert.equal(long.session_id.length, 256);
    // A session nobody named is not in the body at all: a host that does not know the
    // field must never see it.
    assert.equal(buildResponsesBody({ model: 'm', input: 'x' }).session_id, undefined);
    assert.equal(buildResponsesBody({ model: 'm', input: 'x', sessionId: '  ' }).session_id, undefined);
});

test('the switch of the strict schema is sent even without a schema', () => {
    const withSchema = buildResponsesBody({ model: 'm', input: 'x', schema: SCHEMA, structuredOutputs: true });
    assert.equal(withSchema.structured_outputs, true);
    // The gateway names the switch among the parameters of the model: the mode is on
    // whenever the caller asks for it — with a schema or without one.
    assert.equal(buildResponsesBody({ model: 'm', input: 'x', structuredOutputs: true }).structured_outputs, true);
    // And nobody asked for it — it is not in the body.
    assert.equal(buildResponsesBody({ model: 'm', input: 'x', schema: SCHEMA }).structured_outputs, undefined);
});

test('the fields of the gateway travel on the chat route too', () => {
    const body = buildResponsesBody({
        model: 'm', input: 'x', schema: SCHEMA, schemaName: 'answer', sessionId: 'run-42', structuredOutputs: true,
    });
    const chat = toChatBody(body);
    assert.equal(chat.session_id, 'run-42');
    assert.equal(chat.structured_outputs, true);
    assert.equal(chat.response_format.type, 'json_schema');
    // Nothing was asked for — nothing is sent.
    assert.equal(toChatBody(buildResponsesBody({ model: 'm', input: 'x' })).session_id, undefined);
});

test('the reasoning text switch travels only when it is asked for', () => {
    assert.equal(buildResponsesBody({ model: 'm', input: 'x' }).include_reasoning, undefined);
    const body = buildResponsesBody({ model: 'm', input: 'x', includeReasoning: true });
    assert.equal(body.include_reasoning, true);
    const chat = toChatBody({ ...body, include_reasoning: true });
    assert.equal(chat.include_reasoning, true);
});

test('the tool choice is sent only when the tools are in the body', () => {
    assert.equal(buildResponsesBody({ model: 'm', input: 'x', toolChoice: 'auto' }).tool_choice, undefined);
    const body = buildResponsesBody({
        model: 'm', input: 'x', toolChoice: 'auto',
        tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
    });
    assert.equal(body.tool_choice, 'auto');
});

test('the switch of the strict schema travels on its own', () => {
    const body = buildResponsesBody({ model: 'm', input: 'x', structuredOutputs: true });
    assert.equal(body.structured_outputs, true);
});

test('the deepseek models of the gateway ask the chat route first, where the reasoning is returned', async () => {
    const original = globalThis.fetch;
    const calls = [];
    const events = [];
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url: String(url), body });
        const chunk = (payload) => (async function* () { yield Buffer.from(`data: ${JSON.stringify(payload)}\n\n`); })();
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body: chunk({
                id: 'chat_1', model: body.model,
                choices: [{ index: 0, delta: { reasoning: 'thinking' }, finish_reason: null }],
            }),
        };
    };
    try {
        const client = await createClient({
            config: { model: 'deepseek/deepseek-v4.1-flash-1214', baseURL: 'https://example.test/api/v1', apiKey: 'k', retries: 0 },
            env: {},
        });
        await client.responses.create({ input: 'hi', includeReasoning: true, stream: true, onEvent: (event) => events.push(event) });
    } finally {
        globalThis.fetch = original;
    }
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/chat\/completions$/);
    assert.equal(calls[0].body.include_reasoning, true);
    assert.ok(events.some((event) => event.type === 'reasoning.delta' && event.text === 'thinking'));
});

test('a provider refusal of the image format is retried without the attachments', async () => {
    const original = globalThis.fetch;
    const bodies = [];
    const events = [];
    let call = 0;
    const chunk = (text) => (async function* () { yield Buffer.from(text); })();
    globalThis.fetch = async (url, init) => {
        call += 1;
        const body = JSON.parse(init.body);
        bodies.push(body);
        if (call === 1) {
            return {
                status: 400,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: chunk(JSON.stringify({ error: { message: 'Invalid image: unsupported image format', type: 'invalid_request_error' } })),
            };
        }
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: chunk(JSON.stringify({
                id: 'resp_1', status: 'completed', model: body.model,
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
                output_text: 'ok',
            })),
        };
    };
    try {
        const client = await createClient({
            config: { model: 'm', baseURL: 'https://example.test/api/v1', apiKey: 'k', retries: 0 },
            env: {},
            onEvent: (event) => events.push(event),
        });
        const input = [{
            role: 'user',
            content: [
                { type: 'input_text', text: 'look' },
                { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
            ],
        }];
        const answer = await client.responses.create({ input, stream: false });
        assert.equal(answer.output_text, 'ok');
        assert.equal(call, 2);
        assert.equal(JSON.stringify(bodies[0]).includes('input_image'), true);
        assert.equal(JSON.stringify(bodies[1]).includes('input_image'), false);
        assert.equal(JSON.stringify(input).includes('input_image'), false, 'the conversation is cleaned');
        assert.ok(events.some((event) => event.type === 'request.format_fallback'));
    } finally {
        globalThis.fetch = original;
    }
});

test('a chat stream announces the beginning and the end of the thinking', () => {
    const events = [];
    const reducer = createChatStreamReducer({ emit: (event) => events.push(event), model: 'm' });
    reducer.handle({ id: 'c1', choices: [{ index: 0, delta: { reasoning: 'first ' } }] });
    reducer.handle({ id: 'c1', choices: [{ index: 0, delta: { reasoning: 'second' } }] });
    reducer.handle({ id: 'c1', choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: 'stop' }] });
    assert.deepEqual(
        events.filter((event) => String(event.type).startsWith('reasoning')).map((event) => event.type),
        ['reasoning.start', 'reasoning.delta', 'reasoning.delta', 'reasoning.done'],
    );
    assert.equal(events.find((event) => event.type === 'reasoning.done').text, 'first second');
});

test('a chat answer with reasoning is read as reasoning', () => {
    const answer = fromChatCompletion({
        id: 'chat_1', model: 'm',
        choices: [{ message: { content: '42', reasoning: 'because' }, finish_reason: 'stop' }],
    });
    const item = answer.output.find((part) => part.type === 'reasoning');
    assert.ok(item, 'the reasoning item is there');
    assert.equal(item.summary[0].text, 'because');
    const events = [];
    const reducer = createChatStreamReducer({ emit: (event) => events.push(event), model: 'm' });
    reducer.handle({ choices: [{ delta: { reasoning: 'because' }, index: 0 }] });
    reducer.handle({ choices: [{ delta: { content: '42' }, finish_reason: 'stop', index: 0 }] });
    assert.equal(events.find((event) => event.type === 'reasoning.delta').text, 'because');
    assert.equal(events.find((event) => event.type === 'reasoning.done').text, 'because');
});

test('the key of the cache of the prompt travels only when it is asked for', () => {
    const body = buildResponsesBody({ model: 'm', input: 'x', promptCacheKey: ' house ' });
    assert.equal(body.prompt_cache_key, 'house');
    // The cache belongs to the host, and not every host names the key: nobody sends it by default.
    assert.equal(buildResponsesBody({ model: 'm', input: 'x' }).prompt_cache_key, undefined);
    assert.equal(toChatBody(body).prompt_cache_key, 'house');
});

test('a session the host refuses in the body travels as a header', async () => {
    const original = globalThis.fetch;
    const calls = [];
    const chunk = (payload) => (async function* () { yield Buffer.from(JSON.stringify(payload)); })();
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ headers: init.headers, body });
        if ('session_id' in body) {
            return {
                status: 400,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: chunk({ error: { message: "Unknown parameter: 'session_id'.", param: 'session_id' } }),
            };
        }
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: chunk({ id: 'resp_1', status: 'completed', model: 'm', output: [] }),
        };
    };
    try {
        const client = await createClient({
            config: { model: 'm', baseURL: 'https://example.test/api/v1', apiKey: 'k', retries: 0 },
            env: {},
        });
        await client.responses.create({ input: 'hi', sessionId: 'run-42' });
    } finally {
        globalThis.fetch = original;
    }
    assert.equal(calls.length, 2, 'the call is repeated once, without the field');
    assert.equal(calls[0].body.session_id, 'run-42');
    assert.equal(calls[0].headers['X-Session-Id'], undefined);
    assert.equal(calls[1].body.session_id, undefined);
    // RouterAI takes the session as a header as well, so it survives the refusal.
    assert.equal(calls[1].headers['X-Session-Id'], 'run-42');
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
    // A gateway may name the missing model only in Russian.
    assert.equal(modelRefusal({ status: 404, message: 'Запрошенная модель не найдена. Список: GET /v1/models' }), true);
    assert.equal(modelRefusal({ status: 404, message: 'Модель gpt-6 не найдена' }), true);
    assert.equal(modelRefusal({ status: 404, message: 'Страница не найдена' }), false);
    assert.equal(modelRefusal({ status: 400, message: 'the request is wrong' }), false);
    assert.equal(fallbackWorthy({ status: 500 }), true);
    assert.equal(fallbackWorthy({ status: 401 }), false);
    assert.equal(fallbackWorthy({ code: 'ABORTED' }), false);
});

test('a model is tried under its bare name on a host that refuses the prefixed one', async () => {
    const original = globalThis.fetch;
    const calls = [];
    const bodyOf = (payload) => (async function* () { yield Buffer.from(JSON.stringify(payload)); })();
    const ok = {
        id: 'resp_1', status: 'completed', model: 'gpt-6.1-terra',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'bare ok' }] }],
    };
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url: String(url), model: body.model });
        if (String(url).includes('epic.test') && body.model === 'openai/gpt-6.1-terra') {
            return {
                status: 404,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: bodyOf({
                    error: {
                        message: 'Запрошенная модель не найдена. Список: GET /v1/models',
                        type: 'invalid_request_error',
                        param: 'model',
                        code: 'model_not_found',
                    },
                }),
            };
        }
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: bodyOf(ok),
        };
    };
    try {
        const client = await createClient({
            config: {
                model: 'openai/gpt-6.1-terra',
                baseURL: 'https://epic.test/v1',
                apiKey: 'e',
                retries: 0,
                limits: { requestRetries: 0 },
                backends: [
                    { baseURL: 'https://epic.test/v1', apiKey: 'e' },
                    { baseURL: 'https://router.test/v1', apiKey: 'r' },
                ],
                modelFamilies: { gpt: ['openai/gpt-6.1-terra', 'openai/gpt-6.2-sol'] },
            },
            env: {},
        });
        const first = await client.responses.create({ model: 'openai/gpt-6.1-terra', input: 'hi' });
        assert.equal(parseResponse(first).text, 'bare ok');
        // The bare name was learned: the next call does not pay for the refusal again.
        await client.responses.create({ model: 'openai/gpt-6.1-terra', input: 'again' });
    } finally {
        globalThis.fetch = original;
    }
    assert.deepEqual(calls.map((call) => call.model), [
        'openai/gpt-6.1-terra', 'gpt-6.1-terra',
        'gpt-6.1-terra',
    ]);
    assert.ok(calls.every((call) => call.url.includes('epic.test')));
});

test('a model that the first host does not know moves to the next host', async () => {
    const original = globalThis.fetch;
    const calls = [];
    const bodyOf = (payload) => (async function* () { yield Buffer.from(JSON.stringify(payload)); })();
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url: String(url), model: body.model });
        if (String(url).includes('epic.test')) {
            return {
                status: 404,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: bodyOf({
                    error: {
                        message: 'Запрошенная модель не найдена',
                        type: 'invalid_request_error',
                        param: 'model',
                        code: 'model_not_found',
                    },
                }),
            };
        }
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: bodyOf({
                id: 'resp_2', status: 'completed', model: 'openai/gpt-6.1-terra',
                output: [{ type: 'message', content: [{ type: 'output_text', text: 'router ok' }] }],
            }),
        };
    };
    try {
        const client = await createClient({
            config: {
                model: 'openai/gpt-6.1-terra',
                baseURL: 'https://epic.test/v1',
                apiKey: 'e',
                retries: 0,
                limits: { requestRetries: 0 },
                backends: [
                    { baseURL: 'https://epic.test/v1', apiKey: 'e' },
                    { baseURL: 'https://router.test/v1', apiKey: 'r' },
                ],
                modelFamilies: { gpt: ['openai/gpt-6.1-terra', 'openai/gpt-6.2-sol'] },
            },
            env: {},
        });
        const answer = await client.responses.create({ model: 'openai/gpt-6.1-terra', input: 'hi' });
        assert.equal(parseResponse(answer).text, 'router ok');
    } finally {
        globalThis.fetch = original;
    }
    assert.deepEqual(calls.map((call) => call.model), [
        'openai/gpt-6.1-terra', 'gpt-6.1-terra', 'openai/gpt-6.1-terra',
    ]);
    assert.ok(calls.at(-1).url.includes('router.test'));
});

test('a host without balance hands the request to the next aggregator and is not asked again', async () => {
    const original = globalThis.fetch;
    const calls = [];
    const bodyOf = (payload) => (async function* () { yield Buffer.from(JSON.stringify(payload)); })();
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url: String(url), model: body.model });
        if (String(url).includes('poor.test')) {
            return {
                status: 402,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: bodyOf({ error: { message: 'Insufficient balance to run this request.' } }),
            };
        }
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: bodyOf({
                id: 'resp_ok', status: 'completed', model: body.model,
                output: [{ type: 'message', content: [{ type: 'output_text', text: 'rich ok' }] }],
            }),
        };
    };
    try {
        const events = [];
        const client = await createClient({
            config: {
                model: 'openai/gpt-6.1-terra',
                baseURL: 'https://poor.test/api/v1',
                apiKey: 'p',
                retries: 0,
                limits: { requestRetries: 0 },
                backends: [
                    { baseURL: 'https://poor.test/api/v1', apiKey: 'p' },
                    { baseURL: 'https://rich.test/api/v1', apiKey: 'r' },
                ],
            },
            env: {},
            onEvent: (event) => events.push(event),
        });
        const first = await client.responses.create({ model: 'openai/gpt-6.1-terra', input: 'hi' });
        assert.equal(parseResponse(first).text, 'rich ok');
        const second = await client.responses.create({ model: 'openai/gpt-6.1-terra', input: 'again' });
        assert.equal(parseResponse(second).text, 'rich ok');
        assert.equal(calls.filter((call) => call.url.includes('poor.test')).length, 1,
            'the host without balance is not asked again');
        assert.equal(calls.filter((call) => call.url.includes('rich.test')).length, 2);
        const broke = events.filter((event) => event.type === 'host.broke');
        assert.equal(broke.length, 1);
        assert.equal(broke[0].backend, 'https://poor.test/api/v1');
    } finally {
        globalThis.fetch = original;
    }
});

test('a Russian refusal of the model is not a missing route', () => {
    assert.equal(
        responsesRouteUnsupported({ status: 404, message: 'Запрошенная модель не найдена' }),
        false,
    );
    assert.equal(responsesRouteUnsupported({ status: 404, message: 'Route not found' }), true);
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

test('the completion has its own hosts, with their own keys', () => {
    const config = {
        baseURL: 'https://primary.example/v1',
        apiKey: 'k',
        backends: [{ baseURL: 'https://a.example/v1', env: 'A_KEY' }],
        completionBackends: [
            { baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'local-key' },
            { baseURL: 'https://ghost.example/v1', env: 'GHOST_KEY' },
        ],
    };
    const chain = resolveBackends(config, { kind: 'completion', env: { GHOST_KEY: 'ghost-key' } });
    assert.deepEqual(chain.map((item) => item.baseURL), [
        'http://127.0.0.1:11434/v1',
        'https://ghost.example/v1',
    ]);
    // The key of the pool is its own: a local server needs none, and the key of the agent
    // is not the key of the ghost text.
    assert.equal(chain[0].apiKey, 'local-key');
    assert.equal(chain[1].apiKey, 'ghost-key');
    // Without a pool of its own the completion asks the hosts of the house.
    const house = resolveBackends({ ...config, completionBackends: [] }, { kind: 'completion', env: { A_KEY: 'a-key' } });
    assert.deepEqual(house.map((item) => item.baseURL), ['https://a.example/v1']);
    // An empty pool is no pool: the hosts of the house answer the ghost text.
    const empty = resolveBackends({ ...config, completionBackends: [] }, { kind: 'completion', env: { A_KEY: 'a-key' } });
    assert.deepEqual(empty.map((item) => item.baseURL), ['https://a.example/v1']);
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

test('a socket that dies mid-request is an error of the promise, not a crash of the process', async () => {
    // The host drops the connection without an answer: the request of the transport rejects
    // with the network error and nothing is emitted unhandled (a second `error` event of a
    // destroyed request has no listener and used to kill the process).
    const server = http.createServer((req) => { req.socket.destroy(); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const transport = createHttp({ idleTimeoutMs: 5_000, connectTimeoutMs: 1_000 });
    try {
        await assert.rejects(
            async () => await transport.request({
                url: `http://127.0.0.1:${port}/v1/images/generations`,
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{"model":"x","prompt":"y"}',
            }),
            (error) => {
                assert.equal(error.code, 'NETWORK_ERROR');
                assert.match(error.message, /Network error/);
                return true;
            },
        );
        // Let the error events of the destroyed socket reach the event loop: an unhandled
        // `error` would be thrown here and fail the test file.
        await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
        transport.close();
        await new Promise((resolve) => server.close(resolve));
    }
});

test('the thinking of the stream is accumulated, and its end is announced', () => {
    const events = [];
    const reducer = createStreamReducer({ emit: (event) => events.push(event) });
    reducer.handle({ type: 'response.created', response: { id: 'r1', status: 'in_progress', model: 'm' } });
    reducer.handle({ type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning' } });
    reducer.handle({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'Сначала ' });
    reducer.handle({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'читаю правила.' });
    // The stream ends without the `.done` of the thinking: the end is announced all the same.
    reducer.handle({ type: 'response.completed', response: { id: 'r1', status: 'completed', output: [] } });
    assert.deepEqual(
        events.filter((event) => String(event.type).startsWith('reasoning')).map((event) => event.type),
        ['reasoning.start', 'reasoning.delta', 'reasoning.delta', 'reasoning.done'],
    );
    assert.equal(events.at(-1).text, 'Сначала читаю правила.');
    assert.equal(reducer.reasoning, 'Сначала читаю правила.');
});

test('the thinking that comes only with the finished item is not lost', () => {
    const events = [];
    const reducer = createStreamReducer({ emit: (event) => events.push(event) });
    reducer.handle({
        type: 'response.output_item.done',
        output_index: 0,
        item: { id: 'rs_2', type: 'reasoning', summary: [{ type: 'summary_text', text: 'Готово.' }] },
    });
    assert.deepEqual(events.map((event) => event.type), ['reasoning.delta', 'reasoning.done', 'item.done']);
    assert.equal(events[1].text, 'Готово.');
    // An answer that is read without a stream keeps the thinking of the items.
    const parsed = parseResponse({ output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'Готово.' }] }] });
    assert.equal(parsed.reasoning, 'Готово.');
    assert.equal(parseResponse({ output: [] }).reasoning, '');
});

test('a field refused inside a failed response is dropped and the request repeated', async () => {
    // Some gateways answer 200 and then fail the response with "Unknown parameter: 'include_reasoning'"
    // — there is no HTTP 400, so the field recovery must also read the failed answer.
    const original = globalThis.fetch;
    const calls = [];
    const sse = (events) => (async function* () {
        for (const event of events) yield Buffer.from(`data: ${JSON.stringify(event)}\n\n`);
    })();
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url: String(url), body });
        if ('include_reasoning' in body) {
            return {
                status: 200,
                headers: new Headers({ 'content-type': 'text/event-stream' }),
                body: sse([
                    { type: 'response.created', response: { id: 'r1', status: 'in_progress', model: 'm' } },
                    {
                        type: 'response.failed',
                        response: {
                            id: 'r1', status: 'failed', model: 'm', output: [],
                            error: { code: 'invalid_request_error', message: "Unknown parameter: 'include_reasoning'." },
                        },
                    },
                ]),
            };
        }
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body: sse([
                { type: 'response.created', response: { id: 'r2', status: 'in_progress', model: 'm' } },
                { type: 'response.output_text.delta', item_id: 'm1', delta: 'ok' },
                { type: 'response.output_text.done', item_id: 'm1', text: 'ok' },
                { type: 'response.completed', response: { id: 'r2', status: 'completed', model: 'm', output_text: 'ok', output: [] } },
            ]),
        };
    };
    const events = [];
    let first;
    let second;
    try {
        const client = await createClient({
            config: { model: 'm', baseURL: 'https://example.test/api/v1', apiKey: 'k', retries: 0, includeReasoning: true },
            env: {},
            onEvent: (event) => events.push(event),
        });
        first = await client.responses.create({ input: 'hi', includeReasoning: true, stream: true });
        // The refusal is remembered: the next call of the same client does not send the field again.
        second = await client.responses.create({ input: 'again', includeReasoning: true, stream: true });
    } finally {
        globalThis.fetch = original;
    }
    assert.equal(calls.length, 3, 'the refused field is retried once, then remembered');
    assert.equal(calls[0].body.include_reasoning, true);
    assert.equal(calls[1].body.include_reasoning, undefined);
    assert.equal(calls[2].body.include_reasoning, undefined);
    assert.equal(second.status, 'completed');
    assert.ok(events.some((event) => event.type === 'request.adjust' && event.removed.includes('include_reasoning')));
    assert.equal(first.status, 'completed');
});

test('a chat answer with an error object is recovered by dropping the named field', async () => {
    // The chat route may answer a non-stream body that carries an error instead of a status:
    // the same recovery applies.
    const original = globalThis.fetch;
    const calls = [];
    const bodyOf = (payload) => (async function* () { yield Buffer.from(JSON.stringify(payload)); })();
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url: String(url), body });
        if ('include_reasoning' in body) {
            return {
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: bodyOf({ error: { code: 'invalid_request_error', message: "Unknown parameter: 'include_reasoning'." } }),
            };
        }
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: bodyOf({ id: 'chat_1', model: 'm', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
        };
    };
    try {
        const client = await createClient({
            config: {
                model: 'm', baseURL: 'https://example.test/api/v1', apiKey: 'k', retries: 0, includeReasoning: true,
                backends: [{ baseURL: 'https://example.test/api/v1', apiKey: 'k', supports: { responses: false } }],
            },
            env: {},
        });
        const answer = await client.responses.create({ input: 'hi', includeReasoning: true });
        assert.equal(answer.status, 'completed');
        assert.equal(answer.output_text, 'ok');
    } finally {
        globalThis.fetch = original;
    }
    assert.equal(calls.length, 2, 'the chat route retries without the refused field');
    assert.match(String(calls[0].url), /\/chat\/completions$/);
    assert.equal(calls[0].body.include_reasoning, true);
    assert.equal(calls[1].body.include_reasoning, undefined);
});