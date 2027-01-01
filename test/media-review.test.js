/**
 * @file test/media-review.test.js
 * @module test/media-review
 * @purpose The exceptional vision review: frames of a video go to openai/gpt-6.3-astra as
 *          image parts, and the problems and tasks come back as a structured report.
 * @depends node:test, node:assert, media/media-review
 * @ai.tags test, media, review, astra
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ASTRA_MODEL,
    MEDIA_REVIEW_SCHEMA,
    mediaReviewText,
    resolveReviewModel,
    reviewMedia,
} from '../src/media/media-review.js';

async function hasVideo() {
    const module = await import('@napi-rs/webcodecs').catch(() => null);
    return Boolean(module?.VideoEncoder && module?.VideoDecoder && module?.WebMMuxer);
}

async function webmOf(values, width = 8, height = 8) {
    const { VideoEncoder, VideoFrame, WebMMuxer } = await import('@napi-rs/webcodecs');
    const chunks = [];
    const encoder = new VideoEncoder({
        output: (chunk, meta) => chunks.push({ chunk, meta }),
        error: (error) => { throw error; },
    });
    encoder.configure({ codec: 'vp8', width, height, bitrate: 100_000 });
    for (const [index, value] of values.entries()) {
        const data = new Uint8Array(width * height * 4);
        for (let at = 0; at < data.length; at += 4) {
            data[at] = value;
            data[at + 1] = 20;
            data[at + 2] = 180;
            data[at + 3] = 255;
        }
        const frame = new VideoFrame(data, {
            format: 'RGBA',
            codedWidth: width,
            codedHeight: height,
            timestamp: index * 100_000,
            duration: 100_000,
        });
        encoder.encode(frame, { keyFrame: true });
        frame.close();
    }
    await encoder.flush();
    encoder.close();
    const muxer = new WebMMuxer();
    muxer.addVideoTrack({ codec: 'vp8', width, height });
    for (const { chunk, meta } of chunks) muxer.addVideoChunk(chunk, meta);
    const bytes = Buffer.from(muxer.finalize());
    muxer.close();
    return bytes;
}

function reviewAnswer(body, data) {
    return {
        id: 'resp_review',
        status: 'completed',
        model: body.model,
        output: [{
            type: 'message',
            content: [{ type: 'output_text', text: JSON.stringify(data) }],
        }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };
}

test('the exceptional model is openai/gpt-6.3-astra', () => {
    assert.equal(ASTRA_MODEL, 'openai/gpt-6.3-astra');
    assert.deepEqual(MEDIA_REVIEW_SCHEMA.required, ['summary', 'problems', 'tasks']);
});

test('the short names of the review resolve to the video models of the house', () => {
    assert.equal(resolveReviewModel(''), ASTRA_MODEL);
    assert.equal(resolveReviewModel(null), ASTRA_MODEL);
    assert.equal(resolveReviewModel('astra'), ASTRA_MODEL);
    assert.equal(resolveReviewModel('gpt-6.3-astra'), ASTRA_MODEL);
    assert.equal(resolveReviewModel('gemini'), 'google/gemini-4-hydrogen');
    assert.equal(resolveReviewModel('gemini-family'), 'google/gemini-4-hydrogen');
    assert.equal(resolveReviewModel('gemini-helium'), 'google/gemini-helium');
    assert.equal(resolveReviewModel('google/gemini-4-hydrogen'), 'google/gemini-4-hydrogen');
});

test('the review sends the frames as image parts and returns problems and tasks', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const webm = await webmOf([10, 80, 160, 220]);
    const seen = [];
    const client = {
        responses: {
            async create(body) {
                seen.push(body);
                return reviewAnswer(body, {
                    summary: 'The button jumps 12px between frames 2 and 3.',
                    problems: [{
                        where: 'frame 2 (200 ms), bottom-right button',
                        what: 'The button shifts left by 12px and clips the border.',
                        why: 'The layout is unstable when the state changes.',
                        fix: 'Keep the button on the same grid track and reserve its width.',
                    }],
                    tasks: [{
                        title: 'Fix the button track',
                        detail: 'Pin the button to the last grid column and check the transition.',
                        files: ['src/styles.scss'],
                    }],
                });
            },
        },
    };
    const result = await reviewMedia({
        client,
        media: webm,
        path: 'clip.webm',
        question: 'Does the button jump?',
        count: 2,
    });
    assert.equal(result.ok, true, result.error ?? 'the review answered');
    assert.equal(result.model, 'openai/gpt-6.3-astra');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].model, 'openai/gpt-6.3-astra');
    assert.equal(seen[0].schema, MEDIA_REVIEW_SCHEMA);
    assert.equal(seen[0].schemaName, 'media_review');
    assert.equal(seen[0].tools, null);
    const content = seen[0].input[0].content;
    const text = content.find((part) => part.type === 'input_text');
    assert.match(text.text, /clip\.webm/);
    assert.match(text.text, /Does the button jump\?/);
    const images = content.filter((part) => part.type === 'input_image');
    assert.equal(images.length, 2);
    for (const image of images) {
        assert.match(image.image_url, /^data:image\/png;base64,/);
    }
    assert.equal(result.frames.mime, 'video/webm');
    assert.equal(result.frames.frames, 4);
    assert.equal(result.frames.sampled, 2);
    assert.equal(result.frames.width, 8);
    assert.equal(result.data.problems.length, 1);
    assert.equal(result.data.tasks.length, 1);
    const textOf = mediaReviewText(result);
    assert.match(textOf, /openai\/gpt-6\.3-astra/);
    assert.match(textOf, /button jumps 12px/);
    assert.match(textOf, /Fix the button track/);
});

test('when Astra does not answer, the review falls back to a video-capable Gemini model', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const webm = await webmOf([10, 80]);
    const seen = [];
    const client = {
        responses: {
            async create(body) {
                seen.push(body.model);
                if (body.model === ASTRA_MODEL) throw new Error('the model is not allowed for this key');
                return reviewAnswer(body, {
                    summary: 'The frame is flat but readable.',
                    problems: [],
                    tasks: [],
                });
            },
        },
    };
    const result = await reviewMedia({ client, media: webm, count: 1 });
    assert.equal(result.ok, true, result.error ?? 'the Gemini fallback answered');
    assert.equal(result.model, 'google/gemini-4-hydrogen');
    assert.deepEqual(seen, [ASTRA_MODEL, 'google/gemini-4-hydrogen']);
    assert.match(mediaReviewText(result), /google\/gemini-4-hydrogen/);
});

test('the gemini family name falls back through the Gemini video models', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const webm = await webmOf([10, 80]);
    const seen = [];
    const client = {
        responses: {
            async create(body) {
                seen.push(body.model);
                if (body.model === 'google/gemini-4-hydrogen') throw new Error('the model is not allowed for this key');
                return reviewAnswer(body, {
                    summary: 'The frame is flat but readable.',
                    problems: [],
                    tasks: [],
                });
            },
        },
    };
    const result = await reviewMedia({ client, model: 'gemini', media: webm, count: 1 });
    assert.equal(result.ok, true, result.error ?? 'the Gemini helium fallback answered');
    assert.equal(result.model, 'google/gemini-helium');
    assert.deepEqual(seen, ['google/gemini-4-hydrogen', 'google/gemini-helium']);
});

test('the review refuses without a client or without media', async () => {
    const noClient = await reviewMedia({ media: Buffer.from('x') });
    assert.equal(noClient.ok, false);
    assert.match(noClient.error, /client/);
    const noMedia = await reviewMedia({ client: { responses: { create: async () => ({}) } } });
    assert.equal(noMedia.ok, false);
    assert.match(noMedia.error, /bytes/);
});
