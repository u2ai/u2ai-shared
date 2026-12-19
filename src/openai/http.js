/**
 * @file src/openai/http.js
 * @module openai/http
 * @purpose The layer of the HTTP: the socket transport with an explicit idle timeout, the
 *          pure helpers of the request (the base URL, the headers, the delay of the retry),
 *          the error of the API and the reader of a body with a cap.
 *
 *   Two things live here, and they live together on purpose:
 *
 *   - **the transport** — `createHttp` drives the sockets of Node directly, because the
 *     bundled `fetch` of Node applies a hidden ~5 minute body timeout and exposes no public
 *     way to tune it without the undici package. A long reasoning run can be silent for
 *     longer than that, so the sockets get an explicit idle timeout;
 *   - **the rules** — the base URL, the headers, the delay of the retry and the error of the
 *     API. These are the same in every package of the house, and they used to be written
 *     out four times.
 *
 *   **The error of the API belongs to the package.** The transport is the same everywhere,
 *   but the class of the failure is the class of the package — so the caller passes it.
 *
 * @depends node:http, node:https, openai/errors
 * @usedBy openai/client
 * @exports createHttp, readBody, transientNetwork, ApiError, isAbortError, normalizeBaseURL,
 *          normalizeHeaders, retryDelayMs, apiErrorFrom
 * @ai.tags http
 * @ai.hint io
 */

import http from 'node:http';
import https from 'node:https';
import { ApiError, isAbortError } from './errors.js';

/** Socket errors that mean "try again", not "this host is broken". */
const TRANSIENT_NETWORK = new Set([
    'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
    'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ENETRESET', 'ECONNABORTED', 'EHOSTDOWN',
]);

/** Headers the client sets itself; a backend header must not replace them. */
const RESERVED_HEADERS = new Set(['authorization', 'content-type', 'accept', 'x-client-request-id']);

/** RFC 7230 token characters for header names. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const textOf = (value) => (typeof value === 'string' ? value : '');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * True when the socket error is a timeout or a route change, not a permanent refusal.
 * @param {{ code?: string, message?: string }} error
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function transientNetwork(error) {
    if (TRANSIENT_NETWORK.has(error?.code)) return true;
    return /network changed|ENETRESET|EAI_AGAIN|ETIMEDOUT|ECONNRESET/i.test(String(error?.message ?? ''));
}

/**
 * Normalize a base URL and require a path that ends with `/`.
 * @param {string} value
 * @returns {URL}
 * @exports
 * @ai.hint pure
 */
export function normalizeBaseURL(value) {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) {
        throw new TypeError('The base URL must not contain credentials, a query or a fragment.');
    }
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url;
}

/**
 * Stringify and check per-backend headers. Reserved names are ignored: auth and content
 * headers belong to the client.
 * @param {object|null|undefined} headers
 * @returns {Record<string, string>}
 * @exports
 * @ai.hint pure
 */
export function normalizeHeaders(headers) {
    if (!isRecord(headers)) return {};
    const out = {};
    for (const [name, value] of Object.entries(headers)) {
        if (!HEADER_NAME.test(name) || RESERVED_HEADERS.has(name.toLowerCase()) || value == null) continue;
        const text = String(value);
        if (/[\r\n]/.test(text)) throw new TypeError(`Header ${name} contains a line break.`);
        out[name] = text;
    }
    return out;
}

/**
 * Delay before a retry. A positive Retry-After wins, capped at 60 seconds; otherwise backoff
 * with jitter. HTTP 429 waits at least 3 seconds so a repeat does not look like a burst.
 * @param {number} attempt
 * @param {string|number|null} retryAfter
 * @param {number|null} [status]
 * @returns {number}
 * @exports
 * @ai.hint pure
 */
export function retryDelayMs(attempt, retryAfter, status = null) {
    const header = Number(retryAfter);
    const fromHeader = Number.isFinite(header) && header > 0 ? Math.min(header * 1000, 60_000) : 0;
    const backoff = Math.min(500 * 2 ** attempt + Math.random() * 250, 20_000);
    const delay = Math.max(fromHeader, backoff);
    if (status === 429) return Math.max(delay, 3000);
    return fromHeader > 0 ? fromHeader : backoff;
}

/**
 * Build an ApiError out of a failed answer.
 *
 * Some gateways answer with a `detail` instead of a `message`: the reason has to be read
 * from there too, or the refusal of the host looks like a refusal with no reason.
 * @param {{ status: number, headers?: object, text?: string, clientRequestId?: string|null }} res
 * @param {Set<number>} retryableStatus
 * @returns {ApiError}
 * @exports
 * @ai.hint pure
 */
export function apiErrorFrom(res, retryableStatus) {
    const headers = res.headers ?? {};
    const text = textOf(res.text).trim();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    const err = isRecord(parsed) ? (parsed.error ?? parsed) : null;
    const details = isRecord(err) ? err : {};
    const fromBody = typeof err === 'string' ? err : textOf(details.message);
    // Some gateways answer with a `detail` instead of a `message`: the reason has to be read.
    const detail = textOf(details.detail);
    const reason = fromBody || detail;
    const message = (reason || text).slice(0, 2000) || `HTTP ${res.status}`;
    return new ApiError(message, {
        code: 'API_ERROR',
        status: res.status,
        requestId: headers['x-request-id'] ?? null,
        clientRequestId: res.clientRequestId ?? null,
        retryAfter: headers['retry-after'] ?? null,
        apiCode: details.code ?? null,
        apiType: details.type ?? null,
        param: details.param ?? null,
        retryable: retryableStatus.has(res.status),
    });
}

/**
 * Minimal HTTP transport on node:http(s).
 *
 * Why not global fetch: Node's bundled undici applies a hidden ~5 minute body timeout
 * and exposes no public way to tune it without the undici package. Long reasoning runs
 * can be silent for longer than that, so we drive sockets directly and apply an explicit
 * idle timeout.
 *
 * `request()` resolves as soon as response headers arrive. `body` is an async iterable
 * of Buffers; our own timeout / abort errors are rethrown from the iterator.
 *
 * **The error of the API belongs to the package.** The transport is the same everywhere,
 * but the class of the failure is the class of the package — so the caller passes it.
 *
 * @param {{ connectTimeoutMs?: number, idleTimeoutMs?: number, keepAlive?: boolean,
 *   userAgent?: string, ApiError?: Function }} [options]
 * @returns {{ request: Function, close: Function }}
 * @exports
 */
export function createHttp({
    connectTimeoutMs = 30_000, idleTimeoutMs = 600_000, keepAlive = true,
    userAgent = 'u2ai/0.3 (node)',
    ApiError: ErrorClass = ApiError,
} = {}) {
    const agents = {
        'https:': new https.Agent({ keepAlive, maxSockets: 8 }),
        'http:': new http.Agent({ keepAlive, maxSockets: 8 }),
    };

    /**
     * `https` for normal hosts. `http` only for localhost.
     * @param {URL} url
     * @returns {typeof import('node:http')|typeof import('node:https')}
     * @ai.hint pure
     */
    function moduleFor(url) {
        if (url.protocol === 'https:') return https;
        if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return http;
        throw new TypeError('Only HTTPS addresses are allowed (HTTP is for localhost only).');
    }

    /**
     * Send one request and resolve when response headers arrive. The body is an async iterable.
     * @param {{ url: URL|string, method?: string, headers?: object, body?: string|Buffer, signal?: AbortSignal, idleTimeout?: number }} options
     * @returns {Promise<{ status: number, headers: object, body: AsyncGenerator<Buffer>, destroy: () => void }>}
     * @ai.hint io
     */
    function request({ url, method = 'GET', headers = {}, body, signal, idleTimeout = idleTimeoutMs }) {
        const target = url instanceof URL ? url : new URL(url);
        const transport = moduleFor(target);
        signal?.throwIfAborted();
        return new Promise((resolve, reject) => {
            let settled = false;
            let failure = null;
            const req = transport.request(target, {
                method,
                agent: agents[target.protocol],
                headers: {
                    'User-Agent': userAgent,
                    Accept: 'application/json',
                    ...headers,
                    ...(body !== undefined ? { 'Content-Length': Buffer.byteLength(body) } : {}),
                },
            });
            /**
             * Record the first failure, destroy the request, and reject if headers have not arrived.
             *
             * The request is destroyed **without** an error: the failure is delivered through
             * the promise and the iterator. `req.destroy(error)` from inside the error handler
             * would emit `error` a second time, with no listener left — an uncaught exception
             * that killed the whole process on a broken socket.
             * @param {Error} error
             * @returns {void}
             * @ai.hint io
             */
            const fail = (error) => {
                failure ??= error;
                if (!req.destroyed) req.destroy();
                if (!settled) { settled = true; cleanup(); reject(failure); }
            };
            /**
             * Turn the abort signal into the first failure.
             * @returns {void}
             * @ai.hint io
             */
            const onAbort = () => fail(signal.reason instanceof Error ? signal.reason
                : new ErrorClass('Request cancelled.', { code: 'ABORTED' }));
            const connectTimer = setTimeout(() => fail(new ErrorClass(
                `Could not connect to ${target.host} within ${connectTimeoutMs} ms.`,
                { code: 'CONNECT_TIMEOUT', retryable: true })), connectTimeoutMs);
            /**
             * Clear the connect timer and drop the abort listener.
             * @returns {void}
             * @ai.hint io
             */
            function cleanup() {
                clearTimeout(connectTimer);
                signal?.removeEventListener('abort', onAbort);
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            req.setTimeout(idleTimeout, () => fail(new ErrorClass(
                `No data from the server for ${Math.round(idleTimeout / 1000)} s.`, { code: 'TIMEOUT', retryable: true })));
            req.once('socket', (socket) => {
                if (socket.connecting) socket.once('connect', () => clearTimeout(connectTimer));
                else clearTimeout(connectTimer);
            });
            // `on` and not `once`: a destroyed request may report its error more than once
            // (a socket hang-up followed by the destroy of the request), and an `error` event
            // without a listener is an uncaught exception.
            req.on('error', (error) => {
                if (failure) return; // Our own timeout / abort was already reported.
                fail(new ErrorClass(`Network error: ${error.message}`,
                    { code: 'NETWORK_ERROR', retryable: transientNetwork(error), cause: error }));
            });
            req.once('response', (res) => {
                clearTimeout(connectTimer);
                settled = true;
                res.once('error', () => { /* surfaced via the async iterator below */ });
                /**
                 * Yield response chunks. A short body or a later socket error becomes an ApiError.
                 * @returns {AsyncGenerator<Buffer>}
                 * @ai.hint io
                 */
                async function* iterate() {
                    try {
                        for await (const chunk of res) yield chunk;
                        if (!res.complete) throw failure ?? new ErrorClass('Connection closed before the end of the response.',
                            { code: 'NETWORK_ERROR', retryable: true });
                    } catch (error) {
                        throw failure ?? (error instanceof ErrorClass ? error
                            : new ErrorClass(`Error reading the response: ${error.message}`,
                                { code: 'NETWORK_ERROR', retryable: transientNetwork(error), cause: error }));
                    } finally {
                        signal?.removeEventListener('abort', onAbort);
                    }
                }
                resolve({
                    status: res.statusCode, headers: res.headers, body: iterate(),
                    destroy: () => { req.destroy(); res.destroy(); signal?.removeEventListener('abort', onAbort); },
                });
            });
            if (body !== undefined) req.write(body);
            req.end();
        });
    }

    /**
     * Destroy the keep-alive agents.
     * @returns {void}
     * @ai.hint io
     */
    function close() {
        for (const agent of Object.values(agents)) agent.destroy();
    }

    return { request, close };
}

/**
 * Read a whole body with a byte cap.
 *
 * The body may be an iterable of Buffers (the socket transport) or of `Uint8Array` (the
 * global `fetch`): both are read the same way.
 * @param {AsyncIterable<Buffer|Uint8Array>|null} body
 * @param {number} maxBytes
 * @param {{ truncate?: boolean }} [options]
 * @returns {Promise<Buffer>}
 * @exports
 * @ai.hint io
 */
export async function readBody(body, maxBytes, { truncate = false } = {}) {
    if (!body) return Buffer.alloc(0);
    const chunks = [];
    let total = 0;
    for await (const chunk of body) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (total + bytes.length > maxBytes) {
            if (!truncate) throw new ApiError(`The answer is larger than ${maxBytes} bytes.`, { code: 'RESPONSE_LIMIT' });
            chunks.push(bytes.subarray(0, Math.max(0, maxBytes - total)));
            total = maxBytes;
            break;
        }
        chunks.push(bytes);
        total += bytes.length;
    }
    return Buffer.concat(chunks, total);
}

export { ApiError, isAbortError };
