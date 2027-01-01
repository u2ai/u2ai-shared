/**
 * @file src/openai/client.js
 * @module openai/client
 * @purpose The client of the API of a text model: the Responses API first, Chat Completions
 *          as the transport fallback, and the rotation between the hosts of the backends.
 *
 *   The client owns the transport only: it knows the routes, the retries and the rotation
 *   between hosts. What a request means is decided by the caller — the roles, the stages,
 *   the agent.
 *
 *   **One client for the house.** Every package of the house talks to a text model the same
 *   way: the same routes, the same retries, the same rotation, the same fallback to the
 *   chat route when a host does not serve the Responses one. This module is that client,
 *   and the packages keep only what is theirs — the model of a role, the schema of a role,
 *   the picture route of the images.
 *
 *   The house has two transports and the client takes both:
 *
 *   - `createTransport` — the global `fetch` of Node, with a deadline that guards the
 *     **gaps** of a stream and not the whole answer;
 *   - `createHttp` — the sockets of Node, with an idle timeout, for the hosts that need it.
 *
 *   The transport is chosen by the caller: `transport: 'fetch'` (the default) or
 *   `transport: 'http'`.
 *
 * @depends node:crypto, node:timers/promises, openai/errors, openai/http, openai/fetch,
 *          openai/responses, openai/chat, openai/sse, openai/log, model/refs
 * @usedBy cli, roles/index, agent/autocomplete
 * @exports createClient, resolveBackends, requestTimeoutMs, streamUnsupported, RETRYABLE_STATUS
 * @ai.tags openai, client, api
 * @ai.hint io
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError, isModelRefusal, outOfCredit } from './errors.js';
import { apiErrorFrom, normalizeBaseURL, normalizeHeaders, readBody, retryDelayMs } from './http.js';
import { createTransport } from './fetch.js';
import { buildResponsesBody, createStreamReducer } from './responses.js';
import {
    CHAT_PATH,
    chatGaps,
    createChatStreamReducer,
    normalizeChatResult,
    responsesRouteUnsupported,
    stripRejectedFields,
    stripRejectedResponsesFields,
    toChatBody,
} from './chat.js';
import { parseSSE } from './sse.js';
import { createApiLogger, redactBody } from './log.js';
import { DECISIONS_PATH } from './decision.js';
import { modelNameVariants, resolveModelRef } from '../model/refs.js';
import { getModelProfile } from '../model/profiles.js';
import { looksLikeFormatRefusal, sanitizeRequestInput } from '../media/data-urls.js';

/** Statuses worth another try on the same backend. */
export const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

/**
 * The statuses that mean the request itself was refused.
 *
 * `400` — the request is wrong, and the same request stays wrong. `401`/`403` — the access is
 * closed, and the same key stays closed. A repeat of such a request heals nothing: it only
 * burns time and stays silent. Only what may pass is repeated.
 */
const REFUSED_STATUS = new Set([400, 401, 403, 404, 405, 422]);

/** The limits of the house: the sizes of the bodies and the events. */
const limits = Object.freeze({
    maxErrorBytes: 64 * 1024,
    maxResponseBytes: 256 * 1024 * 1024,
    maxEventBytes: 32 * 1024 * 1024,
});

/** How often the client says that it is still waiting for the model. */
const WAIT_INTERVAL_MS = 20_000;

const textOf = (value) => (typeof value === 'string' ? value : '');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The header that carries the session when the host refused the field in the body.
 *
 * RouterAI takes the session both ways: as `session_id` in the body and as the header
 * `X-Session-Id`. A host that refuses the field by name may still read the header, and a
 * host that knows neither ignores a header it does not know — so the session survives the
 * refusal instead of being thrown away with the field.
 * @param {object} body the body before the field went away
 * @param {string[]} removed the fields the host refused by name
 * @returns {object|null} the headers of the repeated request
 * @ai.hint pure
 */
function sessionHeader(body, removed) {
    const id = textOf(body?.session_id);
    if (!Array.isArray(removed) || !removed.includes('session_id') || !id) return null;
    return { 'X-Session-Id': id };
}

/**
 * The refusal a gateway reported inside an answer instead of an HTTP error.
 *
 * A host may answer 200 and then stream `response.failed` (or an `error` event), or a chat
 * completion with an `error` object. Such a refusal names the rejected field — for example
 * `Unknown parameter: 'include_reasoning'` — and carries no HTTP status; the field recovery
 * of the client must still see it.
 * @param {object|null} answer the answer in the Responses shape
 * @returns {ApiError|null}
 * @ai.hint pure
 */
function failedErrorOf(answer) {
    if (!isRecord(answer)) return null;
    const error = isRecord(answer.error) ? answer.error : null;
    if (!error && answer.status !== 'failed') return null;
    const message = textOf(error?.message) || textOf(answer.status) || 'the model response failed';
    const failure = new ApiError(message, {
        code: 'RESPONSE_FAILED',
        apiCode: textOf(error?.code) || null,
        param: textOf(error?.param) || null,
    });
    return failure;
}

/**
 * The key of a backend entry: the inline key, then the named environment variable.
 * @param {object} entry
 * @param {Record<string, string|undefined>} env
 * @returns {string|null}
 * @ai.hint pure
 */
function keyOf(entry, env) {
    if (typeof entry?.apiKey === 'string' && entry.apiKey.trim()) return entry.apiKey.trim();
    if (typeof entry?.env === 'string' && entry.env) {
        const value = env?.[entry.env];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
}

/**
 * The ordered backends of one route kind.
 *
 * This package talks to text models: `backends` is the list, and a per-model list in
 * `modelsBackends` wins over the general one (a model is often served by a host that the
 * general list does not know about).
 *
 * Three routes of the house are special:
 *
 * - `images` — the picture pool (`imagesBackends`), and it falls back to the general list;
 * - `layers` — the host that splits a screen into layers (`layerBackends`). It is served
 *   by one host and one model: a host without a key cannot answer it, and the host of the
 *   text route does not know the model at all;
 * - `completion` — the pool of the tab-completion (`completionBackends`). The ghost text
 *   often lives on another gateway — a local server, another account of the same provider —
 *   and it carries its own keys. A pool of its own is used as it is: a local server needs
 *   no key at all, and the hosts of the agent are none of its business.
 *
 * @param {object} config
 * @param {{ kind?: 'text'|'images'|'layers'|'completion', model?: string|null, env?: object }} [options]
 * @returns {Array<{ baseURL: string, apiKey: string|null, headers: object, body: object, supports: object }>}
 * @exports
 * @ai.hint pure
 */
export function resolveBackends(config, { kind = 'text', model = null, env = process.env } = {}) {
    /**
     * The hosts of one list of entries.
     * @param {unknown[]} list
     * @returns {Array<{ baseURL: string, apiKey: string|null, headers: object, body: object, supports: object }>}
     */
    const chainOf = (list) => {
        const chain = [];
        for (const entry of Array.isArray(list) ? list : []) {
            if (!isRecord(entry)) continue;
            const baseURL = textOf(entry.baseURL ?? entry.baseUrl).trim();
            if (!baseURL) continue;
            chain.push({
                baseURL,
                apiKey: keyOf(entry, env),
                headers: normalizeHeaders(entry.headers),
                body: isRecord(entry.body) ? { ...entry.body } : {},
                supports: isRecord(entry.supports) ? { ...entry.supports } : {},
            });
        }
        return chain;
    };

    // The pool of the completion: the hosts the ghost text goes to, with their own keys.
    const own = kind === 'completion' ? chainOf(config?.completionBackends) : [];
    if (own.length) {
        // The completion has its own hosts: they are used as they are. A local server may
        // answer without a key, and the host of the agent is not the host of the ghost text.
        return own;
    }
    const general = kind === 'images'
        ? (Array.isArray(config?.imagesBackends) && config.imagesBackends.length ? config.imagesBackends : config?.backends)
        : (kind === 'layers' ? config?.layerBackends : config?.backends);
    const perModel = model ? config?.modelsBackends?.[model] : null;
    const chain = chainOf(Array.isArray(perModel) && perModel.length ? perModel : general);

    // The layer route is served by one host and one model: a host without a key cannot answer,
    // and the host of the text route does not know the model at all.
    if (kind === 'layers') return chain.filter((item) => item.apiKey);
    if (chain.some((item) => item.apiKey)) return chain.filter((item) => item.apiKey);

    // No keyed backend: the primary URL and key of the config are the only option left.
    const baseURL = textOf(config?.baseURL).trim();
    if (!baseURL) return chain;
    return [{
        baseURL,
        apiKey: textOf(config?.apiKey).trim() || null,
        headers: {},
        body: {},
        supports: {},
    }, ...chain.filter((item) => item.baseURL !== baseURL)];
}

/**
 * The stall timeout of one route.
 *
 * The timeout is not a budget of the whole call: it is the time the host may stay silent.
 * A text call that is streamed keeps sending events while the model thinks, so the window
 * only fires when the host really stops. An image call has no stream at all — the picture
 * comes in one piece — so it needs a window of its own, longer than the text one.
 *
 * @param {object} config the loaded configuration
 * @param {'text'|'images'} kind the route
 * @returns {number} the milliseconds of silence the host may keep
 * @exports
 * @ai.hint pure
 */
export function requestTimeoutMs(config, kind = 'text') {
    if (kind === 'images') {
        const value = Number(config?.imageTimeoutMs);
        if (Number.isSafeInteger(value) && value >= 5_000) return value;
        return 900_000;
    }
    const value = Number(config?.timeoutMs);
    if (Number.isSafeInteger(value) && value >= 5_000) return value;
    return 600_000;
}

/**
 * Did the host refuse the route because of the `stream` flag?
 *
 * A gateway that serves the Responses route but not as a stream answers with a 400 and
 * the word "stream" in the message. The caller repeats the request without the flag.
 * @param {object} error the error of the call
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function streamUnsupported(error) {
    const status = Number(error?.status ?? 0);
    if (status !== 400 && status !== 422 && status !== 501) return false;
    return /stream/i.test(String(error?.message ?? ''));
}

/**
 * Create an API client for the configured backends.
 *
 * @param {{ config: object, env?: object, signal?: AbortSignal|null, onEvent?: Function|null,
 *   root?: string, transport?: 'fetch'|'http', idleTimeoutMs?: number|null,
 *   connectTimeoutMs?: number|null, log?: boolean|null }} opts
 *   `root` is the directory of the log of the calls; `transport` picks the transport of the
 *   house: `fetch` (the default) or `http` (the sockets of Node).
 * @returns {Promise<object>}
 * @exports
 * @ai.hint io
 */
export async function createClient({
    config,
    env = process.env,
    signal = null,
    onEvent = null,
    root = process.cwd(),
    transport: transportKind = 'fetch',
    idleTimeoutMs = null,
    connectTimeoutMs = null,
    log = null,
} = {}) {
    const timeout = Number.isSafeInteger(idleTimeoutMs)
        ? idleTimeoutMs
        : (Number.isSafeInteger(config?.timeoutMs) ? config.timeoutMs : 120_000);
    const transport = transportKind === 'http'
        ? await createHttpTransport({ idleTimeoutMs: timeout, connectTimeoutMs: connectTimeoutMs ?? 30_000 })
        : createTransport({ timeoutMs: timeout });
    const retries = Number.isSafeInteger(config?.limits?.requestRetries)
        ? config.limits.requestRetries
        : (Number.isSafeInteger(config?.retries) ? config.retries : 3);
    const announce = (event) => { try { onEvent?.(event); } catch { /* an observer never breaks a request */ } };
    // The optional fields a host already refused on one route: they are not sent again.
    // A gateway that answers 200 and fails the response with "Unknown parameter: 'x'" would
    // otherwise pay the same refused request on every turn of the run.
    const refused = { responses: new Set(), chat: new Set() };
    // The style of the model name a host takes (`openai/gpt-6.1-terra` vs `gpt-6.1-terra`):
    // learned from the first refusal, remembered for the next requests of this client.
    const modelStyles = new Map();
    // The hosts that refused for the lack of money: they are not asked again in this run.
    const brokeHosts = new Set();
    const withoutRefused = (route, value) => {
        const names = [...refused[route]];
        if (!names.length || !isRecord(value)) return value;
        const next = { ...value };
        for (const name of names) delete next[name];
        return next;
    };
    const rememberRefused = (route, removed) => {
        for (const name of Array.isArray(removed) ? removed : []) refused[route].add(name);
    };

    // The log of the calls: one JSON record per request, with the whole chain of hosts.
    const logger = createApiLogger({
        dir: (log ?? config?.logging?.enabled) ? (config?.logging?.dir ?? null) : null,
        cwd: root,
    });

    /**
     * Send one request to one backend, with the configured number of retries.
     * @param {object} backend
     * @param {string} path route relative to the base URL
     * @param {{ method?: string, body?: object, rawBody?: Buffer|string, contentType?: string,
     *           signal?: AbortSignal|null, stream?: boolean|string }} options
     * @returns {Promise<object>}
     * @ai.hint io
     */
    async function send(backend, path, {
        method = 'POST', body = null, rawBody = null, contentType = 'application/json',
        signal: callSignal = null, stream = false, headers: extraHeaders = null,
    } = {}) {
        const rootURL = normalizeBaseURL(backend.baseURL);
        const url = new URL(path, rootURL);
        let attempt = 0;
        for (;;) {
            const clientRequestId = randomUUID();
            const headers = {
                Authorization: `Bearer ${backend.apiKey ?? ''}`,
                'X-Client-Request-Id': clientRequestId,
                ...backend.headers,
                ...(extraHeaders ?? {}),
            };
            if (rawBody !== null) headers['Content-Type'] = contentType;
            else if (body !== null) headers['Content-Type'] = 'application/json';
            if (stream) headers.Accept = 'text/event-stream';

            let res;
            try {
                res = await transport.request({
                    url,
                    method,
                    headers,
                    body: rawBody !== null ? rawBody : (body !== null ? JSON.stringify(body) : undefined),
                    signal: callSignal ?? signal,
                });
            } catch (error) {
                const wrapped = error instanceof ApiError
                    ? error
                    : new ApiError(`Network error: ${error.message}`, { code: 'NETWORK_ERROR', retryable: true, cause: error });
                if (wrapped.code === 'ABORTED' || error?.name === 'AbortError') throw wrapped;
                // A host that says nothing is not a host to ask again: the same question would
                // wait the same silence. The next host of the chain answers.
                if (wrapped.code === 'TIMEOUT') throw wrapped;
                if (attempt < retries && wrapped.retryable !== false) {
                    const delay = retryDelayMs(attempt, null, null);
                    announce({ type: 'request.retry', attempt: attempt + 1, delayMs: delay, error: wrapped.message });
                    await sleep(delay);
                    attempt += 1;
                    continue;
                }
                throw wrapped;
            }

            if (res.status >= 400) {
                const raw = await readBody(res.body, limits.maxErrorBytes, { truncate: true }).catch(() => Buffer.alloc(0));
                const error = apiErrorFrom({
                    status: res.status, headers: res.headers, text: raw.toString('utf8'), clientRequestId,
                }, RETRYABLE_STATUS);
                // Отказ запроса повтором не лечится: тот же запрос останется отказом.
                if (REFUSED_STATUS.has(res.status)) {
                    announce({ type: 'request.refused', backend: backend.baseURL, status: res.status, error: error.message });
                    throw error;
                }
                if (attempt < retries && RETRYABLE_STATUS.has(res.status)) {
                    const delay = retryDelayMs(attempt, error.retryAfter, res.status);
                    announce({ type: 'request.retry', attempt: attempt + 1, delayMs: delay, error: error.message });
                    await sleep(delay);
                    attempt += 1;
                    continue;
                }
                throw error;
            }

            return { res, backend };
        }
    }

    /**
     * Read a JSON answer.
     * @param {AsyncIterable<Uint8Array>|null} body
     * @returns {Promise<object>}
     * @ai.hint io
     */
    async function readJson(body) {
        const raw = await readBody(body, limits.maxResponseBytes);
        const text = raw.toString('utf8');
        if (!text.trim()) return {};
        try { return JSON.parse(text); } catch { return { raw: text }; }
    }

    /**
     * Read a streamed answer and reduce it to the final response object.
     * @param {AsyncIterable<Uint8Array>|null} body
     * @param {{ kind: 'responses'|'chat', model: string|null, onEvent?: Function|null }} options
     * @returns {Promise<object>}
     * @ai.hint io
     */
    async function readStream(body, { kind, model, onEvent: streamEvent = null }) {
        const reducer = kind === 'chat'
            ? createChatStreamReducer({ emit: streamEvent ?? (() => {}), model, ApiError })
            : createStreamReducer({ emit: streamEvent ?? (() => {}) });
        for await (const event of parseSSE(body, { maxEventBytes: limits.maxEventBytes, requireType: kind !== 'chat', ApiError })) {
            reducer.handle(event);
        }
        if (reducer.streamError) throw reducer.streamError;
        const answer = reducer.response;
        // The ответ из потока может прийти без `output` — тогда вызовы инструментов
        // берутся из items'ов, которые редуктор собрал по ходу потока.
        if (answer && (!Array.isArray(answer.output) || !answer.output.length)) {
            const items = reducer.items ?? [];
            if (items.length) return { ...answer, output: items };
        }
        return answer;
    }

    /**
     * Call one route on one backend, without the rotation.
     * The channels below need it: a task id belongs to the host that created it.
     * @param {object} backend
     * @param {string} path route relative to the base URL
     * @param {{ method?: string, body?: object, rawBody?: Buffer|string, contentType?: string,
     *           signal?: AbortSignal|null, stream?: boolean|string, onEvent?: Function|null,
     *           model?: string|null, raw?: boolean }} options
     * @returns {Promise<object|string>}
     * @ai.hint io
     */
    async function callBackend(backend, path, {
        method = 'POST', body = null, rawBody = null, contentType = 'application/json',
        signal: callSignal = null, stream = false, onEvent: callEvent = null, model = null, raw = false,
        headers: extraHeaders = null,
    } = {}) {
        announce({ type: 'request.start', backend: backend.baseURL, path, model });
        const { res } = await send(backend, path, {
            method, body, rawBody, contentType, signal: callSignal, stream, headers: extraHeaders,
        });
        if (stream) {
            return await readStream(res.body, { kind: stream === 'chat' ? 'chat' : 'responses', model, onEvent: callEvent });
        }
        if (raw) {
            const bytes = await readBody(res.body, limits.maxResponseBytes);
            return bytes.toString('utf8');
        }
        return await readJson(res.body);
    }

    /**
     * Call a route, rotating over the backends of the kind.
     * @param {string} path
     * @param {object} options
     * @returns {Promise<object|string>}
     * @ai.hint io
     */
    async function call(path, {
        method = 'POST', body = null, rawBody = null, contentType = 'application/json',
        kind = 'text', model = null, signal: callSignal = null, stream = false,
        onEvent: callEvent = null, supports = null, raw = false, headers: extraHeaders = null,
    } = {}) {
        const chain = resolveBackends(config, { kind, model, env });
        if (!chain.length) {
            throw new ApiError('No backend is configured for this request.', { code: 'NO_BACKEND' });
        }
        // A thinking model may work for minutes without a word. The heartbeat says that the
        // run is alive: the silence is not the hang of the run.
        const waitStarted = Date.now();
        let lastActivity = waitStarted;
        const waitTimer = setInterval(() => {
            if (Date.now() - lastActivity < WAIT_INTERVAL_MS) return;
            announce({ type: 'request.wait', path, model, elapsedMs: Date.now() - waitStarted });
        }, WAIT_INTERVAL_MS);
        if (typeof waitTimer.unref === 'function') waitTimer.unref();
        // The pieces of the stream are the sign of life: they move the clock of the wait.
        const onStreamEvent = (event) => {
            lastActivity = Date.now();
            callEvent?.(event);
        };
        // The record of the call: the chain of hosts, the answers and the times.
        const record = {
            path,
            model: model ?? null,
            kind,
            stream: !!stream,
            request: redactBody(body),
            attempts: [],
        };
        let lastError = null;
        // A host that says "I do not serve this route" was not asked: the route itself is
        // missing, and the caller may answer it another way.
        let skippedForRoute = false;
        let skippedForBalance = false;
        const requestedModel = textOf(model).trim() || (isRecord(body) ? textOf(body.model).trim() : '');
        try {
            for (const backend of chain) {
                // A host that ran out of money is not asked again: the next host takes the
                // request, and its answer is the one the caller sees.
                if (brokeHosts.has(backend.baseURL)) {
                    announce({ type: 'request.skip', backend: backend.baseURL, reason: 'no balance' });
                    record.attempts.push({ backend: backend.baseURL, skipped: true, reason: 'no balance' });
                    skippedForBalance = true;
                    continue;
                }
                if (supports && backend.supports?.[supports] === false) {
                    announce({ type: 'request.skip', backend: backend.baseURL, reason: `no ${supports} route` });
                    record.attempts.push({ backend: backend.baseURL, skipped: true, reason: `no ${supports} route` });
                    skippedForRoute = true;
                    continue;
                }
                // **The name of the model on this host.** The house names the prefixed id
                // (`openai/gpt-6.1-terra`); a gateway may serve the bare name (`gpt-6.1-terra`)
                // while another serves the prefixed one. The variants are tried on the same
                // host: a refusal of the model must not cost the whole request.
                const variants = modelNameVariants(requestedModel, config);
                const names = variants.length ? variants : [requestedModel];
                const styleKey = `${backend.baseURL}\n${requestedModel}`;
                const known = modelStyles.get(styleKey);
                if (known && names.includes(known)) {
                    names.splice(names.indexOf(known), 1);
                    names.unshift(known);
                }
                for (const variant of names) {
                    const backendBody = requestedModel && variant && variant !== requestedModel && isRecord(body)
                        && typeof body.model === 'string'
                        ? { ...body, model: variant }
                        : body;
                    const attemptStarted = Date.now();
                    try {
                        const answer = await callBackend(backend, path, {
                            method, body: backendBody, rawBody, contentType, signal: callSignal, stream,
                            onEvent: onStreamEvent, model: variant || model, raw, headers: extraHeaders,
                        });
                        if (requestedModel && variant) modelStyles.set(styleKey, variant);
                        record.attempts.push({
                            backend: backend.baseURL,
                            model: variant || null,
                            ok: true,
                            durationMs: Date.now() - attemptStarted,
                        });
                        record.response = redactBody(answer);
                        record.durationMs = Date.now() - waitStarted;
                        await writeRecord(record);
                        return answer;
                    } catch (error) {
                        lastError = error;
                        const status = error?.status;
                        announce({ type: 'request.error', backend: backend.baseURL, status: status ?? null, error: error.message });
                        record.attempts.push({
                            backend: backend.baseURL,
                            model: variant || null,
                            ok: false,
                            status: status ?? null,
                            error: error.message,
                            durationMs: Date.now() - attemptStarted,
                        });
                        if (error?.name === 'AbortError' || error?.code === 'ABORTED') throw error;
                        // A host without money is remembered: asking it again only wastes
                        // time, and the next host of the chain takes the request.
                        if (outOfCredit(error)) {
                            brokeHosts.add(backend.baseURL);
                            announce({ type: 'host.broke', backend: backend.baseURL, error: error.message });
                        }
                        // Only a refusal of the model itself asks for another name of it on
                        // this host; any other refusal moves on to the next host.
                        if (!isModelRefusal(error) || variant === names[names.length - 1]) {
                            announce({ type: 'request.fallback', backend: backend.baseURL, status: status ?? null, error: error.message });
                        }
                        if (!isModelRefusal(error)) break;
                    }
                }
                // The next host gets the request: a host without the model, without the key
                // or without the route is a host this request does not use.
            }
        } finally {
            clearInterval(waitTimer);
        }
        record.durationMs = Date.now() - waitStarted;
        record.error = lastError?.message ?? 'No backend answered the request.';
        await writeRecord(record);
        if (!lastError && skippedForRoute && supports === 'responses') {
            // No host of the pool serves `/responses`: the chat route is the other way in, and
            // the caller knows it. The status is the one of a missing route, so the fallback
            // of the client reads it as one.
            throw new ApiError(`No host serves the ${supports} route.`, { code: 'ROUTE_UNSUPPORTED', status: 404 });
        }
        if (!lastError && skippedForBalance) {
            throw new ApiError('No host with balance is available for this request.', {
                code: 'NO_BACKEND',
                details: { broken: [...brokeHosts] },
            });
        }
        throw lastError ?? new ApiError('No backend answered the request.', { code: 'NO_BACKEND' });
    }

    /**
     * Write the record of a call to the log.
     *
     * The log is a witness, not a judge: a broken log must never break a request.
     * @param {object} record the record of the call
     * @returns {Promise<void>}
     * @ai.hint io
     */
    async function writeRecord(record) {
        if (!logger) return;
        try {
            await logger.write(record);
        } catch (error) {
            announce({ type: 'warning', message: `The log of the API was not written: ${error?.message ?? error}` });
        }
    }

    /**
     * The Responses API with a Chat Completions fallback for hosts without the route.
     *
     * A refusal of the **format** of the content (an invalid image, an unsupported media
     * type) is not the end of the work: the request is repeated without the attachments
     * and with the data URLs of the text replaced by notes, and the caller's conversation
     * is cleaned in place so the next turn does not fail the same way.
     * @param {object} params
     * @returns {Promise<object>} the answer in the Responses shape
     * @ai.hint io
     */
    async function responsesCreate(params = {}) {
        try {
            return await responsesCreateOnce(params);
        } catch (error) {
            if (!looksLikeFormatRefusal(error)) throw error;
            const reason = String(error?.message ?? error).slice(0, 500);
            announce({
                type: 'request.format_fallback',
                message: `The provider refused the request format (${reason}); retrying without the images/attachments.`,
            });
            if (Array.isArray(params.input)) {
                const cleaned = sanitizeRequestInput(params.input);
                params.input.splice(0, params.input.length, ...cleaned);
            } else if (typeof params.input === 'string') {
                params.input = sanitizeRequestInput(params.input);
            }
            if (Array.isArray(params.parts)) {
                params.parts = sanitizeRequestInput(params.parts);
            }
            return await responsesCreateOnce(params);
        }
    }

    /**
     * One request of the Responses API (or the chat route) without the format recovery.
     * @param {object} params
     * @returns {Promise<object>}
     * @ai.hint io
     */
    async function responsesCreateOnce({
        model = null, instructions = null, input = null, parts = null, tools = null,
        schema = null, schemaName = 'response', schemaChannel = 'auto', strict = true, effort = null,
        summary = null, mode = null, maxOutputTokens = null, temperature = null, store = false,
        truncation = null, verbosity = null, stream = false, signal: callSignal = null,
        onEvent: callEvent = null, previousResponseId = null, sessionId = null,
        structuredOutputs = null, promptCacheKey = null, toolChoice = null, parallelToolCalls = null,
        includeReasoning = null, kind = 'text',
    } = {}) {
        const wantedModel = resolveModelRef(model ?? config?.model ?? null, config);
        // **The session of the provider.** The caller names it, or the config does: the
        // requests of one run share the id, so the provider groups them. The run of the
        // house has its own id — the id of the session is the id of the conversation, and
        // not the id of a request.
        const session = sessionId ?? config?.sessionId ?? null;
        // **The switch of the strict schema** is the caller's, or the config's: it is not a
        // field of every host, so nobody turns it on by default.
        const wantedStructured = structuredOutputs ?? config?.structuredOutputs ?? null;
        // **The reasoning text of the answer**: RouterAI names it `include_reasoning`. The
        // switch of the caller wins, then the configuration.
        const wantedReasoning = includeReasoning ?? config?.includeReasoning ?? config?.reasoning?.include ?? null;
        // **The choice of the tools** and the parallel calls: the caller's, then the config's.
        const wantedToolChoice = toolChoice ?? config?.toolChoice ?? null;
        const wantedParallel = parallelToolCalls ?? config?.parallelToolCalls ?? null;
        // **The key of the cache of the prompt** is the caller's, or the config's: the cache
        // itself belongs to the host, and the key only steers it.
        const wantedCacheKey = promptCacheKey ?? config?.promptCacheKey ?? null;
        const body = buildResponsesBody({
            model: wantedModel, instructions, input, parts, tools, schema, schemaName, schemaChannel, strict,
            effort, summary, mode, includeReasoning: wantedReasoning, maxOutputTokens, temperature, store,
            truncation, verbosity, stream, previousResponseId, sessionId: session,
            structuredOutputs: wantedStructured, promptCacheKey: wantedCacheKey, toolChoice: wantedToolChoice,
            parallelToolCalls: wantedParallel,
        });

        /** @returns {Promise<object>} the answer of the chat route */
        const askChat = async () => {
            const gaps = chatGaps(body);
            if (gaps.length) {
                announce({ type: 'transport.fallback', reason: `the host has no Responses API; dropped: ${gaps.join(', ')}` });
            }
            let chatBody = withoutRefused('chat', toChatBody(body));
            // A strict gateway may refuse one optional field — by an HTTP 400 or inside a
            // stream / a failed answer (no status). Drop the named field and ask again.
            for (let round = 0; round < 5; round += 1) {
                let answer;
                try {
                    answer = await call(CHAT_PATH, {
                        method: 'POST', body: chatBody, kind, model: wantedModel, signal: callSignal,
                        stream: stream ? 'chat' : false, onEvent: callEvent, supports: 'chat',
                    });
                } catch (chatError) {
                    const { body: stripped, removed } = stripRejectedFields(chatBody, chatError);
                    if (!removed.length) throw chatError;
                    announce({ type: 'request.adjust', removed });
                    rememberRefused('chat', removed);
                    const headers = sessionHeader(chatBody, removed) ?? sessionHeader(body, removed);
                    const retried = await call(CHAT_PATH, {
                        method: 'POST', body: stripped, kind, model: wantedModel, signal: callSignal,
                        stream: stream ? 'chat' : false, onEvent: callEvent, supports: 'chat',
                        headers,
                    });
                    const normalized = normalizeChatResult(retried, { model: wantedModel });
                    const failure = failedErrorOf(normalized);
                    if (!failure) return normalized;
                    const next = stripRejectedFields(stripped, failure);
                    if (!next.removed.length) return normalized;
                    announce({ type: 'request.adjust', removed: next.removed });
                    rememberRefused('chat', next.removed);
                    chatBody = next.body;
                    continue;
                }
                const normalized = normalizeChatResult(answer, { model: wantedModel });
                const failure = failedErrorOf(normalized);
                if (!failure) return normalized;
                const { body: stripped, removed } = stripRejectedFields(chatBody, failure);
                if (!removed.length) return normalized;
                announce({ type: 'request.adjust', removed });
                rememberRefused('chat', removed);
                chatBody = stripped;
            }
            throw new ApiError('The host refused the optional fields of the request.', { code: 'API_ERROR', status: 400 });
        };

        /** @returns {Promise<object>} the answer of the Responses route, with the field recovery */
        const askResponses = async () => {
            let current = withoutRefused('responses', body);
            // A strict gateway may refuse one optional field of the Responses body — by an
            // HTTP 400 ("Unsupported field: request.reasoning") or inside a stream /
            // `response.failed` (no status). The field is optional: drop it and ask again.
            for (let round = 0; round < 5; round += 1) {
                let headers = null;
                let answer;
                try {
                    answer = await call('responses', {
                        method: 'POST', body: current, kind, model: wantedModel, signal: callSignal,
                        stream: stream ? 'responses' : false, onEvent: callEvent, supports: 'responses',
                    });
                } catch (error) {
                    if (responsesRouteUnsupported(error)) throw error;
                    const { body: stripped, removed } = stripRejectedResponsesFields(current, error);
                    if (!removed.length) throw error;
                    announce({ type: 'request.adjust', removed });
                    rememberRefused('responses', removed);
                    headers = sessionHeader(current, removed);
                    current = stripped;
                }
                if (!answer) {
                    // The refusal came as HTTP 400: ask again with the dropped field.
                    try {
                        answer = await call('responses', {
                            method: 'POST', body: current, kind, model: wantedModel, signal: callSignal,
                            stream: stream ? 'responses' : false, onEvent: callEvent, supports: 'responses',
                            headers,
                        });
                    } catch (error) {
                        if (responsesRouteUnsupported(error)) throw error;
                        const { body: stripped, removed } = stripRejectedResponsesFields(current, error);
                        if (!removed.length) throw error;
                        announce({ type: 'request.adjust', removed });
                        rememberRefused('responses', removed);
                        current = stripped;
                        continue;
                    }
                }
                const failure = failedErrorOf(answer);
                if (!failure) return answer;
                const { body: stripped, removed } = stripRejectedResponsesFields(current, failure);
                if (!removed.length) return answer;
                announce({ type: 'request.adjust', removed });
                rememberRefused('responses', removed);
                current = stripped;
            }
            throw new ApiError('The host refused the optional fields of the request.', { code: 'API_ERROR', status: 400 });
        };

        // **The chat route first where the gateway returns the reasoning only there.**
        // The DeepSeek models of RouterAI answer `/chat/completions` with
        // `message.reasoning` / `delta.reasoning` when `include_reasoning: true`, and the
        // responses route does not return the chain of thought. The profile of the model
        // names the route (`preferChat`); a host without the chat route falls back to
        // the responses one as usual.
        if (getModelProfile(wantedModel, config).preferChat === true) {
            try {
                return await askChat();
            } catch (error) {
                const status = Number(error?.status ?? 0);
                const final = error?.name === 'AbortError' || error?.code === 'ABORTED'
                    || status === 401 || status === 403 || outOfCredit(error);
                if (final) throw error;
                announce({ type: 'transport.fallback', reason: 'the chat route failed; trying the responses route' });
            }
        }

        try {
            return await askResponses();
        } catch (error) {
            if (error?.name === 'AbortError' || error?.code === 'ABORTED') throw error;
            if (!responsesRouteUnsupported(error)) throw error;
            return await askChat();
        }
    }

    return {
        /**
         * The Responses API.
         *
         * `kind` names the pool of the request: `text` is the house, `completion` is the
         * pool of the tab-completion (`completionBackends` of the config).
         */
        responses: {
            create: responsesCreate,
        },

        /**
         * The Chat Completions API, for hosts that serve only that route.
         */
        chat: {
            /**
             * @param {{ model?: string|null, messages?: object[], stream?: boolean, signal?: AbortSignal|null, onEvent?: Function|null }} params
             * @returns {Promise<object>}
             */
            async create({ model = null, messages = [], stream = false, signal: callSignal = null, onEvent: callEvent = null } = {}) {
                const body = { model: resolveModelRef(model ?? config?.model ?? null, config), messages };
                const answer = await call(CHAT_PATH, {
                    method: 'POST', body, kind: 'text', model: body.model, signal: callSignal,
                    stream: stream ? 'chat' : false, onEvent: callEvent, supports: 'chat',
                });
                return normalizeChatResult(answer, { model: body.model });
            },
        },

        /**
         * The Decisions API: probabilities for noul, choice and score questions.
         */
        decisions: {
            /**
             * @param {object} body the body of the request
             * @param {{ signal?: AbortSignal|null, model?: string|null }} [options]
             * @returns {Promise<object>}
             */
            async create(body, { signal: callSignal = null, model = null } = {}) {
                return call(DECISIONS_PATH, {
                    method: 'POST', body, kind: 'text', model: model ?? body?.model ?? null,
                    signal: callSignal, supports: 'decisions',
                });
            },
        },

        /**
         * The models route, for diagnostics.
         */
        models: {
            /**
             * @param {{ signal?: AbortSignal|null }} [params]
             * @returns {Promise<object>}
             */
            async list({ signal: callSignal = null } = {}) {
                return call('models', { method: 'GET', kind: 'text', signal: callSignal });
            },
        },

        /**
         * The backends of one route kind as sticky channels.
         *
         * A channel talks to one host and never rotates, which is what an asynchronous task
         * needs: the task id belongs to the host that created it, so the task is polled there.
         * @param {'text'} kind
         * @param {string|null} model the model the request names; a per-model list wins
         * @returns {Array<{ label: string, baseURL: string, call: Function }>}
         */
        channels(kind = 'text', model = null) {
            return resolveBackends(config, { kind, model, env })
                .filter((backend) => !brokeHosts.has(backend.baseURL))
                .map((backend) => ({
                    label: backend.baseURL,
                    baseURL: backend.baseURL,
                    call: (path, options = {}) => callBackend(backend, path, options),
                }));
        },

        /**
         * The backends in use, for diagnostics and dry runs.
         * @returns {Array<{ baseURL: string, apiKey: string|null, supports: object }>}
         */
        backends({ kind = 'text', model = null } = {}) {
            return resolveBackends(config, { kind, model, env });
        },

        /**
         * Close the transport. The global fetch keeps no socket of ours, so there is nothing
         * to release — the method exists for the callers that expect it.
         * @returns {void}
         * @ai.hint io
         */
        close() {
            transport.close?.();
        },
    };
}

/**
 * The transport of the sockets: it is created lazily, because the packages that speak
 * through the global `fetch` never load it.
 * @param {{ idleTimeoutMs?: number, connectTimeoutMs?: number }} options
 * @returns {Promise<object>}
 * @ai.hint io
 */
async function createHttpTransport({ idleTimeoutMs = 120_000, connectTimeoutMs = 30_000 } = {}) {
    const { createHttp } = await import('./http.js');
    return createHttp({ idleTimeoutMs, connectTimeoutMs, ApiError });
}
