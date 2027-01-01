/**
 * @file src/media/browser-recording.js
 * @module media/browser-recording
 * @purpose The recording of a page in the Ego browser: the frames of the CDP screencast go
 *          into a video the vision models of the house can watch.
 *
 *   The Ego lite hands its pages to the session that already runs (`ego-browser nodejs`),
 *   and a screenshot sees one instant of a page. An animation, a transition, a hover or a
 *   layout jump lives between the instants: the page has to be recorded as a sequence of
 *   frames. The recorder opens an isolated task space, starts the screencast of the page
 *   over the Chrome DevTools Protocol, lets the page run for the asked time and stops the
 *   screencast. Every frame is a JPEG of the page; the frames are packed in memory into a
 *   WebM video (WebCodecs) or an animated GIF (sharp).
 *
 *   No temporary video is handed to the model: the recorded file lands in the working
 *   directory, and `reviewMedia` reads its frames back with the media facade.
 *
 * @depends node:path, node:os, node:fs/promises, node:child_process, utils/optional,
 *          media/animation
 * @usedBy u2ai-server/tools/browser, u2ai-webdev/stages/vision
 * @exports findEgoBrowser, egoBrowserCandidates, egoRecordingScript, encodeFramesToWebm,
 *          encodeRecordedFrames, recordEgoVideo, EGO_RECORDING_EXTENSIONS
 * @ai.tags media, browser, ego, recording, video, webm, animation
 * @ai.hint io
 * @changed 2027-01-01 Запись страницы Ego-браузера: CDP screencast, WebM через WebCodecs
 *   и GIF через sharp.
 */

import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';

import { loadOptional } from '../utils/optional.js';
import { writeAnimation } from './animation.js';

/** The formats a recording can be written in. */
export const EGO_RECORDING_EXTENSIONS = Object.freeze(['.webm', '.gif']);

/**
 * Whether stat reports an existing file.
 * @param {string} filePath
 * @returns {Promise<boolean>}
 * @ai.hint io
 */
async function isFile(filePath) {
    try {
        return (await stat(filePath)).isFile();
    } catch {
        return false;
    }
}

/**
 * The places the `ego-browser` command may live.
 *
 * The command of the Ego browser runtime is `ego-browser` (not `ego`, the window of the
 * browser). On Windows the executable lives in the active version directory of the install;
 * on macOS and Linux it is usually on PATH or in `~/.local/bin`.
 * @param {string|null} configured
 * @param {object} env
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function egoBrowserCandidates(configured = null, env = process.env) {
    if (configured && String(configured).trim()) return [String(configured).trim()];
    const names = process.platform === 'win32'
        ? ['ego-browser.exe', 'ego-browser.cmd', 'ego-browser.bat', 'ego-browser']
        : ['ego-browser'];
    const out = [];
    const push = (dir) => {
        if (!dir) return;
        for (const name of names) {
            const candidate = path.join(dir, name);
            if (!out.includes(candidate)) out.push(candidate);
        }
    };
    for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
        if (dir.trim()) push(dir.trim());
    }
    const home = env.HOME || env.USERPROFILE || os.homedir();
    if (home) {
        push(path.join(home, '.local', 'bin'));
        push(path.join(home, '.local', 'share', 'ego'));
        push(path.join(home, '.local', 'share', 'ego', 'active_version_dir'));
        push(path.join(home, 'Applications', 'ego lite.app', 'Contents', 'MacOS'));
    }
    if (process.platform === 'win32') {
        const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
        for (const root of roots) {
            push(path.join(root, 'Citro Labs', 'ego lite', 'Application'));
            push(path.join(root, 'ego'));
        }
    }
    return out;
}

/**
 * Find the `ego-browser` command of the Ego lite runtime.
 * @param {{ executable?: string|null, env?: object, exists?: Function }} [options]
 * @returns {Promise<string|null>}
 * @exports
 * @ai.hint io
 */
export async function findEgoBrowser({ executable = null, env = process.env, exists = isFile } = {}) {
    for (const candidate of egoBrowserCandidates(executable, env)) {
        if (await exists(candidate)) return candidate;
    }
    return null;
}

/**
 * The script `ego-browser nodejs` runs for one recording.
 *
 * The script creates an isolated task space, opens the page in its first tab, turns on the
 * CDP screencast and writes every frame as `frame-NNNN.jpg` beside a `manifest.json` with
 * the timestamps. The task space is finished in `finally`, so a failed page never leaves a
 * window behind.
 * @param {{ framesDir: string, url: string, width?: number, height?: number, quality?: number,
 *   durationMs?: number, maxFrames?: number, fps?: number|null, taskName?: string }} options
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function egoRecordingScript({
    framesDir,
    url,
    width = 1280,
    height = 720,
    quality = 80,
    durationMs = 3000,
    maxFrames = 600,
    fps = 30,
    taskName = `u2ai-record-${Date.now().toString(36)}`,
} = {}) {
    const w = Math.max(2, Math.round(Number(width) || 1280) - ((Math.round(Number(width) || 1280)) % 2));
    const h = Math.max(2, Math.round(Number(height) || 720) - ((Math.round(Number(height) || 720)) % 2));
    const q = Math.max(1, Math.min(100, Math.round(Number(quality) || 80)));
    const duration = Math.max(100, Math.min(60_000, Math.round(Number(durationMs) || 3000)));
    const cap = Math.max(2, Math.min(3600, Math.round(Number(maxFrames) || 600)));
    const rate = Math.max(1, Math.min(60, Math.round(Number(fps) || 30)));
    const constants = JSON.stringify({
        framesDir,
        url,
        width: w,
        height: h,
        quality: q,
        durationMs: duration,
        maxFrames: cap,
        fps: rate,
        taskName,
    });
    return `
const C = ${constants};
const fs = await import('node:fs/promises');
const path = await import('node:path');
const manifestPath = path.join(C.framesDir, 'manifest.json');
const result = { frames: [], width: C.width, height: C.height, url: C.url, error: null, startedAt: Date.now() };
let task = null;
let page = null;
try {
    task = typeof createTaskSpace === 'function'
        ? await createTaskSpace(C.taskName)
        : await taskSpaces.useOrCreate(C.taskName);
    page = task && typeof task.page === 'function' ? task.page('p1') : globalThis.page;
    if (!page) throw new Error('the Ego task space has no page');
    await page.cdp('Emulation.setDeviceMetricsOverride', {
        width: C.width, height: C.height, deviceScaleFactor: 1, mobile: false,
    });
    await page.goto('about:blank');
    await page.cdp('Page.enable');
    await page.cdp('Page.startScreencast', {
        format: 'jpeg', quality: C.quality, maxWidth: C.width, maxHeight: C.height, everyNthFrame: 1,
    });
    let seq = 0;
    const minGap = Math.max(1, Math.floor(1000 / C.fps));
    let lastSavedAt = 0;
    let navigated = false;
    let deadline = null;
    let navigationError = null;
    const navigation = Promise.resolve(page.goto(C.url)).then(() => {
        navigated = true;
    }).catch((error) => {
        navigationError = error && error.message ? error.message : String(error);
        navigated = true;
    });
    const saveFrame = async (data, at) => {
        if (!data || seq >= C.maxFrames) return;
        const file = 'frame-' + String(seq).padStart(4, '0') + '.jpg';
        await fs.writeFile(path.join(C.framesDir, file), Buffer.from(data, 'base64'));
        result.frames.push({ file, at });
        seq += 1;
    };
    const drain = async () => {
        const events = await page.events();
        if (!Array.isArray(events)) return;
        for (const event of events) {
            if (event && event.method === 'Page.screencastFrame' && event.params && event.params.data) {
                const at = Date.now();
                if (!lastSavedAt || at - lastSavedAt >= minGap) {
                    const before = seq;
                    await saveFrame(event.params.data, at);
                    if (seq > before) lastSavedAt = at;
                }
                const sessionId = event.params.sessionId;
                await page.cdp('Page.screencastFrameAck', { sessionId }).catch(() => {});
            }
        }
    };
    while (true) {
        await drain();
        if (navigated && deadline === null) {
            deadline = Date.now() + C.durationMs;
            result.navigatedAt = Date.now();
        }
        if (deadline !== null && Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await navigation;
    result.navigationError = navigationError;
    await page.cdp('Page.stopScreencast').catch(() => {});
    await drain().catch(() => {});
    if (navigationError) throw new Error('the page did not open: ' + navigationError);
    const last = result.frames.length ? result.frames[result.frames.length - 1].at : 0;
    const end = Date.now();
    if (!last || end - last > 120) {
        try {
            const shot = await page.cdp('Page.captureScreenshot', { format: 'jpeg', quality: C.quality });
            if (shot && shot.data) await saveFrame(shot.data, end);
        } catch {}
    }
    if (!result.frames.length) throw new Error('the screencast gave no frames');
    result.finishedAt = Date.now();
} catch (error) {
    result.error = error && error.message ? error.message : String(error);
    result.finishedAt = Date.now();
} finally {
    try {
        await fs.writeFile(manifestPath, JSON.stringify(result));
    } catch {}
    try {
        if (task && typeof task.finish === 'function') await task.finish({ keep: [] });
        else if (typeof taskSpaces !== 'undefined' && taskSpaces && typeof taskSpaces.complete === 'function') {
            await taskSpaces.complete(C.taskName, { keep: false });
        }
    } catch {}
}
if (result.error) {
    console.error('u2ai-record: ' + result.error);
    process.exitCode = 1;
}
`;
}

/**
 * The command that runs the script of the recording through `ego-browser nodejs`.
 * @param {string} executable
 * @param {object} env
 * @returns {{ file: string, args: string[], shell: boolean }}
 * @ai.hint pure
 */
function egoCommand(executable, env = process.env) {
    const isWindows = process.platform === 'win32';
    const ext = path.extname(executable).toLowerCase();
    if (isWindows && (ext === '.cmd' || ext === '.bat')) {
        return {
            file: env.ComSpec || env.COMSPEC || 'cmd.exe',
            args: ['/d', '/s', '/c', `"${executable}" nodejs`],
            shell: false,
        };
    }
    return { file: executable, args: ['nodejs'], shell: false };
}

/**
 * Run the recording script in the Ego runtime and wait for the answer.
 * @param {{ executable: string, script: string, timeoutMs?: number, env?: object, cwd?: string }} options
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 * @ai.hint io
 */
function runEgoScript({ executable, script, timeoutMs = 60_000, env = process.env, cwd = process.cwd() }) {
    const command = egoCommand(executable, env);
    return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        const child = spawn(command.file, command.args, {
            cwd,
            env,
            shell: command.shell,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        const timer = setTimeout(() => {
            timedOut = true;
            try { child.kill(); } catch {}
        }, Math.max(1000, timeoutMs));
        timer.unref?.();
        child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
        });
        child.on('close', (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code: code ?? null, stdout, stderr, timedOut });
        });
        try {
            child.stdin?.end(script);
        } catch {}
    });
}

/**
 * The timestamps and delays of the frames.
 *
 * The screencast can deliver several frames with the same millisecond. The frames are laid
 * on a strictly growing time line, and the last frame is held until the end of the
 * recording so a page that stops animating still keeps the asked duration.
 * @param {Array<{ at?: number }>} frames
 * @param {{ durationMs?: number|null, fps?: number|null }} [options]
 * @returns {{ stamps: number[], delays: number[], duration: number }}
 * @ai.hint pure
 */
function frameTimeline(frames, { durationMs = null, fps = null } = {}) {
    const times = frames.map((frame, index) => {
        const value = Number(frame?.at);
        return Number.isFinite(value) && value >= 0 ? value : index;
    });
    const first = times.length ? Math.min(...times) : 0;
    const stamps = [];
    let previous = -1;
    for (const time of times) {
        let rel = Math.max(0, time - first);
        if (rel <= previous) rel = previous + 1;
        stamps.push(rel);
        previous = rel;
    }
    const wanted = Number(durationMs);
    let duration = stamps.length ? stamps[stamps.length - 1] : 0;
    if (Number.isFinite(wanted) && wanted > duration + 1) duration = Math.round(wanted);
    const delays = stamps.map((stamp, index) => {
        const next = index + 1 < stamps.length ? stamps[index + 1] : duration;
        return Math.max(1, Math.round(next - stamp));
    });
    if (!stamps.length) return { stamps: [], delays: [], duration: 0 };
    const tail = stamps.length ? duration - stamps[stamps.length - 1] : 0;
    if (tail > 0) {
        // The last frame is held to the end: the timeline gets one more stamp for it.
        stamps.push(duration);
        delays[delays.length - 1] = Math.max(1, Math.round(tail));
        delays.push(Math.max(1, Math.round(1000 / (Number(fps) || 30))));
        return { stamps, delays, duration, held: true };
    }
    return { stamps, delays, duration, held: false };
}

/**
 * Pack recorded JPEG frames into a WebM video with WebCodecs.
 * @param {{ frames: Array<{ data: Buffer, at?: number }>, width?: number|null,
 *   height?: number|null, durationMs?: number|null, fps?: number|null, bitrate?: number|null }} options
 * @returns {Promise<{ ok: boolean, data: Buffer|null, format: string, frames: number,
 *   width: number|null, height: number|null, duration: number, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function encodeFramesToWebm({
    frames = [],
    width = null,
    height = null,
    durationMs = null,
    fps = null,
    bitrate = null,
} = {}) {
    const list = (Array.isArray(frames) ? frames : []).filter((frame) => Buffer.isBuffer(frame?.data) && frame.data.length);
    const fail = (error) => ({
        ok: false, data: null, format: 'webm', frames: list.length,
        width: null, height: null, duration: 0, error,
    });
    if (!list.length) return fail('the frames of the recording are needed');
    const module = await loadOptional('@napi-rs/webcodecs');
    const codecs = module && module.VideoEncoder ? module : (module?.default ?? module);
    if (!codecs?.VideoEncoder || !codecs?.VideoFrame || !codecs?.WebMMuxer) {
        return fail('the WebCodecs library is not installed: record as .gif or install @napi-rs/webcodecs');
    }
    const sharpModule = await import('sharp').catch(() => null);
    const sharp = sharpModule?.default ?? sharpModule;
    if (!sharp) return fail('sharp is not installed: the frames cannot be read');
    try {
        const first = await sharp(list[0].data).metadata();
        let w = Number.isFinite(Number(width)) && Number(width) > 0 ? Math.round(Number(width)) : Number(first.width) || 0;
        let h = Number.isFinite(Number(height)) && Number(height) > 0 ? Math.round(Number(height)) : Number(first.height) || 0;
        w -= w % 2;
        h -= h % 2;
        if (w < 2 || h < 2) return fail('the frames have no usable size');
        const timeline = frameTimeline(list, { durationMs, fps });
        const total = timeline.stamps.length;
        const chunks = [];
        let encodeError = null;
        const encoder = new codecs.VideoEncoder({
            output: (chunk, meta) => chunks.push({ chunk, meta }),
            error: (error) => { encodeError = error; },
        });
        const rate = Number(fps) > 0 ? Math.round(Number(fps)) : 30;
        const targetBitrate = Number.isFinite(Number(bitrate)) && Number(bitrate) > 0
            ? Math.round(Number(bitrate))
            : Math.max(500_000, Math.min(4_000_000, Math.round(w * h * 2)));
        encoder.configure({ codec: 'vp8', width: w, height: h, bitrate: targetBitrate, framerate: rate });
        let lastRgba = null;
        for (let index = 0; index < total; index += 1) {
            if (encodeError) break;
            const source = list[Math.min(index, list.length - 1)];
            const rgba = index >= list.length && lastRgba
                ? lastRgba
                : await sharp(source.data)
                    .resize(w, h, { fit: 'fill' })
                    .ensureAlpha()
                    .raw()
                    .toBuffer();
            lastRgba = rgba;
            const stamp = timeline.stamps[index];
            const next = index + 1 < total ? timeline.stamps[index + 1] : stamp + Math.max(1, Math.round(1000 / rate));
            const timestamp = Math.round(stamp * 1000);
            const duration = Math.max(1000, Math.round((next - stamp) * 1000));
            const frame = new codecs.VideoFrame(rgba, {
                format: 'RGBA',
                codedWidth: w,
                codedHeight: h,
                timestamp,
                duration,
            });
            encoder.encode(frame, { keyFrame: index === 0 || index % 60 === 0 });
            frame.close();
            if (typeof encoder.encodeQueueSize === 'number') {
                while (encoder.encodeQueueSize > 8 && !encodeError) {
                    await new Promise((resolve) => setTimeout(resolve, 5));
                }
            }
            if (index % 4 === 0) await new Promise((resolve) => setImmediate(resolve));
        }
        await encoder.flush();
        encoder.close();
        if (encodeError) return fail(encodeError?.message ?? String(encodeError));
        if (!chunks.length) return fail('the video encoder produced no chunks');
        const muxer = new codecs.WebMMuxer();
        muxer.addVideoTrack({ codec: 'vp8', width: w, height: h });
        for (const { chunk, meta } of chunks) muxer.addVideoChunk(chunk, meta);
        const bytes = Buffer.from(muxer.finalize());
        muxer.close();
        return {
            ok: true,
            data: bytes,
            format: 'webm',
            frames: list.length,
            width: w,
            height: h,
            duration: timeline.duration,
            error: null,
        };
    } catch (error) {
        return fail(error?.message ?? String(error));
    }
}

/**
 * Pack the recorded frames into the file format the path asks for.
 *
 * `.webm` goes through WebCodecs (VP8); `.gif` goes through sharp. Both are readable by
 * the media facade and by the vision review of the house.
 * @param {{ frames: Array<{ data: Buffer, at?: number }>, output?: string, format?: string|null,
 *   width?: number|null, height?: number|null, durationMs?: number|null, fps?: number|null }} options
 * @returns {Promise<{ ok: boolean, data: Buffer|null, format: string, frames: number,
 *   width: number|null, height: number|null, duration: number, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function encodeRecordedFrames({
    frames = [],
    output = '',
    format = null,
    width = null,
    height = null,
    durationMs = null,
    fps = null,
} = {}) {
    const kind = String(format ?? (path.extname(String(output ?? '')).replace(/^\./, '') || 'webm'))
        .trim()
        .toLowerCase();
    if (kind === 'webm') {
        return await encodeFramesToWebm({ frames, width, height, durationMs, fps });
    }
    if (kind === 'gif') {
        const list = (Array.isArray(frames) ? frames : []).filter((frame) => Buffer.isBuffer(frame?.data) && frame.data.length);
        if (!list.length) {
            return { ok: false, data: null, format: 'gif', frames: 0, width: null, height: null, duration: 0, error: 'the frames of the recording are needed' };
        }
        const timeline = frameTimeline(list, { durationMs, fps });
        const delays = timeline.delays.slice(0, list.length);
        const written = await writeAnimation({
            frames: list.map((frame) => frame.data),
            delays,
            loop: 0,
            format: 'gif',
            width: width || null,
            height: height || null,
        });
        if (!written.ok) {
            return {
                ok: false, data: null, format: 'gif', frames: list.length,
                width: null, height: null, duration: timeline.duration, error: written.error,
            };
        }
        return {
            ok: true,
            data: Buffer.from(String(written.bytes ?? ''), 'base64'),
            format: 'gif',
            frames: written.frames ?? list.length,
            width: width || null,
            height: height || null,
            duration: timeline.duration,
            error: null,
        };
    }
    return {
        ok: false, data: null, format: kind, frames: 0, width: null, height: null, duration: 0,
        error: `the format ".${kind}" is not written: use .webm or .gif`,
    };
}

/**
 * Record a page in the Ego browser.
 *
 * The task space is isolated under a unique name; the screencast frames are written to a
 * temporary directory and packed into `output`. The returned object names the file, its
 * size and the number of frames. `runner` and `encode` are replaceable for the tests: the
 * offline tests never launch a browser.
 * @param {{ url: string, output: string, durationMs?: number, width?: number, height?: number,
 *   quality?: number, maxFrames?: number, fps?: number|null, taskName?: string,
 *   executable?: string|null, env?: object, cwd?: string, timeoutMs?: number,
 *   runner?: Function|null, encode?: Function|null }} options
 * @returns {Promise<{ path: string, bytes: number, frames: number, duration: number,
 *   width: number|null, height: number|null, format: string, url: string, engine: string,
 *   stderr: string }>}
 * @exports
 * @ai.hint io
 */
export async function recordEgoVideo({
    url,
    output,
    durationMs = 3000,
    width = 1280,
    height = 720,
    quality = 80,
    maxFrames = null,
    fps = null,
    taskName = null,
    executable = null,
    env = process.env,
    cwd = process.cwd(),
    timeoutMs = null,
    runner = null,
    encode = null,
} = {}) {
    const address = String(url ?? '').trim();
    if (!address) throw new Error('The address of the page to record is needed.');
    const target = path.resolve(String(output ?? ''));
    if (!output) throw new Error('The path of the recording is needed.');
    const ext = path.extname(target).toLowerCase() || '.webm';
    if (!EGO_RECORDING_EXTENSIONS.includes(ext)) {
        throw new Error(`The recording format ${ext} is not supported: use .webm or .gif.`);
    }
    const duration = Math.max(100, Math.min(60_000, Math.round(Number(durationMs) || 3000)));
    const w = Math.max(2, Math.round(Number(width) || 1280) - ((Math.round(Number(width) || 1280)) % 2));
    const h = Math.max(2, Math.round(Number(height) || 720) - ((Math.round(Number(height) || 720)) % 2));
    const cap = Number.isFinite(Number(maxFrames)) && Number(maxFrames) >= 2
        ? Math.min(3600, Math.round(Number(maxFrames)))
        : Math.max(60, Math.min(1800, Math.ceil(duration * (Number(fps) > 0 ? Number(fps) : 30) / 1000) + 30));
    const rate = Number(fps) > 0 ? Math.max(1, Math.min(60, Math.round(Number(fps)))) : 30;
    const name = String(taskName ?? '').trim() || `u2ai-record-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const framesDir = await mkdtemp(path.join(os.tmpdir(), 'u2ai-record-'));
    const budget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.round(Number(timeoutMs))
        : duration + 45_000;
    let stderr = '';
    try {
        const script = egoRecordingScript({
            framesDir,
            url: address,
            width: w,
            height: h,
            quality,
            durationMs: duration,
            maxFrames: cap,
            fps: rate,
            taskName: name,
        });
        if (typeof runner === 'function') {
            const result = await runner({ script, framesDir, executable, timeoutMs: budget, env, cwd });
            stderr = String(result?.stderr ?? '');
            if (result?.timedOut) throw new Error(`The Ego browser did not finish the recording in ${Math.round(budget / 1000)} s.`);
        } else {
            const found = await findEgoBrowser({ executable, env });
            if (!found) {
                throw new Error('ego-browser is not in PATH. Install Ego Lite (https://lite.ego.app/) or set browser.egoBrowser.');
            }
            const result = await runEgoScript({ executable: found, script, timeoutMs: budget, env, cwd });
            stderr = String(result?.stderr ?? '');
            if (result?.timedOut) throw new Error(`The Ego browser did not finish the recording in ${Math.round(budget / 1000)} s.`);
        }
        const manifest = await readFile(path.join(framesDir, 'manifest.json'), 'utf8')
            .then((text) => JSON.parse(text))
            .catch(() => null);
        if (!manifest) {
            const detail = stderr.trim().slice(0, 600);
            throw new Error(`The Ego browser gave no recording manifest${detail ? `: ${detail}` : '.'}`);
        }
        if (manifest.error) {
            throw new Error(`The Ego recording failed: ${manifest.error}`);
        }
        const entries = Array.isArray(manifest.frames) ? manifest.frames : [];
        if (!entries.length) throw new Error('The Ego screencast captured no frames.');
        const frames = [];
        for (const entry of entries) {
            const file = path.basename(String(entry?.file ?? ''));
            if (!file) continue;
            const data = await readFile(path.join(framesDir, file)).catch(() => null);
            if (!data?.length) continue;
            frames.push({ data, at: Number(entry?.at) || 0 });
        }
        if (!frames.length) throw new Error('The Ego screencast captured no readable frames.');
        const encoder = typeof encode === 'function' ? encode : encodeRecordedFrames;
        const encoded = await encoder({
            frames,
            output: target,
            format: ext.slice(1),
            width: null,
            height: null,
            durationMs: duration,
            fps: rate,
        });
        if (!encoded?.ok || !encoded.data) {
            throw new Error(encoded?.error ?? 'The recorded frames could not be packed into a video.');
        }
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, encoded.data);
        const info = await stat(target);
        return {
            path: target,
            bytes: info.size,
            frames: Number(encoded.frames) || frames.length,
            duration: Number(encoded.duration) || duration,
            width: encoded.width ?? manifest.width ?? w,
            height: encoded.height ?? manifest.height ?? h,
            format: encoded.format ?? ext.slice(1),
            url: address,
            engine: 'ego-browser',
            stderr,
        };
    } finally {
        await rm(framesDir, { recursive: true, force: true }).catch(() => {});
    }
}
