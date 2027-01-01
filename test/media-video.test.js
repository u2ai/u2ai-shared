/**
 * @file test/media-video.test.js
 * @module test/media-video
 * @purpose The video side of the media facade: a WebM/MP4/MKV file is probed and its frames
 *          are sampled through WebCodecs and come back as PNG data URLs.
 * @depends node:test, node:assert, media/code-media, media/image-size
 * @ai.tags test, media, video, webcodecs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { mediaDecode, mediaFrames, mediaInfo } from '../src/media/code-media.js';
import { detectMediaMime } from '../src/media/image-size.js';

async function hasVideo() {
    const module = await import('@napi-rs/webcodecs').catch(() => null);
    return Boolean(module?.VideoEncoder && module?.VideoDecoder && module?.WebMMuxer);
}

/**
 * A tiny VP8 WebM: `values` are the red levels of the frames.
 * @param {number[]} values
 * @param {number} width
 * @param {number} height
 * @returns {Promise<Buffer>}
 */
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
            data[at + 1] = 40;
            data[at + 2] = 200;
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

test('a video is detected by its bytes and its name', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const webm = await webmOf([10, 80]);
    assert.equal(detectMediaMime('clip.webm', webm), 'video/webm');
    assert.equal(detectMediaMime('clip.webm', null), 'video/webm');
    assert.equal(detectMediaMime('clip.mp4', null), 'video/mp4');
    assert.equal(detectMediaMime('clip.mkv', null), 'video/x-matroska');
});

test('the info of a video carries the frame, the duration and the mime', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const webm = await webmOf([10, 80, 160, 220]);
    const info = await mediaInfo({ media: webm.toString('base64') });
    assert.equal(info.ok, true);
    assert.equal(info.mime, 'video/webm');
    assert.equal(info.width, 8);
    assert.equal(info.height, 8);
    assert.equal(info.duration, 400);
});

test('the frames of a video are sampled evenly and carry PNG data URLs', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const webm = await webmOf([10, 80, 160, 220]);
    const answer = await mediaFrames({ media: webm.toString('base64'), count: 2 });
    assert.equal(answer.ok, true, answer.error ?? 'frames are decoded');
    assert.equal(answer.frames, 4);
    assert.equal(answer.duration, 400);
    assert.deepEqual(answer.delays, [100, 100, 100, 100]);
    assert.equal(answer.images.length, 2);
    assert.deepEqual(answer.images.map((image) => image.index), [0, 3]);
    for (const image of answer.images) {
        assert.equal(image.width, 8);
        assert.equal(image.height, 8);
        assert.equal(image.duration, 100_000);
        assert.match(image.dataUrl, /^data:image\/png;base64,/);
        assert.ok(Buffer.from(image.png, 'base64').length > 0);
    }
    // The exact times pick the nearest frames.
    const timed = await mediaFrames({ media: webm.toString('base64'), times: [210] });
    assert.equal(timed.ok, true);
    assert.deepEqual(timed.images.map((image) => image.index), [2]);
});

test('the first frame of a video is decoded by media.decode', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const webm = await webmOf([10, 80]);
    const answer = await mediaDecode({ image: webm.toString('base64') });
    assert.equal(answer.ok, true, answer.error ?? 'the first frame is decoded');
    assert.equal(answer.format, 'video/webm');
    assert.equal(answer.width, 8);
    assert.equal(answer.height, 8);
    assert.match(answer.dataUrl, /^data:image\/png;base64,/);
});
