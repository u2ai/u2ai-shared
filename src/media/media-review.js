/**
 * @file src/media/media-review.js
 * @module media/media-review
 * @purpose The exceptional vision review: the house extracts the frames of a video, an
 *          animation or a picture in memory and asks `openai/gpt-6.3-astra` to see them,
 *          describe the problems and name the tasks for the other agents.
 *
 *   The media review is the exceptional use of the strongest vision model of the house.
 *   It is not the ordinary look at a picture (`view_image`): a video or an animation has
 *   many frames, and the model that watches the sequence as a whole sees what a single
 *   still cannot show — the timing, the motion, the flash of a broken state, the jump of
 *   the layout between two frames. The frames are decoded by the media facade (WebCodecs
 *   or the fallbacks) and travel to the model as PNG image parts; no temporary file is
 *   written.
 *
 *   The answer is a report for the other agents: `summary`, `problems` (where, what, why,
 *   the fix) and `tasks` (what still has to be done). It is plain data, so the caller can
 *   hand it on or act on it.
 *
 * @depends model/profiles, openai/responses, media/code-media, media/image-size
 * @usedBy u2ai-server/tools/tools, u2ai-webdev/agent/tools
 * @exports ASTRA_MODEL, EXCEPTIONAL_VISION_MODEL, VIDEO_REVIEW_FALLBACKS, resolveReviewModel,
 *          MEDIA_REVIEW_SCHEMA, MEDIA_REVIEW_FRAMES, mediaReviewInstructions, reviewMedia,
 *          mediaReviewText
 * @ai.tags media, review, vision, video, animation, astra
 * @ai.hint io
 */

import { getModelProfile, maxOutputFor, snapEffort } from '../model/profiles.js';
import { imagePart, parseJsonText, parseResponse, textPart } from '../openai/responses.js';
import { mediaFrames } from './code-media.js';
import { detectMediaMime } from './image-size.js';

/** The exceptional vision model of the house. */
export const ASTRA_MODEL = 'openai/gpt-6.3-astra';
export const EXCEPTIONAL_VISION_MODEL = ASTRA_MODEL;

/**
 * The video-capable fallbacks of the house, tried only when Astra itself does not answer.
 * The latest Gemini models also take video and animation; their video understanding is
 * the second of the house, so the review prefers Astra and keeps them behind it.
 * @type {ReadonlyArray<string>}
 * @exports
 */
export const VIDEO_REVIEW_FALLBACKS = Object.freeze([
    'google/gemini-4-hydrogen',
    'google/gemini-helium',
]);

/** The default number of frames a review samples from a video or an animation. */
export const MEDIA_REVIEW_FRAMES = 12;

/**
 * The model the review asks, with the short names of the house resolved.
 *
 * An empty name is the exceptional model of the house. `gemini` (or
 * `gemini-family`) is the latest video-capable Gemini of the fallback chain; a short Gemini
 * name gets the provider of the house. `astra` is the exceptional model too.
 * @param {string|null} model
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function resolveReviewModel(model) {
    const name = String(model ?? '').trim();
    if (!name) return ASTRA_MODEL;
    const lower = name.toLowerCase();
    if (lower === 'astra' || lower === 'gpt-6.3-astra') return ASTRA_MODEL;
    if (lower === 'gemini' || lower === 'gemini-family' || lower === 'google/gemini') {
        return VIDEO_REVIEW_FALLBACKS[0];
    }
    if (/^gemini-/i.test(name)) return `google/${name}`;
    return name;
}

/**
 * The schema of the review: what the other agents receive.
 * @type {object}
 * @exports
 */
export const MEDIA_REVIEW_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        summary: {
            type: 'string',
            description: 'What the media shows and the overall judgement, in a few sentences.',
        },
        problems: {
            type: 'array',
            description: 'The problems to fix, ordered from the most important to the least.',
            items: {
                type: 'object',
                properties: {
                    where: {
                        type: 'string',
                        description: 'Where it is: the frame or millisecond, the region, the element.',
                    },
                    what: {
                        type: 'string',
                        description: 'What is wrong, as it is seen in the frames.',
                    },
                    why: {
                        type: 'string',
                        description: 'Why it matters for the design or the work.',
                    },
                    fix: {
                        type: 'string',
                        description: 'The concrete fix for the agent that will make it.',
                    },
                },
                required: ['where', 'what', 'why', 'fix'],
                additionalProperties: false,
            },
        },
        tasks: {
            type: 'array',
            description: 'The work that the media shows is still to be done.',
            items: {
                type: 'object',
                properties: {
                    title: {
                        type: 'string',
                        description: 'A short title of the task.',
                    },
                    detail: {
                        type: 'string',
                        description: 'What has to be done, and how it will be checked.',
                    },
                    files: {
                        type: 'array',
                        description: 'The files or the parts of the project the task concerns.',
                        items: { type: 'string' },
                    },
                },
                required: ['title', 'detail'],
                additionalProperties: false,
            },
        },
    },
    required: ['summary', 'problems', 'tasks'],
    additionalProperties: false,
});

/**
 * The bytes of a media argument: a buffer, a typed array, a base64 string or `{ bytes }`.
 * @param {unknown} value
 * @returns {Buffer|null}
 * @ai.hint pure
 */
function bytesOf(value) {
    if (value === null || value === undefined) return null;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value === 'string') {
        try {
            const bytes = Buffer.from(value, 'base64');
            return bytes.length ? bytes : null;
        } catch {
            return null;
        }
    }
    if (value && typeof value === 'object' && typeof value.bytes === 'string') {
        try {
            const bytes = Buffer.from(value.bytes, 'base64');
            return bytes.length ? bytes : null;
        } catch {
            return null;
        }
    }
    if (Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
        return Buffer.from(value);
    }
    return null;
}

/**
 * The instructions of the review.
 * @param {{ path?: string, question?: string, frames?: object|null }} request
 * @returns {string}
 * @ai.hint pure
 */
export function mediaReviewInstructions({ path = '', question = '', frames = null } = {}) {
    const lines = [
        'You are the exceptional vision reviewer of the house: the model the house trusts with',
        'the video and the animation that the other models cannot watch frame by frame.',
        '',
        'The frames of the media are attached to this message in the order of time. Watch the',
        'sequence as a whole, and look for:',
        '- layout, spacing, alignment, proportions, overflow and clipping;',
        '- typography, colour, contrast and visual hierarchy;',
        '- composition, balance, consistency between the frames and the states;',
        '- motion and timing: easing, duration, direction, jump cuts, flashes, jank, loops;',
        '- legibility, accessibility and anything that breaks between two frames;',
        '- the problems of the design and of the work that the other agents have to fix.',
        '',
        'Describe every problem for the agents who will fix it: where it is (the frame or the',
        'millisecond, the region, the element), what is wrong, why it matters, and the concrete',
        'fix. Describe tasks when the media shows work still to be done: a title, the detail,',
        'and the files or parts of the project they concern.',
        '',
        'If the media is good, say so plainly: do not invent defects. If something is only a',
        'matter of taste, say that it is optional. Do not write files, do not call tools, and',
        'do not answer with a question: answer with the review schema.',
    ];
    if (path) lines.push('', `The media: ${path}`);
    if (frames && Number.isFinite(frames.frames)) {
        const parts = [`${frames.sampled ?? 0} frame(s) of ${frames.frames} are attached`];
        if (frames.width && frames.height) parts.push(`${frames.width}x${frames.height} pixels`);
        if (frames.duration) parts.push(`${frames.duration} ms`);
        if (frames.mime) parts.push(frames.mime);
        lines.push(`What the frames are: ${parts.join(', ')}.`);
    }
    if (question) lines.push('', '## The question of the agent', String(question).trim());
    return lines.join('\n');
}

/**
 * Normalize the review data: keep the known fields, and never throw on an unusual shape.
 * @param {unknown} value
 * @returns {{ summary: string, problems: object[], tasks: object[] }}
 * @ai.hint pure
 */
function normalizeReview(value) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const summary = String(source.summary ?? '').trim();
    const problems = (Array.isArray(source.problems) ? source.problems : [])
        .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const where = String(item.where ?? '').trim();
            const what = String(item.what ?? '').trim();
            const why = String(item.why ?? '').trim();
            const fix = String(item.fix ?? '').trim();
            if (!what && !fix) return null;
            return { where, what, why, fix };
        })
        .filter(Boolean);
    const tasks = (Array.isArray(source.tasks) ? source.tasks : [])
        .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const title = String(item.title ?? '').trim();
            const detail = String(item.detail ?? '').trim();
            if (!title && !detail) return null;
            const files = (Array.isArray(item.files) ? item.files : [])
                .map((file) => String(file ?? '').trim())
                .filter(Boolean);
            return { title, detail, files };
        })
        .filter(Boolean);
    return { summary, problems, tasks };
}

/**
 * Review a media file with the exceptional vision model.
 *
 * The frames are extracted in memory by `mediaFrames` (WebCodecs for a video and an
 * animation, the JXL/sharp/upng fallbacks for the rest) and sent as PNG image parts.
 * The call is narrow: no tools, one schema, one answer. The caller passes the client, so
 * the house does not open a connection of its own.
 *
 * @param {{ client: object, model?: string|null, effort?: string|null, media: unknown,
 *   path?: string, mime?: string|null, question?: string, indexes?: number[]|null,
 *   times?: number[]|null, count?: number|null, maxFrames?: number|null,
 *   budget?: number|null, signal?: AbortSignal|null, notify?: Function|null }} request
 * @returns {Promise<{ ok: boolean, model: string|null, text: string,
 *   data: { summary: string, problems: object[], tasks: object[] }|null,
 *   frames: { mime: string|null, frames: number, sampled: number, width: number|null,
 *     height: number|null, duration: number }|null, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function reviewMedia({
    client = null,
    model = ASTRA_MODEL,
    effort = 'high',
    media = null,
    path = '',
    mime = null,
    question = '',
    indexes = null,
    times = null,
    count = null,
    maxFrames = null,
    budget = null,
    signal = null,
    notify = null,
} = {}) {
    const empty = {
        ok: false, model: model ?? null, text: '', data: null, frames: null, error: null,
    };
    if (!client?.responses?.create) {
        return { ...empty, error: 'The review needs the client of the model.' };
    }
    const bytes = bytesOf(media);
    if (!bytes) return { ...empty, error: 'The bytes of the media are needed.' };
    const askedModel = String(model ?? '').trim();
    const chosen = resolveReviewModel(askedModel);
    const askedCount = Number.isSafeInteger(Number(count)) && Number(count) > 0
        ? Number(count)
        : MEDIA_REVIEW_FRAMES;
    let read;
    try {
        read = await mediaFrames({
            media: bytes,
            indexes: indexes ?? null,
            times: times ?? null,
            count: askedCount,
            maxFrames: maxFrames ?? Math.min(Math.max(askedCount, MEDIA_REVIEW_FRAMES), 64),
        });
    } catch (error) {
        return { ...empty, model: chosen, error: error?.message ?? String(error) };
    }
    if (!read?.ok || !Array.isArray(read.images) || !read.images.length) {
        return {
            ...empty,
            model: chosen,
            error: read?.error ?? 'The media gave no frames to review.',
        };
    }
    const frames = {
        mime: mime ?? detectMediaMime(path, bytes),
        frames: Number(read.frames) || read.images.length,
        sampled: read.images.length,
        width: read.images[0]?.width ?? null,
        height: read.images[0]?.height ?? null,
        duration: Number(read.duration) || 0,
    };
    const prompt = mediaReviewInstructions({ path, question, frames });
    const content = [
        textPart(prompt),
        ...read.images.map((image) => {
            const png = Buffer.from(String(image.png ?? ''), 'base64');
            return imagePart(png, 'image/png');
        }),
    ];
    const input = [{ role: 'user', content }];
    // Astra is the head of the video review; when the gateway does not serve it, the
    // latest Gemini models of the house take the same frames (their video understanding
    // is the second of the house). A model the caller named explicitly stays alone.
    const chain = [chosen];
    const geminiFamily = /^gemini(?:-family)?$/i.test(askedModel) || askedModel.toLowerCase() === 'google/gemini';
    if (chosen === ASTRA_MODEL || geminiFamily) {
        for (const item of VIDEO_REVIEW_FALLBACKS) {
            if (!chain.includes(item)) chain.push(item);
        }
    }
    let raw = null;
    let used = chosen;
    let lastError = null;
    for (const candidate of chain) {
        const candidateProfile = getModelProfile(candidate);
        const candidateLevel = snapEffort(effort, candidateProfile) ?? effort ?? null;
        try {
            raw = await client.responses.create({
                model: candidate,
                instructions: 'You are the exceptional vision reviewer of the house. Watch the attached frames in order and answer only with the review schema.',
                input,
                tools: null,
                schema: MEDIA_REVIEW_SCHEMA,
                schemaName: 'media_review',
                schemaChannel: 'format',
                effort: candidateLevel,
                summary: null,
                maxOutputTokens: Number.isSafeInteger(budget) && budget > 0
                    ? budget
                    : maxOutputFor(candidate, null, null, { readOnly: true }),
                verbosity: null,
                stream: false,
                signal,
                ...(typeof notify === 'function' ? { onEvent: notify } : {}),
            });
            used = candidate;
            if (raw) break;
        } catch (error) {
            lastError = error;
        }
    }
    if (!raw) {
        return {
            ...empty,
            model: chosen,
            frames,
            error: lastError?.message ?? String(lastError ?? 'The vision model did not answer.'),
        };
    }
    const parsed = parseResponse(raw, { schemaName: 'media_review' });
    let data = parsed.data && typeof parsed.data === 'object' ? parsed.data : null;
    if (!data) {
        const call = (parsed.toolCalls ?? []).find((item) => item?.name === 'media_review');
        if (call?.arguments && typeof call.arguments === 'object') data = call.arguments;
    }
    if (!data && parsed.text) {
        const parsedText = parseJsonText(parsed.text);
        if (parsedText && typeof parsedText === 'object') data = parsedText;
    }
    const review = normalizeReview(data);
    const text = parsed.text || '';
    if (!review.summary && !review.problems.length && !review.tasks.length && !text.trim()) {
        return {
            ...empty,
            model: used,
            frames,
            error: parsed.refusal
                ? `The vision model refused: ${parsed.refusal}`
                : 'The vision model answered with nothing.',
        };
    }
    return {
        ok: true,
        model: used,
        text,
        data: review,
        frames,
        error: null,
    };
}

/**
 * The review as the text that the agent reads and passes on.
 * @param {object} result the answer of `reviewMedia`
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function mediaReviewText(result) {
    if (!result || typeof result !== 'object') return '';
    const lines = [];
    const model = String(result.model ?? '').trim();
    const frames = result.frames ?? null;
    if (model || frames) {
        const parts = [];
        if (model) parts.push(`by ${model}`);
        if (frames) {
            const sizes = frames.width && frames.height ? `, ${frames.width}x${frames.height}` : '';
            const total = frames.frames ? `, ${frames.sampled ?? 0} of ${frames.frames} frame(s)` : '';
            const duration = frames.duration ? `, ${frames.duration} ms` : '';
            parts.push(`${frames.mime ?? 'media'}${sizes}${total}${duration}`);
        }
        lines.push(`The media review (${parts.join('; ')}):`);
    }
    const data = result.data ?? null;
    const summary = String(data?.summary ?? '').trim();
    if (summary) lines.push('', summary);
    const problems = Array.isArray(data?.problems) ? data.problems : [];
    if (problems.length) {
        lines.push('', 'Problems:');
        for (const [index, item] of problems.entries()) {
            const where = String(item?.where ?? '').trim();
            const what = String(item?.what ?? '').trim();
            const why = String(item?.why ?? '').trim();
            const fix = String(item?.fix ?? '').trim();
            const head = `${index + 1}. ${where ? `${where}: ` : ''}${what}`;
            lines.push(head);
            if (why) lines.push(`   why: ${why}`);
            if (fix) lines.push(`   fix: ${fix}`);
        }
    } else if (data) {
        lines.push('', 'Problems: none named.');
    }
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    if (tasks.length) {
        lines.push('', 'Tasks:');
        for (const item of tasks) {
            const title = String(item?.title ?? '').trim();
            const detail = String(item?.detail ?? '').trim();
            const files = Array.isArray(item?.files) ? item.files.filter(Boolean) : [];
            lines.push(`- ${title || 'task'}: ${detail}${files.length ? ` (files: ${files.join(', ')})` : ''}`);
        }
    }
    if (!data && String(result.text ?? '').trim()) lines.push('', String(result.text).trim());
    return lines.join('\n').trim();
}
