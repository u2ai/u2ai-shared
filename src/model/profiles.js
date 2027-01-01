/**
 * @file src/model/profiles.js
 * @module model/profiles
 * @purpose The profiles of the models of the house: the window, the output cap, the ladder of
 *          the effort and the budgets that come out of them.
 *
 *   The house asks the models for a lot of text and the models answer within limits. The
 *   profile of a model is the **honest answer** of those limits: how much context it takes,
 *   how long an answer may be, which levels of the effort it really understands.
 *
 *   The limits are taken from the cards of the vendors (checked December 2026). The house
 *   counts **bytes**, and a token of text is about four bytes:
 *
 *   - **GPT-6.1 Sol / GPT-6.2 Sol** — 1,050,000 tokens of context and 128,000 of output.
 *     The effort goes from `low` to `max`, and `none` and `minimal` are not supported: a
 *     request for them is raised to `low`.
 *   - **GPT-6.3 Astra** — the exceptional vision model of the house: a higher rank than
 *     the Sol, reserved for the work that needs it (video and animation review, the hard
 *     visual problems that must be described for the other agents). It has the same
 *     window and output cap as the rest of the GPT family, and the same ladder of effort.
 *     The house never picks it by fallback or escalation: a caller names it explicitly
 *     (or uses the `review_media` tool), and the config may change it like any profile.
 *   - **The Gemini family** — the latest Gemini models also take video and animation
 *     natively (the house sends them frames through the same vision request, so the
 *     review works on every provider); the review prefers Astra, because its video
 *     understanding is the stronger one, and keeps Gemini as the second video-capable
 *     model of the house.
 *   - **GPT-6.1 Terra** — the same window and the same output, and it keeps the `none`:
 *     the effort goes from `none` to `max`.
 *   - **GPT-6 Luna** — the same window and the same output, and it keeps the `none` too.
 *   - **MiniMax M3.1 Flash** — 1M tokens of context and 512K of output. The endpoint
 *     refuses to work without reasoning, so `none` is not on its ladder.
 *   - **MiniMax M4** — 1M tokens of context and 512K of output.
 *   - **Gemini 4 Hydrogen** — 1,048,576 tokens shared by the input, the thoughts and the
 *     output, and 64K of output in one answer. The card of the vendor names the four levels
 *     of the effort: `low`, `medium`, `high`, `xhigh`.
 *   - **Kimi K3.1 Pro** — 1M tokens of context and 944K of output. It takes the reasoning
 *     off without a refusal, so `none` stays on its ladder.
 *   - **DeepSeek V4.1 Flash** — the completion model of the house: a window of a million
 *     tokens and no ceiling of the effort that the card names.
 *   - **DeepSeek V4.1 Flash 1214** — the snapshot of the 14th of December 2026, a model of
 *     the **agent**: 1M tokens of context and 393K of output. It takes the reasoning off
 *     without a refusal (checked live on the gateway), so `none` stays on its ladder — and
 *     the completion, which asks for `none`, may answer on it.
 *   - **GLM-5.4, Qwen 4 Max, Qwen 4 35B-A3B** — the house holds **no card of the vendor**
 *     for them, so their profile is the modest one: a window the model surely has, an
 *     answer it surely gives, and the ladder of the effort every gateway takes. A request
 *     that asks for more than the model can give is a request that fails, and a request
 *     that asks for less is a request that answers. The `models` section of the config
 *     raises the numbers when the card says more.
 *
 *   **The profile of a model that is not in the table is the default one**, and the config
 *   of the run may override any field of any profile — the `models` section of the config
 *   is applied on top of the table.
 *
 * @depends none
 * @usedBy model/profiles of the packages of the house
 * @exports MODEL_PROFILES, DEFAULT_PROFILE, getModelProfile, snapEffort, capEffort,
 *          contextBytes, maxOutputFor, writeBudgetFor
 * @ai.tags house, models, budget, tokens, effort
 * @ai.hint pure
 */

/**
 * The order of the levels of the effort, from the cheapest to the most expensive.
 *
 * The house counts the levels of the effort in **tokens of thought**, and the levels are
 * the same in every package: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.
 *
 * @type {ReadonlyArray<string>}
 * @exports
 */
export const EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** The window of the models of GPT: a million of tokens is four megabytes of text. */
const GPT_WINDOW = 1024 * 1024;

/** The output cap of the models of GPT: 128,000 tokens. */
const GPT_MAX_OUTPUT = 128 * 1000;

/**
 * The models the house reserves for exceptional work.
 *
 * The exceptional model is a rank above the usual head of its family: it is not reached
 * by the cheapest-member choice, by the fallback ladder or by an automatic escalation.
 * A caller asks for it by name (or the tool of the media review asks for it), and the
 * ordinary runs never pay for it by accident.
 *
 * @type {ReadonlyArray<string>}
 * @exports
 */
export const EXCEPTIONAL_MODELS = Object.freeze([
    'openai/gpt-6.3-astra',
    'gpt-6.3-astra',
]);

/**
 * Whether the model is one of the exceptional models of the house.
 * @param {string|null} model the model id
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isExceptionalModel(model) {
    const name = String(model ?? '').trim().toLowerCase();
    return Boolean(name) && EXCEPTIONAL_MODELS.includes(name);
}

/** The latest Gemini models that accept video as well as pictures. */
const GEMINI_VIDEO = /^(?:google\/)?gemini-(?!nano-banana|image)/i;

/**
 * Whether the model is known to understand video and animation.
 *
 * Astra is the exceptional video model of the house; the latest Gemini models take video
 * too (their video understanding is the second of the house, not the head). The picture
 * models of Gemini (`nano-banana`, `image`) are not video models.
 * @param {string|null} model the model id
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function supportsVideo(model) {
    const name = String(model ?? '').trim();
    if (!name) return false;
    if (isExceptionalModel(name)) return true;
    const profile = MODEL_PROFILES[name];
    if (profile?.video === true) return true;
    if (profile?.video === false) return false;
    return GEMINI_VIDEO.test(name);
}

/**
 * The profiles of the models of the house.
 *
 * The window is the size of the context **in bytes**, the output cap is the longest
 * answer **in tokens**, the ceiling is the highest level of the effort the model takes,
 * and the ladder is the set of the levels it really understands.
 *
 * The `schemaChannel` says how the schema of the answer travels: `format` means the
 * schema goes as the format of the text, `auto` means the model calls its tools and
 * submits the answer with the call of the schema.
 *
 * `preferChat` routes the call through `/chat/completions` before `/responses`: the
 * DeepSeek models of the gateway answer the chat route with their chain of thought
 * (`include_reasoning`), while the responses route bills the reasoning tokens and does
 * not return them. Both routes carry the same tools, `tool_choice`, `structured_outputs`
 * and reasoning switches.
 *
 * @type {Readonly<Record<string, { window: number, maxOutput: number, ceiling: string|null,
 *   efforts: ReadonlyArray<string>, schemaChannel: string, preferChat?: boolean,
 *   exceptional?: boolean, video?: boolean }>>}
 * @exports
 */
export const MODEL_PROFILES = Object.freeze({
    // The family of GPT: the window and the output are the same for every member.
    'family:gpt': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format' },
    'openai/gpt-6.3-astra': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format', exceptional: true, video: true },
    'openai/gpt-6.2-sol': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format' },
    'openai/gpt-6.1-sol': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format' },
    // **Terra keeps the `none`:** its card names six levels, from `none` to `max`.
    'openai/gpt-6.1-terra': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'max', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], schemaChannel: 'format' },
    // **Luna keeps the `none` too:** the same six levels.
    'openai/gpt-6-luna': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'max', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], schemaChannel: 'format' },
    // The short names are the same models, and the house takes both.
    'gpt-6.3-astra': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format', exceptional: true, video: true },
    'gpt-6.2-sol': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format' },
    'gpt-6.1-sol': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format' },
    'gpt-6.1-terra': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'max', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], schemaChannel: 'format' },
    'gpt-6-luna': { window: GPT_WINDOW * 4, maxOutput: GPT_MAX_OUTPUT, ceiling: 'max', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], schemaChannel: 'format' },
    // MiniMax: the endpoint refuses to work without reasoning, so `none` is not on the
    // ladder — a request for `none` is raised to `low` instead of being refused.
    'minimax/minimax-m4': { window: 1024 * 1024 * 4, maxOutput: 512 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format' },
    'minimax/minimax-m3.1-flash': { window: 1024 * 1024 * 4, maxOutput: 512 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'format' },
    // Gemini: the window is shared by the input, the thoughts and the output, and the
    // answer of one request stops at 64K.
    'google/gemini-4-hydrogen': { window: 1024 * 1024 * 4, maxOutput: 64 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'auto', video: true },
    'google/gemini-helium': { window: 1024 * 1024 * 4, maxOutput: 64 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'auto', video: true },
    // Kimi: it takes the reasoning off without a refusal, so `none` stays on its ladder.
    'moonshotai/kimi-k3.1-pro': { window: 1024 * 1024 * 4, maxOutput: 944_000, ceiling: 'high', efforts: ['none', 'low', 'medium', 'high'], schemaChannel: 'auto' },
    'moonshotai/kimi-k3.2-flash': { window: 1024 * 1024 * 4, maxOutput: 944_000, ceiling: 'high', efforts: ['none', 'low', 'medium', 'high'], schemaChannel: 'auto' },
    // The completion model of the house: a window of a million tokens and no ceiling of
    // the effort that the card names.
    'deepseek/deepseek-v4.1-flash': { window: 1024 * 1024, maxOutput: 64 * 1024, ceiling: 'high', efforts: ['low', 'medium', 'high'], schemaChannel: 'auto', preferChat: true },
    // **The DeepSeek of the 14th of December 2026 is a model of the agent** — the card names
    // the coding agents and the parallel calls of the tools. It is another card than the one
    // above: the two names differ by the date, and the table keeps them apart. **It takes the
    // reasoning off without a refusal:** `none` asked is `none` answered — a line of code for
    // five tokens and not a thought (the gateway, the 16th of December 2026) — so the
    // completion may name it too. The chain of thought is returned by the chat route
    // (`message.reasoning` / `delta.reasoning` with `include_reasoning: true`); the
    // responses route of the gateway does not return it, so `preferChat` is on.
    'deepseek/deepseek-v4.1-flash-1214': { window: 1024 * 1024 * 4, maxOutput: 393_000, ceiling: 'xhigh', efforts: ['none', 'low', 'medium', 'high', 'xhigh'], schemaChannel: 'auto', preferChat: true },
    // **The models whose card the house does not hold.** The window and the answer are the
    // modest ones — the house would rather get an answer than a refusal — and the ladder of
    // the effort is the one every gateway takes. The `models` section of the config raises
    // any of these numbers when the card of the vendor says more.
    'z-ai/glm-5.4': { window: 256 * 1024, maxOutput: 32 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'auto' },
    'z-ai/glm-5.3-flash': { window: 256 * 1024, maxOutput: 32 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'auto' },
    'glm-5.4': { window: 256 * 1024, maxOutput: 32 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'auto' },
    'glm-5.3-flash': { window: 256 * 1024, maxOutput: 32 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'auto' },
    'glm-5.3-flashx': { window: 256 * 1024, maxOutput: 32 * 1024, ceiling: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh'], schemaChannel: 'auto' },
    'qwen/qwen4-max': { window: 512 * 1024, maxOutput: 32 * 1024, ceiling: 'high', efforts: ['low', 'medium', 'high'], schemaChannel: 'auto' },
    'qwen4-max': { window: 512 * 1024, maxOutput: 32 * 1024, ceiling: 'high', efforts: ['low', 'medium', 'high'], schemaChannel: 'auto' },
    // The small one of the family: a window of a quarter of a megabyte and a shorter answer.
    'qwen/qwen4-35b-a3b': { window: 256 * 1024, maxOutput: 16 * 1024, ceiling: 'high', efforts: ['low', 'medium', 'high'], schemaChannel: 'auto' },
    'qwen4-35b-a3b': { window: 256 * 1024, maxOutput: 16 * 1024, ceiling: 'high', efforts: ['low', 'medium', 'high'], schemaChannel: 'auto' },
    // The picture models have no text at all.
    'openai/gpt-image-2.6-sunburst': { window: 0, maxOutput: 0, ceiling: null, efforts: [], schemaChannel: 'auto' },
    'gpt-image-2.6-sunburst': { window: 0, maxOutput: 0, ceiling: null, efforts: [], schemaChannel: 'auto' },
});

/**
 * The profile of a model that is not in the table.
 *
 * The house does not know every model of every gateway, and an unknown model must not
 * break a run: it gets the modest profile, and the config of the run may say more.
 *
 * **The cap of an unknown model is the modest one.** A model the house does not know may
 * have a small window and a small answer, and a request that asks for more than the
 * model can give is a request that fails — while a request that asks for less is a
 * request that answers. The house errs on the side of the answer.
 *
 * @type {{ window: number, maxOutput: number, ceiling: string|null,
 *   efforts: ReadonlyArray<string>, schemaChannel: string }}
 * @exports
 */
export const DEFAULT_PROFILE = Object.freeze({
    window: 128 * 1024,
    maxOutput: 16_384,
    ceiling: 'xhigh',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    schemaChannel: 'auto',
    preferChat: false,
    exceptional: false,
    video: false,
});

/**
 * The profile of a model, with the `models` section of the config applied on top.
 *
 * @param {string|null} model the model of the turn
 * @param {object} [config] the config of the run
 * @returns {{ window: number, maxOutput: number, ceiling: string|null,
 *   efforts: ReadonlyArray<string>, schemaChannel: string }}
 * @exports
 */
export function getModelProfile(model, config = null) {
    const base = MODEL_PROFILES[model] ?? DEFAULT_PROFILE;
    const override = config?.models?.[model];
    if (!override || typeof override !== 'object') return base;
    return {
        window: Number.isSafeInteger(override.window) ? override.window : base.window,
        maxOutput: Number.isSafeInteger(override.maxOutput) ? override.maxOutput : base.maxOutput,
        ceiling: override.ceiling === null ? null : (override.ceiling ?? base.ceiling),
        efforts: Array.isArray(override.efforts) ? override.efforts : base.efforts,
        schemaChannel: typeof override.schemaChannel === 'string' ? override.schemaChannel : base.schemaChannel,
        preferChat: typeof override.preferChat === 'boolean' ? override.preferChat : (base.preferChat === true),
        exceptional: typeof override.exceptional === 'boolean'
            ? override.exceptional
            : (base.exceptional === true || isExceptionalModel(model)),
        video: typeof override.video === 'boolean'
            ? override.video
            : (base.video === true || supportsVideo(model)),
    };
}

/**
 * Clamp an effort to what the model accepts.
 *
 * The ceiling is a hard limit. The ladder is a set of levels the model really understands:
 * a level above the ladder is pulled down to the closest level below it.
 *
 * @param {string|null} effort the effort the run asks for
 * @param {object} profile the profile of the model
 * @returns {string|null} the effort the model takes
 * @exports
 */
export function snapEffort(effort, profile) {
    if (!effort) return null;
    const wanted = String(effort);
    if (!EFFORT_ORDER.includes(wanted)) return null;

    const ceiling = profile?.ceiling ?? null;
    if (ceiling && EFFORT_ORDER.includes(ceiling)) {
        const ceilingIndex = EFFORT_ORDER.indexOf(ceiling);
        const wantedIndex = EFFORT_ORDER.indexOf(wanted);
        if (wantedIndex > ceilingIndex) return ceiling;
    }

    const ladder = Array.isArray(profile?.efforts) ? profile.efforts.filter((item) => EFFORT_ORDER.includes(item)) : null;
    if (!ladder || !ladder.length) return wanted;
    if (ladder.includes(wanted)) return wanted;

    const wantedIndex = EFFORT_ORDER.indexOf(wanted);
    let best = null;
    for (const item of ladder) {
        const index = EFFORT_ORDER.indexOf(item);
        if (index <= wantedIndex && (best === null || index > EFFORT_ORDER.indexOf(best))) best = item;
    }
    return best ?? ladder[0];
}

/**
 * The lower of two effort levels: the ceiling of a stage.
 *
 * A stage asks for the effort it needs; the run has a ceiling, and the answer is the lower
 * of the two. A stage that asks for nothing gets the ceiling.
 *
 * @param {string|null} wanted the effort of the stage
 * @param {string|null} ceiling the ceiling of the run
 * @returns {string|null}
 * @exports
 */
export function capEffort(wanted, ceiling) {
    if (!wanted) return ceiling ?? null;
    if (!ceiling) return wanted;
    const wantedIndex = EFFORT_ORDER.indexOf(String(wanted));
    const ceilingIndex = EFFORT_ORDER.indexOf(String(ceiling));
    if (wantedIndex < 0 || ceilingIndex < 0) return wanted;
    return wantedIndex <= ceilingIndex ? wanted : ceiling;
}

/**
 * The words of the levels of the context, and the budget of every word.
 *
 * The levels are the same in every package of the house: `small` is a screen of text,
 * `normal` is a chapter, `large` is a book, `max` is a whole project.
 *
 * @type {Readonly<Record<string, number>>}
 * @exports
 */
export const CONTEXT_LEVELS = Object.freeze({
    small: 16 * 1024,
    normal: 96 * 1024,
    large: 512 * 1024,
    max: 8 * 1024 * 1024,
});

/**
 * The context budget in bytes.
 *
 * A word (`small`, `normal`, `large`, `max`) is a fixed budget; `auto` is the window of the
 * model; a number is a byte count.
 *
 * @param {string|number|null} level the level of the context
 * @param {object} profile the profile of the model
 * @param {object} [levels] the words of the levels of the context
 * @returns {number} the budget in bytes
 * @exports
 */
export function contextBytes(level, profile, levels = CONTEXT_LEVELS) {
    if (Number.isSafeInteger(level) && level > 0) return level;
    const word = String(level ?? 'auto').trim().toLowerCase();
    if (word === 'auto') return Math.max(0, profile?.window ?? DEFAULT_PROFILE.window);
    const known = levels?.[word];
    if (known) return known;
    const parsed = Number.parseInt(word, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    return Math.max(0, profile?.window ?? DEFAULT_PROFILE.window);
}

/**
 * The share of the output cap that a read-only turn gets.
 *
 * A turn that only reads does not need the whole answer: it needs enough to say what it
 * saw. The share is the house's, and it is the same in every package — but the **floor**
 * is the package's: a package that asks a model to say one thing still needs a few
 * tokens to say it.
 *
 * @param {string|null} model the model of the turn
 * @param {object} [config] the config of the run
 * @param {number|null} [requested] the cap the config asks for
 * @param {{ readOnly?: boolean, share?: number, floor?: number }} [options]
 * @returns {number|null} the cap in tokens
 * @exports
 */
export function maxOutputFor(model, config = null, requested = null, { readOnly = false, share = 6.4, floor = 4 } = {}) {
    const profile = getModelProfile(model, config);
    const cap = Number.isSafeInteger(requested) && requested > 0
        ? (profile.maxOutput > 0 ? Math.min(requested, profile.maxOutput) : requested)
        : (profile.maxOutput > 0 ? profile.maxOutput : null);
    if (readOnly && cap !== null) return Math.max(floor, Math.floor(cap / share));
    return cap;
}

/** The lower bound of the estimate of the write: the quarter of the write cap. */
const WRITE_ESTIMATE_FLOOR = 0.25;

/**
 * The output budget of the write turn, from the estimate the model gave at the gate.
 *
 * The gate may say how big the write of the step is expected to be, in output tokens. The
 * estimate is a wish, not a fact: the budget it earns is clamped into the band between the
 * quarter of the write cap and the write cap itself — the write must always be able to
 * finish, and a model that asked for the whole budget gets it.
 *
 * A missing estimate, an estimate that is not a number, and an estimate that is not positive
 * all mean the same thing: the model did not say how big the work is, so the write turn gets
 * the whole cap. A model that says "0" or "-5" is saying "I do not know", not "write nothing".
 *
 * @param {string|null} model the model of the turn
 * @param {object|null} [config] the config of the run
 * @param {number|null} [requested] the cap the config asks for
 * @param {unknown} [estimate] the estimate the model gave at the gate
 * @returns {number|null} the budget of the write turn
 * @exports
 * @ai.hint pure
 */
export function writeBudgetFor(model, config = null, requested = null, estimate = null) {
    const cap = maxOutputFor(model, config, requested);
    if (cap === null) return null;
    // A fraction is rounded up: the estimate is a wish, and the round must not cut it.
    const wanted = Math.round(Math.pow(Number(estimate) / cap, 1 / 1.5) * cap);
    // No estimate, a broken one, or one that is not positive: the whole cap.
    if (!Number.isFinite(wanted) || wanted <= 0) return cap;
    // The estimate is clamped into the band: the quarter of the cap at the bottom, the cap
    // at the top.
    const floor = Math.round(cap * WRITE_ESTIMATE_FLOOR);
    return Math.min(Math.max(wanted, floor), cap);
}
