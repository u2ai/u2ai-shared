/**
 * @file src/openai/errors.js
 * @module openai/errors
 * @purpose The error of the API and the helpers that read a refusal out of an answer.
 *
 *   The error of a host is the same everywhere in the house: it carries the status, the
 *   ids of the request and the metadata of the retry, and it knows how to be written into
 *   a log without the body of the answer and without the prompt.
 *
 *   **The class of the failure belongs to the package.** The transport is the same
 *   everywhere, but the class of the failure is the class of the package — so the caller
 *   passes it. A module that needs to raise an error of its own takes the class as an
 *   argument, and a module that has no class of its own uses the one of the house.
 *
 * @depends none
 * @usedBy openai/client, openai/responses, openai/chat, openai/sse, openai/http
 * @exports ApiError, isAbortError, bodyStatus, outOfCredit, isModelRefusal
 * @ai.tags openai, errors
 * @ai.hint pure
 */

/** Error raised for any failure while talking to the API. */
export class ApiError extends Error {
    /**
     * Copy status, request ids and retry metadata onto the error. The response body
     * is kept only when it is passed in.
     * @param {string} message
     * @param {object} [options]
     * @returns {void}
     * @ai.hint pure
     */
    constructor(message, {
        code = 'API_ERROR', status = null, requestId = null, clientRequestId = null, responseId = null,
        retryAfter = null, apiCode = null, apiType = null, param = null, retryable = false, cause, details = null,
    } = {}) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = 'ApiError';
        Object.assign(this, {
            code, status, requestId, clientRequestId, responseId, retryAfter,
            apiCode, apiType, param, retryable, details,
        });
    }

    /** Response bodies and prompts are deliberately excluded from the log representation. */
    toJSON() {
        return {
            name: this.name, code: this.code, message: this.message, status: this.status,
            requestId: this.requestId, clientRequestId: this.clientRequestId, responseId: this.responseId,
            retryAfter: this.retryAfter, apiCode: this.apiCode, apiType: this.apiType, param: this.param,
            retryable: this.retryable,
        };
    }
}

/**
 * True for an AbortError, ABORT_ERR, or a cancelled request.
 * @param {*} error
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export const isAbortError = (error) =>
    error?.name === 'AbortError' || error?.code === 'ABORT_ERR';

/**
 * The status a gateway put into the body of an answer instead of the status line.
 *
 * Some gateways answer `200 OK` and carry the refusal in the body: `{"error":{"code":402,
 * "message":"Spend cap exceeded"}}`. The status of the HTTP line says nothing there, so the
 * code of the body is read as the status of the refusal — otherwise a host without money
 * would look like a host that answered.
 *
 * Only a numeric code counts, and only from the places a gateway really puts it: the `code`
 * of the error object, the `status` of the error object, or the `code` of the body itself.
 * @param {unknown} answer the parsed body of the answer
 * @returns {number|null} the status, or null when the body names none
 * @exports
 * @ai.hint pure
 */
export function bodyStatus(answer) {
    if (!answer || typeof answer !== 'object') return null;
    const error = answer.error;
    const payload = error && typeof error === 'object' ? error : null;
    const candidates = [
        payload?.code,
        payload?.status,
        answer.code,
        answer.status,
    ];
    for (const candidate of candidates) {
        const value = typeof candidate === 'string' ? Number(candidate.trim()) : candidate;
        if (Number.isInteger(value) && value >= 100 && value <= 599) return value;
    }
    return null;
}

/**
 * Whether the error refuses the model itself (missing, unknown, not allowed for the key).
 *
 * The gateways name the same refusal in different words: the code and the field are the
 * strongest sign (`model_not_found`, `param: "model"`), but a gateway may only give the
 * text — in English or in Russian ("Запрошенная модель не найдена").
 * @param {Error & { status?: number, code?: string, apiCode?: string, param?: string }} error
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isModelRefusal(error) {
    if (!error) return false;
    if (error?.param === 'model') return true;
    const apiCode = String(error?.apiCode ?? '');
    const code = String(error?.code ?? '');
    const message = String(error?.message ?? '');
    const details = `${apiCode} ${code} ${message}`;
    if (/model_not_found|model_not_available|invalid_model|unknown_model|model_unavailable|unsupported_model/i.test(details)) {
        return true;
    }
    if (/model[^.]{0,80}(?:is\s+not\s+allowed|not\s+allowed\s+for|does\s+not\s+exist|not\s+found|unavailable|unknown|not\s+available|not\s+supported|is\s+unavailable)/i.test(details)) {
        return true;
    }
    if (/(?:модел\S*|неизвестн\S*|неподдержива\S*)\s*[^.]{0,80}(?:не\s+найден|не\s+существ|недоступ|не\s+поддерж|неизвест|не\s+разреш|не\s+обслуж)/i.test(message)) {
        return true;
    }
    if (/не\s+найден\S*\s+модел/i.test(message)) return true;
    return false;
}

/**
 * Did the host refuse because it has no money left?
 *
 * A host that is out of credit says so in its own words: a 402, an `insufficient_quota` code or
 * a plain "Insufficient balance". Such a host serves nothing, so the run remembers it and goes
 * to the next one instead of paying for the same refusal again.
 * @param {object} error the error of the call
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function outOfCredit(error) {
    const status = Number(error?.status ?? 0);
    if (status === 402) return true;
    const code = String(error?.apiCode ?? '').toLowerCase();
    if (code === 'insufficient_quota' || code === 'billing_hard_limit_reached') return true;
    return /insufficient\s+(?:balance|funds?|credits?|quota|money)|insufficient[_ ]quota|no\s+balance|not\s+enough\s+(?:money|credit|balance|funds)|quota\s+(?:is\s+)?exceeded|payment\s+required|out\s+of\s+(?:credit|balance|funds|money)|balance\s+is\s+(?:empty|zero|low)|не\s+достаточно\s+(?:средств|денег|баланса)|недостаточно\s+(?:средств|денег|баланса)|баланс\s+[^.]{0,40}(?:нул|пуст|законч|исчерпан)/i
        .test(String(error?.message ?? ''));
}
