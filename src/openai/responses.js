/**
 * @file src/openai/responses.js
 * @module openai/responses
 * @purpose Build Responses API request bodies, parse their answers, and reduce the events of
 *          a streamed answer.
 *
 *   The builder is the only place that knows the wire names, so the roles speak in domain
 *   terms (instructions, a text prompt, attached pictures, a JSON schema) and the transport
 *   stays replaceable.
 *
 *   The picture is the reason this module exists in the house: the model answers about a
 *   picture, and the picture travels in the request as itself — a data URL in the part of
 *   the image, not a wall of characters in the text.
 *
 *   The data URLs of the text go through the rule of the house (`media/data-urls`): they
 *   are cut out of the text and put into the request as what they are — a picture as a
 *   picture, a document as a document, a file as a file.
 *
 * @depends openai/errors, media/data-urls
 * @usedBy openai/client, roles/index, agent/autocomplete
 * @exports buildResponsesBody, parseResponse, extractToolCalls, imagePart, textPart, functionTool,
 *          parseJsonText, createStreamReducer, outputText, refusalText, normalizeUsage, reasoningOf
 * @ai.tags responses
 * @ai.hint pure
 */

import { ApiError } from './errors.js';
import { MAX_ASSET_BYTES, assetPart, scrubDataUrls, scrubItems } from '../media/data-urls.js';
import { parseData } from '../formats/formats.js';
import { formatHint } from '../formats/model-format.js';
import JSON5 from 'json5';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' ? value : '');

/**
 * A text input part.
 * @param {string} text
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function textPart(text) {
    return { type: 'input_text', text: String(text ?? '') };
}

/**
 * An image input part from raw bytes: the API takes a data URL, not a file.
 * @param {Buffer|Uint8Array} bytes
 * @param {string} mime image mime type
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function imagePart(bytes, mime = 'image/png') {
    const data = Buffer.isBuffer(bytes) ? bytes.toString('base64') : Buffer.from(bytes).toString('base64');
    return { type: 'input_image', image_url: `data:${mime};base64,${data}` };
}

/**
 * A function tool definition in the Responses shape.
 * @param {string} name
 * @param {string} description
 * @param {object} parameters JSON schema of the arguments
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function functionTool(name, description, parameters) {
    return {
        type: 'function',
        name,
        description,
        parameters: isRecord(parameters) ? parameters : { type: 'object', properties: {} },
    };
}

/**
 * Build the body of a Responses API request.
 *
 * The builder is the only place that knows the wire names, so the roles speak in domain terms
 * (instructions, a text prompt, attached images, a JSON schema) and the transport stays
 * replaceable.
 * @param {object} params
 * @param {string} params.model model id
 * @param {string|null} [params.instructions] system instructions of the role
 * @param {string|object[]|null} [params.input] user text or ready input items
 * @param {object[]} [params.parts] extra input parts (images) for the user message
 * @param {object[]} [params.tools] function tools
 * @param {object|null} [params.schema] JSON schema the answer must follow
 * @param {string} [params.schemaName] name of the schema tool
 * @param {'auto'|'tool'|'format'|'both'} [params.schemaChannel] where the schema is put:
 *   `tool` makes it a function the model calls, `format` makes it a `text.format`
 *   rule, `both` puts it in the two channels at once, `auto` picks `tool` when the role
 *   has other tools and `format` otherwise.
 * @param {boolean} [params.strict] the strictness of the schema
 * @param {string|null} [params.outputFormat] the format the answer of the model is in:
 *   `json`, `json5`, `json6`, `jsox`, `toon` or `yaml`. Without it the answer goes as JSON:
 *   the format of the answer is part of the contract of the role, and it cannot be changed
 *   in silence.
 * @param {object|null} [params.text] the rule of the text of the answer, ready-made: the
 *   `text.format` of the request. It is the door of the house for the answers that come
 *   as text and are pinned to a shape.
 * @param {string|null} [params.effort] reasoning effort
 * @param {string|null} [params.summary] reasoning summary mode
 * @param {string|null} [params.mode] gateway reasoning mode
 * @param {boolean|null} [params.includeReasoning] the gateway switch of the reasoning text
 *   of the answer: RouterAI and OpenRouter name it `include_reasoning`. It is not a field
 *   of every host, so it travels only when the caller asks for it; a host that refuses it
 *   by name loses the field and the call is repeated once.
 * @param {number|null} [params.maxOutputTokens]
 * @param {number|null} [params.temperature]
 * @param {boolean} [params.store] send `store: true`
 * @param {string|null} [params.truncation]
 * @param {boolean} [params.stream]
 * @param {string|null} [params.previousResponseId]
 * @param {string|null} [params.sessionId] the id of the session of the provider: the requests
 *   of one dialog share it, so the provider groups them.
 * @param {boolean|null} [params.structuredOutputs] the provider switch of the strict JSON
 *   schema: some gateways (RouterAI among them) name it so next to the schema itself.
 * @param {string|null} [params.promptCacheKey] the key of the cache of the prompt: a host
 *   that caches the prompt uses it to route the equal prompts of different callers to one
 *   cache. It is **not** a field of every host — RouterAI does not name it — so it travels
 *   only when the caller asks for it.
 * @param {string|null} [params.toolChoice]
 * @param {boolean|null} [params.parallelToolCalls]
 * @returns {object} the request body
 * @exports
 * @ai.hint pure
 */
export function buildResponsesBody({
    model,
    instructions = null,
    input = null,
    parts = null,
    tools = null,
    schema = null,
    schemaName = 'response',
    schemaChannel = 'auto',
    strict = true,
    outputFormat = null,
    text = null,
    effort = null,
    summary = null,
    mode = null,
    includeReasoning = null,
    maxOutputTokens = null,
    temperature = null,
    store = false,
    truncation = null,
    verbosity = null,
    stream = false,
    previousResponseId = null,
    sessionId = null,
    structuredOutputs = null,
    promptCacheKey = null,
    toolChoice = null,
    parallelToolCalls = null,
} = {}) {
    const body = { model };
    // The instructions are text: a data URL in them is cut out and replaced with a note.
    const clean = scrubDataUrls(textOf(instructions));
    if (clean.text.trim()) body.instructions = clean.text;
    if (previousResponseId) body.previous_response_id = previousResponseId;
    // **The session of the provider.** Not every API has one: the OpenAI Responses API
    // names `previous_response_id` (one answer carries the next), and RouterAI names
    // `session_id` — an id that **groups** the requests of one dialog or one agent workflow
    // (up to 256 characters, and it may also travel as the header `X-Session-Id`). The two
    // are not the same thing and do not replace each other: the first continues an answer,
    // the second groups requests. So the house sends what the caller names, and a host that
    // does not know the field refuses it by name — the client drops it and asks again.
    if (typeof sessionId === 'string' && sessionId.trim()) {
        body.session_id = sessionId.trim().slice(0, 256);
    }

    // Input: a ready item list is passed through, text and parts are packed into one user message.
    //
    // The data URLs are cut out of the text of the conversation and put into the request as
    // what they are: a picture goes as a picture, a file goes as a file. The model sees the
    // same thing, and the text does not carry a wall of base64.
    if (Array.isArray(input)) {
        const scrubbed = scrubItems(input, { maxAssetBytes: MAX_ASSET_BYTES });
        body.input = scrubbed.items;
        const assets = scrubbed.assets.map((asset) => assetPart(asset)).filter(Boolean);
        if (assets.length) {
            body.input = [
                ...body.input,
                {
                    role: 'user',
                    content: [
                        textPart('The data of the messages above is attached here: the picture and the files travel as themselves, not as text.'),
                        ...assets,
                    ],
                },
            ];
        }
    } else {
        const content = [];
        const scrubbed = scrubDataUrls(textOf(input), { maxAssetBytes: MAX_ASSET_BYTES });
        if (scrubbed.text.trim()) content.push(textPart(scrubbed.text));
        for (const part of scrubbed.assets.map((asset) => assetPart(asset)).filter(Boolean)) {
            content.push(part);
        }
        for (const part of Array.isArray(parts) ? parts : []) {
            if (!part) continue;
            content.push(part);
        }
        body.input = content.length
            ? [{ role: 'user', content }]
            : [{ role: 'user', content: [{ type: 'input_text', text: '' }] }];
    }

    const toolList = Array.isArray(tools) ? tools.filter((tool) => isRecord(tool)) : [];
    const hasSchema = isRecord(schema);

    // Where the schema travels. The channel names the **rule of the text**:
    //
    // - `tool` — the schema is a function the model calls, and the rule of the text is left
    //   out. A role that has other tools needs this: with a `text.format` rule in place the
    //   model answers straight away with the skeleton of the schema instead of looking at the
    //   picture, and the tools are never called;
    // - `format` — the rule of the text is there, and the schema is not a tool;
    // - `both` — the two doors are open at once: the schema is a tool the model may call,
    //   and the text is pinned to the rule as well. A host that does not know the
    //   `text.format` rule still answers with the call of the tool.
    //
    // `auto` picks `tool` when the role has other tools and `format` otherwise.
    const channel = !hasSchema
        ? 'none'
        : (schemaChannel === 'auto' ? (toolList.length ? 'tool' : 'format') : schemaChannel);

    if (hasSchema && (channel === 'tool' || channel === 'both')) {
        // **The format of the answer is not written into the description of the tool.**
        // The host reads the arguments of the call, and reads them **only as JSON**. Telling
        // the model "write TOON" where the answer goes as a tool call means to break the
        // reading of the answer: the model writes TOON into the arguments, and the host
        // cannot read it.
        //
        // The format of the answer is chosen where the answer goes as **text** — and there
        // the house reads it with the common parser, which understands TOON and JSON5 and
        // YAML alike.
        toolList.push({
            type: 'function',
            name: schemaName,
            description: `Submit the final ${schemaName}. Call this tool exactly once, with the complete answer; do not answer in prose.`,
            parameters: schema,
            strict,
        });
    }
    if (toolList.length) body.tools = toolList;
    if (toolChoice && toolList.length) body.tool_choice = toolChoice;
    if (parallelToolCalls === true) body.parallel_tool_calls = true;

    if (hasSchema && (channel === 'format' || channel === 'both')) {
        body.text = { format: { type: 'json_schema', name: schemaName, schema, strict } };
    }

    // The rule of the text, ready-made: the caller knows the shape of the answer and
    // brings it with it. It is the door of the house for the answers that come as text and
    // are pinned to a shape.
    if (isRecord(text) && !body.text) {
        body.text = { format: text };
    }

    // **The format of the answer, when the answer goes as text.** A role without a schema
    // answers with text, and the text can be put in a profitable format: TOON squeezes a
    // table, JSON5 is read as JSON and costs less. The house reads such an answer with the
    // common parser, which understands every format the house knows.
    //
    // The format is **not** put in when the answer goes as a tool call: the host reads the
    // arguments of the call, and reads them **only as JSON**. Telling the model "write TOON"
    // there means to break the reading of the answer.
    const format = String(outputFormat ?? '').trim().toLowerCase();
    if (format && format !== 'json' && !hasSchema) {
        body.instructions = [body.instructions, formatHint(format)].filter(Boolean).join('\n\n');
        body.text = { ...(body.text ?? {}), format: { type: 'text' } };
    }

    const reasoning = {};
    if (effort) reasoning.effort = effort;
    if (summary) reasoning.summary = summary;
    if (mode && mode !== 'off') reasoning.mode = mode;
    if (Object.keys(reasoning).length) body.reasoning = reasoning;
    // **The reasoning text of the answer.** RouterAI names the switch `include_reasoning`:
    // with it the answer carries the chain of thought of the model where the provider
    // gives it. It is a gateway field, not a field of the OpenAI specification, so it is
    // sent only when the caller asks for it and a strict host may drop it by name.
    if (includeReasoning === true) body.include_reasoning = true;

    if (Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0) body.max_output_tokens = maxOutputTokens;
    if (typeof temperature === 'number') body.temperature = temperature;
    if (typeof verbosity === 'string') body.text = { ...(body.text ?? {}), verbosity };
    if (store) body.store = true;
    if (textOf(truncation)) body.truncation = truncation;
    if (stream) body.stream = true;
    // **The switch of the strict schema.** The schema itself travels as `text.format`, and
    // some gateways want the answer to be told that the schema is strict: RouterAI names
    // this switch `structured_outputs` and lists it among the parameters of the model. It
    // is **not** in the specification of the route, so it is sent only when the caller asks
    // for it, and only where the schema is really in the body — a switch of a strict
    // answer without a schema says nothing.
    //
    // The host that does not know the field refuses it by name, and the client drops it and
    // asks again — so this costs nothing where it is not wanted.
    if (structuredOutputs === true) {
        body.structured_outputs = true;
    }
    // **The key of the cache of the prompt.** The cache itself is the host's: RouterAI
    // caches the prompt on its own and bills the reading and the writing apart, and its
    // specification has no field to steer the cache. The OpenAI API names one —
    // `prompt_cache_key` — and it only raises the chance that the equal prompts of
    // different callers meet in one cache. So the field travels when it is asked for, and
    // a host that does not know it refuses it by name: the client drops it and asks again.
    if (typeof promptCacheKey === 'string' && promptCacheKey.trim()) {
        body.prompt_cache_key = promptCacheKey.trim();
    }
    return body;
}

/**
 * Tool calls of a response, in the shape the role code reads.
 *
 * A call of the Responses API carries **two** ids, and the house needs both:
 *
 * - **`id`** — the id of the *item* (`fc_…`). It is stable from `output_item.added` to
 *   `output_item.done`, so it is the id that ties the beginning of a call to its end.
 * - **`apiCallId`** — the id of the *call* (`call_…`) as the API names it. It is the id
 *   that has to be echoed in the `function_call_output` of the next request.
 * - **`callId`** — the id of the house: the stable one, `id` first. It is what the events
 *   of the house carry, because a call that begins and ends under two names is two calls
 *   for the editor.
 *
 * The two are not the same, and the difference is not cosmetic: `call_id` comes only in
 * the final item of a call, so a run that correlates the events of a call by it never
 * meets the beginning with the end. The round trip with the API still needs it — so the
 * house keeps both and names both.
 *
 * @param {object} raw a Responses API answer
 * @returns {Array<{ id: string|null, callId: string|null, apiCallId: string|null, name: string, arguments: object, raw: string }>}
 * @exports
 * @ai.hint pure
 */
export function extractToolCalls(raw) {
    const out = [];
    // The ответ приходит целиком — с `output`. Но если ответ собрался из потока и
    // `output` в нём нет, вызовы берутся из items'ов: тот же список, но по порядку.
    const source = Array.isArray(raw?.output) && raw.output.length
        ? raw.output
        : (Array.isArray(raw?.items) ? raw.items : []);
    for (const item of source) {
        if (item?.type !== 'function_call') continue;
        const rawArgs = textOf(item.arguments) || '{}';
        // The arguments of a call are read as JSON5: a model writes "almost JSON" — single
        // quotes, a hanging comma, a comment. The strict reading lost the call whole, and
        // the run went empty.
        let args = null;
        let parseError = null;
        try {
            args = JSON5.parse(rawArgs);
            if (!args || typeof args !== 'object' || Array.isArray(args)) {
                parseError = 'arguments must be a JSON object';
                args = null;
            }
        } catch (error) {
            parseError = error?.message ?? 'invalid JSON';
        }
        out.push({
            id: item.id ?? null,
            // The id вызова: **`item.id`** — он стабилен от `output_item.added` до
            // `output_item.done`. A `call_id` приходит только в финальном item, и он
            // другой — так начало и конец вызова не сошлись бы.
            callId: item.id ?? item.call_id ?? null,
            // The id вызова в словах API: его и надо вернуть в `function_call_output`.
            apiCallId: item.call_id ?? item.id ?? null,
            name: textOf(item.name),
            arguments: args,
            parseError,
            raw: rawArgs,
        });
    }
    return out;
}

/**
 * Parse a JSON answer that may be dressed up.
 *
 * A gateway may wrap the answer in a code fence, and a model may add a line of prose before
 * it. The object is still in there: the first `{` and the last `}` frame it.
 *
 * The house is tolerant about the JSON of a model: it reads the six formats it knows, so
 * "almost JSON" — single quotes, a hanging comma, a comment — is not a lost answer.
 * @param {string} text
 * @returns {object|null}
 * @exports
 * @ai.hint pure
 */
export function parseJsonText(text) {
    const source = textOf(text).trim();
    if (!source) return null;
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(source);
    const body = fenced ? fenced[1].trim() : source;
    try {
        const parsed = JSON.parse(body);
        return isRecord(parsed) || Array.isArray(parsed) ? parsed : null;
    } catch {
        // Not the whole text: look for the object inside it.
    }
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start >= 0 && end > start) {
        try {
            const parsed = JSON.parse(body.slice(start, end + 1));
            return isRecord(parsed) ? parsed : null;
        } catch {
            // Not strict JSON either: the house reads the six formats it knows.
        }
    }
    // The format of the answer is not always known: the model may have answered in TOON or in
    // YAML. The common parser of the house reads every format it knows.
    const parsed = parseData(body);
    return parsed.ok && parsed.value ? parsed.value : null;
}

/**
 * Parse a Responses API answer into a stable shape.
 *
 * `text` is the whole answer, `data` is the answer parsed as JSON (null when it is not JSON),
 * `toolCalls` are the function calls the model asked for.
 *
 * When the schema travels as a tool, the answer is the call of that tool: the model returns the
 * object as the arguments of the call, and there is no text to read. `schemaName` names that
 * tool; without it the text of the message is the only source.
 * @param {object} raw
 * @param {{ schemaName?: string|null }} [options]
 * @returns {{ id: string|null, status: string, model: string|null, text: string, data: object|null, toolCalls: object[], usage: object|null, refusal: string, error: object|null, schemaAnswer: boolean, raw: object }}
 * @exports
 * @ai.hint pure
 */
export function parseResponse(raw, { schemaName = null } = {}) {
    const toolCalls = extractToolCalls(raw);
    const schemaCall = schemaName
        ? toolCalls.find((call) => call.name === schemaName) ?? null
        : null;
    const messageText = textOf(raw?.output_text) || outputText(raw);

    let text = messageText;
    let data = null;
    if (schemaCall) {
        text = schemaCall.raw;
        data = schemaCall.arguments;
        if (!isRecord(data) || !Object.keys(data).length) {
            // The arguments did not parse: the answer is not there.
            try { data = JSON.parse(schemaCall.raw); } catch { data = null; }
        }
    } else {
        data = parseJsonText(messageText);
    }

    return {
        id: raw?.id ?? null,
        status: raw?.status ?? 'completed',
        model: raw?.model ?? null,
        text,
        data,
        toolCalls,
        reasoning: reasoningOf(raw),
        usage: normalizeUsage(raw?.usage),
        refusal: refusalText(raw),
        error: raw?.error ?? null,
        schemaAnswer: Boolean(schemaCall),
        raw,
    };
}

/**
 * The thinking of the model in a finished response: the summaries and the texts of the
 * `reasoning` items of the output.
 *
 * A gateway that does not stream the thinking sends it only here, and an answer that is
 * read without a stream would otherwise lose it.
 *
 * @param {object} raw the response of the API
 * @returns {string} the thinking as text, or an empty string
 * @exports
 * @ai.hint pure
 */
export function reasoningOf(raw) {
    const parts = [];
    for (const item of Array.isArray(raw?.output) ? raw.output : []) {
        if (item?.type !== 'reasoning') continue;
        const list = [...(Array.isArray(item.summary) ? item.summary : []), ...(Array.isArray(item.content) ? item.content : [])];
        for (const part of list) {
            if (typeof part?.text === 'string' && part.text) parts.push(part.text);
        }
    }
    return parts.join('\n').trim();
}
/** Built-in tool kinds the reducer reports as progress. */
const BUILTIN_KINDS = {
    image_generation_call: 'image_generation',
    web_search_call: 'web_search',
    file_search_call: 'file_search',
    code_interpreter_call: 'code_interpreter',
    computer_call: 'computer',
    mcp_call: 'mcp',
    mcp_list_tools: 'mcp',
    local_shell_call: 'local_shell',
    custom_tool_call: 'custom_tool',
};

/**
 * Turns raw Responses API streaming events into a small, stable set of application events
 * and keeps track of the final response object. Also accumulates streamed text so that a
 * truncated stream still yields something useful.
 *
 * Application events (all have `type`):
 *   response.created {responseId, status, model}        response.status {status}
 *   text.delta {text, itemId}                           text.done {text, itemId}
 *   refusal.delta {text}                                reasoning.delta {text}   reasoning.done {text}
 *   tool.call.start {itemId, name, callId}              tool.args.delta {itemId, bytes}
 *   tool.args.done {itemId, name, arguments}
 *   builtin.start {kind, itemId}  builtin.progress {kind, itemId, status}  builtin.done {kind, item}
 *   item.done {item}                                    stream.error {code, message}
 * @param {{ emit?: Function }} [options]
 * @returns {object}
 * @exports
 * @ai.hint pure
 */
export function createStreamReducer({ emit = () => {} } = {}) {
    let response = null;
    let lastSequence = null;
    let streamError = null;
    const items = new Map();            // output_index -> item (as added)
    const textByItem = new Map();       // item_id -> accumulated text
    const argsByItem = new Map();       // item_id -> accumulated arguments
    const reasoningByItem = new Map();  // item_id -> accumulated thinking
    const reasoningDone = new Set();    // the items whose end was announced

    const notify = (event) => { try { emit(event); } catch { /* observers never break a request */ } };
    const kindOf = (item) => BUILTIN_KINDS[item?.type] ?? null;
    const reasoningKey = (event) => event.item_id ?? `#${event.output_index}`;
    /**
     * Add a piece of the thinking of an item and announce it.
     * @param {string} id
     * @param {string} text
     * @param {string|null} itemId
     * @returns {void}
     */
    const addReasoning = (id, text, itemId = null) => {
        if (!text) return;
        reasoningByItem.set(id, `${reasoningByItem.get(id) ?? ''}${text}`);
        notify({ type: 'reasoning.delta', text, itemId });
    };
    /**
     * Announce the end of the thinking of an item, once.
     * @param {string} id
     * @param {string|null} itemId
     * @returns {void}
     */
    const finishReasoning = (id, itemId = null) => {
        if (reasoningDone.has(id)) return;
        reasoningDone.add(id);
        notify({ type: 'reasoning.done', text: reasoningByItem.get(id) ?? '', itemId });
    };

    /**
     * Apply one raw stream event and emit the matching application event.
     * @param {object} event
     * @returns {void}
     * @ai.hint pure
     */
    function handle(event) {
        if (Number.isSafeInteger(event.sequence_number)) lastSequence = event.sequence_number;
        switch (event.type) {
            case 'response.created':
                response = event.response ?? response;
                notify({
                    type: 'response.created', responseId: response?.id ?? null,
                    status: response?.status ?? 'in_progress', model: response?.model ?? null,
                });
                break;
            case 'response.queued':
            case 'response.in_progress':
                response = event.response ?? response;
                notify({ type: 'response.status', status: event.type.slice('response.'.length), responseId: response?.id ?? null });
                break;
            case 'response.output_item.added': {
                const item = event.item ?? {};
                items.set(event.output_index, item);
                if (item.type === 'function_call') {
                    notify({
                        type: 'tool.call.start',
                        itemId: item.id ?? null,
                        name: item.name ?? null,
                        // The id вызова: **`item.id`** — он стабилен от
                        // `output_item.added` до `output_item.done`. A `call_id` приходит
                        // только в финальном item, и он другой — так начало и конец вызова
                        // не сошлись бы.
                        callId: item.id ?? item.call_id ?? null,
                    });
                } else if (item.type === 'reasoning') {
                    notify({ type: 'reasoning.start', itemId: item.id ?? null });
                } else if (item.type === 'message') {
                    notify({ type: 'message.start', itemId: item.id ?? null, role: item.role ?? 'assistant' });
                } else if (kindOf(item)) {
                    notify({ type: 'builtin.start', kind: kindOf(item), itemId: item.id ?? null, item });
                }
                break;
            }
            case 'response.output_text.delta': {
                if (typeof event.delta !== 'string') throw new ApiError('The text delta is not a string.', { code: 'INVALID_SSE' });
                const id = event.item_id ?? `#${event.output_index}`;
                textByItem.set(id, (textByItem.get(id) ?? '') + event.delta);
                notify({ type: 'text.delta', text: event.delta, itemId: id });
                break;
            }
            case 'response.output_text.done':
                notify({ type: 'text.done', text: event.text ?? textByItem.get(event.item_id) ?? '', itemId: event.item_id ?? null });
                break;
            case 'response.refusal.delta':
                notify({ type: 'refusal.delta', text: String(event.delta ?? '') });
                break;
            case 'response.refusal.done':
                notify({ type: 'refusal.done', text: String(event.refusal ?? '') });
                break;
            case 'response.reasoning_summary_text.delta':
            case 'response.reasoning_text.delta': {
                const id = reasoningKey(event);
                addReasoning(id, String(event.delta ?? ''), event.item_id ?? null);
                break;
            }
            case 'response.reasoning_summary_text.done':
            case 'response.reasoning_text.done': {
                const id = reasoningKey(event);
                // A gateway may send the whole text at once, without the deltas before it.
                if (!reasoningByItem.has(id)) addReasoning(id, String(event.text ?? ''), event.item_id ?? null);
                finishReasoning(id, event.item_id ?? null);
                break;
            }
            case 'response.reasoning_summary_part.added':
                notify({ type: 'reasoning.part', itemId: event.item_id ?? null, index: event.summary_index ?? null });
                break;
            case 'response.reasoning_summary_part.done': {
                const id = reasoningKey(event);
                if (!reasoningByItem.get(id)) addReasoning(id, String(event.part?.text ?? ''), event.item_id ?? null);
                break;
            }
            case 'response.function_call_arguments.delta': {
                const id = event.item_id ?? `#${event.output_index}`;
                const delta = String(event.delta ?? '');
                argsByItem.set(id, (argsByItem.get(id) ?? '') + delta);
                notify({ type: 'tool.args.delta', itemId: id, bytes: Buffer.byteLength(delta) });
                break;
            }
            case 'response.function_call_arguments.done': {
                const item = items.get(event.output_index) ?? {};
                notify({
                    type: 'tool.args.done',
                    itemId: event.item_id ?? null,
                    // The id вызова: тот же, что и в начале — `item_id` вызова.
                    callId: event.item_id ?? item?.id ?? null,
                    name: event.name ?? item?.name ?? null,
                    arguments: event.arguments ?? argsByItem.get(event.item_id) ?? '',
                });
                break;
            }
            case 'response.output_item.done': {
                const item = event.item ?? items.get(event.output_index) ?? {};
                items.set(event.output_index, item);
                if (kindOf(item)) notify({ type: 'builtin.done', kind: kindOf(item), itemId: item.id ?? null, item });
                if (item?.type === 'reasoning') {
                    // The thinking that came only with the finished item: the summary of the
                    // item, when the stream carried no delta of it.
                    const id = item.id ?? `#${event.output_index}`;
                    if (!reasoningByItem.get(id)) {
                        const whole = reasoningOf({ output: [item] });
                        addReasoning(id, whole, item.id ?? null);
                    }
                    finishReasoning(id, item.id ?? null);
                }
                notify({ type: 'item.done', item });
                break;
            }
            case 'response.completed':
            case 'response.failed':
            case 'response.incomplete':
                response = event.response ?? response;
                // A stream may end without the `.done` of the thinking; the panel has to
                // get the end of it all the same.
                for (const id of [...reasoningByItem.keys()]) {
                    finishReasoning(id, id.startsWith('#') ? null : id);
                }
                break;
            case 'error': {
                // Shape: { type:'error', error:{ type, code, message, param } } (nested) or flat { code, message }.
                const payload = event.error && typeof event.error === 'object' ? event.error : event;
                streamError = new ApiError(`Responses API stream error: ${payload.message ?? payload.code ?? 'unknown'}`, {
                    code: 'STREAM_ERROR', apiCode: payload.code ?? null, apiType: payload.type ?? null, param: payload.param ?? null,
                });
                notify({ type: 'stream.error', code: payload.code ?? null, message: payload.message ?? 'stream error' });
                // Do not throw yet: the API normally follows with response.failed carrying the final state.
                break;
            }
            default: {
                // Progress events of built-in tools: response.<tool>_call.<status>
                const match = /^response\.([a-z_]+_call)(?:_[a-z_]+)?\.([a-z_]+)$/.exec(event.type);
                if (match && BUILTIN_KINDS[match[1]]) {
                    notify({
                        type: 'builtin.progress', kind: BUILTIN_KINDS[match[1]], itemId: event.item_id ?? null,
                        status: match[2], raw: event.type,
                    });
                }
            }
        }
    }

    return {
        handle,
        /**
         * Response object seen so far, or null before response.created.
         * @returns {object|null}
         * @ai.hint pure
         */
        get response() { return response; },
        /**
         * The answer of the stream, with the items put back when the body was missing.
         *
         * A gateway may send the `response.completed` event without the body of the
         * response. The items the stream carried are then the only source of the answer,
         * so they are put back into the response: a lost output would look like an empty
         * answer to the caller.
         * @returns {object|null}
         * @ai.hint pure
         */
        finalResponse() {
            if (!response) return null;
            const output = Array.isArray(response.output) && response.output.length ? response.output : [...items.values()];
            if (!output.length) return response;
            if (output === response.output) return response;
            return { ...response, output };
        },
        /**
         * Last SSE sequence_number, or null when none has arrived.
         * @returns {number|null}
         * @ai.hint pure
         */
        get lastSequence() { return lastSequence; },
        /**
         * Error event from the stream, if the API sent one.
         * @returns {ApiError|null}
         * @ai.hint pure
         */
        get streamError() { return streamError; },
        /**
         * Output items in arrival order.
         * @returns {object[]}
         * @ai.hint pure
         */
        get items() { return [...items.values()]; },
        /**
         * Text accumulated so far (useful when the stream was cut before response.completed).
         * @returns {string}
         * @ai.hint pure
         */
        partialText() { return [...textByItem.values()].join(''); },
        /**
         * The thinking of the model accumulated so far.
         * @returns {string}
         * @ai.hint pure
         */
        get reasoning() { return [...reasoningByItem.values()].join('\n').trim(); },
    };
}

/**
 * Concatenate all assistant output_text parts of a response.
 * @param {object} response
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function outputText(response) {
    if (!Array.isArray(response?.output)) return '';
    const parts = [];
    for (const item of response.output) {
        if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
        for (const part of item.content) {
            if (part?.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
        }
    }
    return parts.join('');
}

/**
 * Refusal text of a response, if any.
 * @param {object} response
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function refusalText(response) {
    if (!Array.isArray(response?.output)) return '';
    for (const item of response.output) {
        for (const part of item?.content ?? []) if (part?.type === 'refusal') return String(part.refusal ?? '');
    }
    return '';
}

/**
 * Normalize usage from a response; returns null if the usage block is missing or malformed.
 * @param {object} usage
 * @returns {object|null}
 * @exports
 * @ai.hint pure
 */
export function normalizeUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const int = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
    const input = int(usage.input_tokens);
    const output = int(usage.output_tokens);
    if (!Number.isSafeInteger(usage.input_tokens) || !Number.isSafeInteger(usage.output_tokens)) return null;
    return {
        input, output,
        cached: Math.min(input, int(usage.input_tokens_details?.cached_tokens)),
        reasoning: Math.min(output, int(usage.output_tokens_details?.reasoning_tokens)),
        total: int(usage.total_tokens) || input + output,
    };
}
