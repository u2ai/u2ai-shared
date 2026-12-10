/**
 * @file src/openai/fetch.js
 * @module openai/fetch
 * @purpose The transport of the global `fetch`: one request, a deadline that guards the
 *          **gaps** of a stream, and the cancel of the caller.
 *
 *   The house has two transports and both of them are here:
 *
 *   - `createTransport` — the global `fetch` of Node. It keeps the connection pool of Node
 *     itself, which is exactly what a long-lived service wants: no sockets of our own to
 *     leak when the server stops. The deadline guards the gaps of the stream, not the whole
 *     answer: a reasoning model thinks for minutes and streams for minutes, and the answer
 *     that is killed in the middle is worse than the answer that is slow;
 *   - `createHttp` (`openai/http`) — the sockets of Node, for the hosts that need an
 *     explicit idle timeout.
 *
 *   **The error of the API belongs to the package.** The transport is the same everywhere,
 *   but the class of the failure is the class of the package — so the caller passes it.
 *
 * @depends openai/errors
 * @usedBy openai/client
 * @exports createTransport
 * @ai.tags openai, fetch
 * @ai.hint io
 */

import { ApiError } from './errors.js';

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * The body of the answer, guarded by the deadline.
 *
 * The deadline of a request is the time to the **first** piece of the answer and the
 * biggest **gap** between two pieces — not the time of the whole answer.
 *
 * @param {AsyncIterable<Uint8Array>|null} body the body of the answer
 * @param {Function} arm the arm of the deadline
 * @param {Function} finish the end of the request: the timer and the listener go away
 * @param {Function} classify the classifier of the failure of the stream
 * @returns {AsyncIterable<Uint8Array>|null}
 * @ai.hint io
 */
function guardedBody(body, arm, finish, classify) {
    if (!body) {
        return body;
    }
    return (async function* guarded() {
        try {
            for await (const chunk of body) {
                // The stream lives: the deadline moves to the next piece.
                arm();
                yield chunk;
            }
        } catch (error) {
            // The failure of the stream is the failure of the request: it must be told
            // apart from the failure of the network.
            throw classify(error);
        } finally {
            finish();
        }
    })();
}

/**
 * The transport of the package: a thin layer over the global `fetch`.
 *
 * The global fetch keeps the connection pool of Node itself, which is exactly what a
 * long-lived service wants: no sockets of our own to leak when the server stops.
 * @param {{ timeoutMs?: number, ApiError?: Function }} [options]
 * @returns {{ request: Function, close: Function }}
 * @exports
 */
export function createTransport({ timeoutMs = DEFAULT_TIMEOUT_MS, ApiError: ErrorClass = ApiError } = {}) {
    return {
        /**
         * Send one request.
         * @param {{ url: URL|string, method?: string, headers?: object, body?: string|Buffer|Uint8Array, signal?: AbortSignal|null }} options
         * @returns {Promise<{ status: number, headers: object, body: AsyncIterable<Uint8Array>|null }>}
         * @ai.hint io
         */
        async request({ url, method = 'POST', headers = {}, body = null, signal = null }) {
            if (signal?.aborted) {
                throw new ErrorClass('The request was aborted.', { code: 'ABORTED' });
            }
            // The deadline is ours: the signal of the caller and the timer of the gap
            // both stop the request, and the signal of the caller is never touched.
            const controller = new AbortController();
            const onAbort = () => controller.abort(signal?.reason);
            signal?.addEventListener('abort', onAbort, { once: true });
            let timedOut = false;
            let timer = null;
            const arm = () => {
                if (timer) {
                    clearTimeout(timer);
                }
                timer = setTimeout(() => {
                    timedOut = true;
                    controller.abort();
                }, timeoutMs);
                // The timer of the request must not keep the process alive.
                timer.unref?.();
            };
            const finish = () => {
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                signal?.removeEventListener('abort', onAbort);
            };
            // The failure of the request: the cancel of the caller, the silence of the
            // stream and the failure of the network are told apart.
            const classify = (error) => {
                if (signal?.aborted) {
                    return new ErrorClass('The request was aborted.', { code: 'ABORTED', cause: error });
                }
                if (timedOut) {
                    return new ErrorClass(`The request was silent for more than ${timeoutMs} ms.`, {
                        code: 'TIMEOUT', retryable: true, cause: error,
                    });
                }
                if (error instanceof ErrorClass) {
                    return error;
                }
                return new ErrorClass(`Network error: ${error.message}`, {
                    code: 'NETWORK_ERROR', retryable: true, cause: error,
                });
            };
            arm();
            let response;
            try {
                response = await fetch(url, {
                    method,
                    headers,
                    body: body ?? undefined,
                    signal: controller.signal,
                    redirect: 'follow',
                });
            } catch (error) {
                finish();
                if (signal?.aborted) {
                    throw new ErrorClass('The request was aborted.', { code: 'ABORTED', cause: error });
                }
                if (timedOut || error?.name === 'TimeoutError') {
                    throw new ErrorClass(`The request was silent for more than ${timeoutMs} ms.`, {
                        code: 'TIMEOUT', retryable: true, cause: error,
                    });
                }
                throw new ErrorClass(`Network error: ${error.message}`, {
                    code: 'NETWORK_ERROR', retryable: true, cause: error,
                });
            }
            const plain = {};
            for (const [name, value] of response.headers) plain[name] = value;
            // The headers came: the deadline now guards the **gaps** of the stream, and
            // the answer of the model may be as long as it wants.
            return { status: response.status, headers: plain, body: guardedBody(response.body, arm, finish, classify) };
        },

        /**
         * Close the transport. The global `fetch` keeps no socket of ours, so there is
         * nothing to release — the method exists for the callers that expect it.
         * @returns {void}
         * @ai.hint io
         */
        close() {},
    };
}
