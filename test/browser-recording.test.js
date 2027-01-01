/**
 * @file test/browser-recording.test.js
 * @module test/browser-recording
 * @purpose The recording of a page in the Ego browser: the script of the screencast, the
 *          packing of the frames into WebM/GIF and the host flow without a browser.
 * @depends node:test, node:assert, media/browser-recording, media/code-media
 * @ai.tags test, media, browser, ego, recording, webm
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

import {
    egoBrowserCandidates,
    egoRecordingScript,
    encodeRecordedFrames,
    findEgoBrowser,
    recordEgoVideo,
} from '../src/media/browser-recording.js';
import { mediaFrames } from '../src/media/code-media.js';

async function hasVideo() {
    const module = await import('@napi-rs/webcodecs').catch(() => null);
    return Boolean(module?.VideoEncoder && module?.VideoDecoder && module?.WebMMuxer);
}

async function jpegOf(color, width = 16, height = 16) {
    const rgba = Buffer.alloc(width * height * 4);
    for (let at = 0; at < rgba.length; at += 4) {
        rgba[at] = color;
        rgba[at + 1] = 40;
        rgba[at + 2] = 200;
        rgba[at + 3] = 255;
    }
    return await sharp(rgba, { raw: { width, height, channels: 4 } }).jpeg({ quality: 80 }).toBuffer();
}

test('the ego-browser command is looked up on PATH and in the install folders', async () => {
    const candidates = egoBrowserCandidates(null, { PATH: '/usr/bin', HOME: '/home/u' });
    assert.ok(candidates.some((item) => path.basename(item).startsWith('ego-browser')));
    assert.ok(candidates.some((item) => item.includes(path.join('.local', 'bin'))));
    const found = await findEgoBrowser({
        env: { PATH: '/usr/bin' },
        exists: async (file) => file === path.join('/usr/bin', 'ego-browser'),
    });
    assert.equal(found, path.join('/usr/bin', 'ego-browser'));
    const configured = await findEgoBrowser({
        executable: '/opt/ego-browser',
        exists: async (file) => file === '/opt/ego-browser',
    });
    assert.equal(configured, '/opt/ego-browser');
    assert.equal(await findEgoBrowser({ env: { PATH: '/nothing' }, exists: async () => false }), null);
});

test('the recording script starts and stops the CDP screencast in an isolated task space', () => {
    const script = egoRecordingScript({
        framesDir: 'C:/tmp/frames',
        url: 'http://127.0.0.1:5173/',
        width: 641,
        height: 361,
        quality: 75,
        durationMs: 1200,
        maxFrames: 80,
        taskName: 'record-test',
    });
    assert.match(script, /Page\.startScreencast/);
    assert.match(script, /Page\.screencastFrameAck/);
    assert.match(script, /Page\.stopScreencast/);
    assert.match(script, /createTaskSpace/);
    assert.match(script, /task\.finish\(\{ keep: \[\] \}\)/);
    assert.match(script, /record-test/);
    assert.match(script, /http:\/\/127\.0\.0\.1:5173\//);
    assert.match(script, /"width":640/);
    assert.match(script, /"height":360/);
    assert.match(script, /"durationMs":1200/);
    assert.match(script, /"maxFrames":80/);
});

test('recorded frames are packed into a WebM the media facade reads', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const frames = [
        { data: await jpegOf(20), at: 1000 },
        { data: await jpegOf(120), at: 1100 },
        { data: await jpegOf(220), at: 1200 },
    ];
    const encoded = await encodeRecordedFrames({ frames, format: 'webm', durationMs: 500, fps: 30 });
    assert.equal(encoded.ok, true, encoded.error ?? 'the webm is encoded');
    assert.equal(encoded.format, 'webm');
    assert.ok(encoded.data.length > 0);
    assert.equal(encoded.width, 16);
    assert.equal(encoded.height, 16);
    assert.ok(encoded.duration >= 500);
    const read = await mediaFrames({ media: encoded.data, count: 3 });
    assert.equal(read.ok, true, read.error ?? 'the webm is decoded');
    assert.ok(read.images.length >= 2);
    assert.equal(read.images[0].width, 16);
    assert.equal(read.images[0].height, 16);
});

test('recorded frames are packed into an animated GIF', async () => {
    const frames = [
        { data: await jpegOf(20), at: 0 },
        { data: await jpegOf(200), at: 120 },
    ];
    const encoded = await encodeRecordedFrames({ frames, format: 'gif', durationMs: 300 });
    assert.equal(encoded.ok, true, encoded.error ?? 'the gif is encoded');
    assert.equal(encoded.format, 'gif');
    assert.equal(encoded.data.subarray(0, 3).toString('ascii'), 'GIF');
    const read = await mediaFrames({ media: encoded.data, count: 2 });
    assert.equal(read.ok, true, read.error ?? 'the gif is decoded');
    assert.equal(read.images.length, 2);
});

test('the host flow reads the manifest, packs the frames and writes the movie', async (t) => {
    if (!await hasVideo()) {
        t.skip('webcodecs video is not installed');
        return;
    }
    const dir = await mkdtemp(path.join(os.tmpdir(), 'u2ai-record-test-'));
    const output = path.join(dir, 'page.webm');
    const seen = [];
    try {
        const recorded = await recordEgoVideo({
            url: 'http://127.0.0.1:9/index.html',
            output,
            durationMs: 600,
            width: 32,
            height: 24,
            runner: async ({ script, framesDir }) => {
                seen.push(script);
                const manifest = { frames: [], width: 32, height: 24, url: 'http://127.0.0.1:9/index.html', error: null };
                for (const [index, color] of [10, 90, 180, 240].entries()) {
                    const file = `frame-${String(index).padStart(4, '0')}.jpg`;
                    await writeFile(path.join(framesDir, file), await jpegOf(color, 32, 24));
                    manifest.frames.push({ file, at: 5000 + index * 100 });
                }
                await writeFile(path.join(framesDir, 'manifest.json'), JSON.stringify(manifest));
                return { code: 0, stdout: '', stderr: '' };
            },
        });
        assert.equal(recorded.path, output);
        assert.equal(recorded.engine, 'ego-browser');
        assert.equal(recorded.format, 'webm');
        assert.ok(recorded.frames >= 4);
        assert.ok(recorded.bytes > 0);
        assert.equal(recorded.width, 32);
        assert.equal(recorded.height, 24);
        assert.equal(seen.length, 1);
        assert.match(seen[0], /Page\.startScreencast/);
        const bytes = await readFile(output);
        assert.equal(bytes.length, recorded.bytes);
        const read = await mediaFrames({ media: bytes, count: 2 });
        assert.equal(read.ok, true, read.error ?? 'the written movie is read');
        assert.equal(read.images[0].width, 32);
        assert.equal(read.images[0].height, 24);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a recording without frames or with a broken manifest fails with a clear message', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'u2ai-record-test-'));
    try {
        await assert.rejects(
            () => recordEgoVideo({
                url: 'http://127.0.0.1:9/',
                output: path.join(dir, 'page.webm'),
                durationMs: 200,
                runner: async () => ({ code: 0, stdout: '', stderr: '' }),
            }),
            /no recording manifest/,
        );
        await assert.rejects(
            () => recordEgoVideo({
                url: 'http://127.0.0.1:9/',
                output: path.join(dir, 'page.webm'),
                durationMs: 200,
                runner: async ({ framesDir }) => {
                    await writeFile(path.join(framesDir, 'manifest.json'), JSON.stringify({ frames: [], error: 'the page failed' }));
                    return { code: 1, stdout: '', stderr: 'the page failed' };
                },
            }),
            /the page failed/,
        );
        await assert.rejects(
            () => recordEgoVideo({
                url: 'http://127.0.0.1:9/',
                output: path.join(dir, 'page.avi'),
                durationMs: 200,
                runner: async () => ({ code: 0 }),
            }),
            /not supported/,
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
