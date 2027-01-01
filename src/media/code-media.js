/**
 * @file src/media/code-media.js
 * @module media/code-media
 * @purpose The media of the house, reachable from the code of the model: the decoding of a
 *          picture and of a video, and the frames of an animation.
 *
 *   Программа модели работает с картинками и с видео. Раньше она могла только сравнить
 *   две картинки (`pixels`) и прочитать их метаданные. Теперь у неё есть **WebCodecs**:
 *   декодер, который понимает и видео, и анимации, и форматы, которых нет у sharp.
 *
 *   **Фасад плоских данных.** Как `pixels`, `colors` и `formats`: у библиотеки нет
 *   «сырых» членов, программа зовёт операцию по имени и передаёт плоские данные.
 *   Ничего нативного через границу не идёт, и разворачивать ответ нечего.
 *
 *   - **`decode`** — картинка или кадр видео в пиксели. Байты входят в base64 и выходят
 *     в base64.
 *   - **`info`** — что это за файл: формат, кадр, число кадров анимации.
 *   - **`frames`** — кадры анимации: их число, задержки и сами кадры по выбору.
 *
 *   **Библиотека не обязана быть.** `@napi-rs/webcodecs` — это optional-зависимость:
 *   пакет без неё работает, а операция отвечает отказом с внятным текстом. Без
 *   WebCodecs остаётся `pixels`, и анимации читаются sharp'ом.
 *
 *   **Почему не нативный доступ.** `ImageDecoder`, `VideoEncoder` и `VideoDecoder`
 *   бросают при вызове без `new`, а мост библиотек зовёт члены именно так. Поэтому
 *   нативный путь — это отдельная работа над мостом, а пока фасад отвечает данными.
 *
 * @depends media/image-size, utils/optional
 * @usedBy u2ai-webdev/agent/tools
 * @exports MEDIA_NAMES, MEDIA_FUNCTIONS, mediaDecode, mediaInfo, mediaFrames, mediaEncode
 * @ai.tags house, code-mode, media, webcodecs, video, animation
 * @ai.hint io
 * @changed 2026-12-02 Фасад WebCodecs: декодер, сведения о файле и кадры анимации.
 * @changed 2026-12-13 Библиотека ищется и в пакете, который её использует.
 * @changed 2027-01-01 Каждый кадр и картинка отдают png и dataUrl для зрения модели;
 *   APNG и GIF/WebP читаются и без WebCodecs через sharp/upng-js.
 */

import { readAnimationInfo, detectMediaMime } from './image-size.js';
import { loadOptional } from '../utils/optional.js';
import {
    isJxlBytes,
    jxlDecodeFrames,
    jxlDecodePng,
    jxlEncode,
    jxlInfo,
    rgbaToPng,
} from './jxl.js';

/**
 * The names of the operations над медиа.
 *
 * @type {ReadonlyArray<string>}
 * @exports
 * @ai.hint pure
 */
export const MEDIA_NAMES = Object.freeze([
    'decode',
    'info',
    'frames',
    'encode',
]);

/**
 * The module of `@napi-rs/webcodecs`, or null when the package has no such library.
 *
 * @type {Promise<object|null>|null}
 */
let webcodecsModule = null;

/**
 * @returns {Promise<object|null>}
 */
async function webcodecsOf() {
    if (!webcodecsModule) {
        // The library is not declared by the shared package: it lives in the package that
        // decodes the frames, and the loader looks there too.
        webcodecsModule = loadOptional('@napi-rs/webcodecs')
            .then((module) => (module ? (module.ImageDecoder ? module : (module.default ?? module)) : null));
    }
    return webcodecsModule;
}

/**
 * The bytes of an argument: base64 or an array of numbers.
 *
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
            return Buffer.from(value, 'base64');
        } catch {
            return null;
        }
    }
    if (value && typeof value === 'object' && typeof value.bytes === 'string') {
        return Buffer.from(value.bytes, 'base64');
    }
    if (Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
        return Buffer.from(value);
    }
    return null;
}

/**
 * The base64 of the bytes.
 *
 * @param {Uint8Array|Buffer|null} bytes
 * @returns {string|null}
 * @ai.hint pure
 */
function base64Of(bytes) {
    if (!bytes) return null;
    return Buffer.from(bytes).toString('base64');
}

/**
 * A PNG payload and data URL for one RGBA frame — the form a model can see directly.
 * @param {number} width
 * @param {number} height
 * @param {Buffer|Uint8Array} data RGBA bytes
 * @returns {{ png: string, dataUrl: string }}
 * @ai.hint pure
 */
function viewableOf(width, height, data) {
    const png = rgbaToPng({ width, height, data }).toString('base64');
    return { png, dataUrl: `data:image/png;base64,${png}` };
}

/**
 * Decode one still picture with sharp when WebCodecs is not available or refused the bytes.
 * @param {Buffer} bytes
 * @param {string} mime
 * @returns {Promise<object|null>}
 * @ai.hint io
 */
async function sharpDecodeFallback(bytes, mime) {
    try {
        const module = await loadOptional('sharp');
        const sharp = module?.default ?? module;
        if (typeof sharp !== 'function') return null;
        const raw = await sharp(bytes, { animated: false }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const width = raw?.info?.width ?? 0;
        const height = raw?.info?.height ?? 0;
        if (!width || !height) return null;
        const data = Buffer.from(raw.data);
        return {
            ok: true,
            bytes: data.toString('base64'),
            ...viewableOf(width, height, data),
            width,
            height,
            format: mime,
            mime,
            error: null,
        };
    } catch {
        return null;
    }
}

/**
 * Read the frames of an animation without WebCodecs: APNG through upng-js, GIF and WebP
 * through sharp (animationFrames).
 * @param {{ bytes: Buffer, mime: string, animation: object, wanted: number[] }} request
 * @returns {Promise<object|null>}
 * @ai.hint io
 */
async function framesFallback({ bytes, mime, animation, wanted }) {
    try {
        if (mime === 'image/png' && animation.frames > 1) {
            const { readApng } = await import('./apng.js');
            const read = await readApng({ media: bytes });
            if (read.ok && read.images.length) {
                const images = read.images
                    .filter((image) => !wanted.length || wanted.includes(image.index))
                    .map((image) => ({
                        index: image.index,
                        bytes: image.data.toString('base64'),
                        ...viewableOf(image.width, image.height, image.data),
                        width: image.width,
                        height: image.height,
                        duration: Math.round((read.delays?.[image.index] ?? 0) * 1000),
                    }));
                return {
                    ok: true,
                    frames: read.frames,
                    delays: read.delays,
                    loop: null,
                    duration: read.delays.reduce((sum, delay) => sum + (Number(delay) || 0), 0),
                    images,
                    error: null,
                };
            }
        }
        const { animationFrames } = await import('./animation.js');
        const read = await animationFrames({ media: bytes, indexes: wanted.length ? wanted : null });
        if (!read.ok) return null;
        const images = read.images.map((image) => ({
            index: image.index,
            bytes: image.data.toString('base64'),
            ...viewableOf(image.width, image.height, image.data),
            width: image.width,
            height: image.height,
            duration: Math.round((read.delays?.[image.index] ?? 0) * 1000),
        }));
        return {
            ok: true,
            frames: read.frames,
            delays: read.delays,
            loop: read.loop,
            duration: read.duration,
            images,
            error: null,
        };
    } catch {
        return null;
    }
}

/** The default number of frames a video review takes, and the ceiling of one request. */
const VIDEO_DEFAULT_FRAMES = 12;
const VIDEO_MAX_FRAMES = 64;
/** The longest delay table the facade answers for a video, in frames. */
const VIDEO_DELAY_LIMIT = 5000;

/**
 * Whether the mime is a video container.
 * @param {string|null} mime
 * @returns {boolean}
 * @ai.hint pure
 */
function isVideoMime(mime) {
    return typeof mime === 'string' && mime.startsWith('video/');
}

/**
 * The demuxer of a video container from `@napi-rs/webcodecs`.
 * @param {object} codecs
 * @param {string} mime
 * @returns {Function|null}
 * @ai.hint pure
 */
function demuxerOf(codecs, mime) {
    if (mime === 'video/webm') return codecs.WebMDemuxer ?? null;
    if (mime === 'video/x-matroska') return codecs.MkvDemuxer ?? null;
    if (mime === 'video/mp4' || mime === 'video/quicktime') return codecs.Mp4Demuxer ?? null;
    return null;
}

/**
 * One pass over a video: demux the container, decode every frame and call `onFrame`.
 *
 * `onFrame` may answer with a promise (copying the pixels is asynchronous); the frame is
 * closed only after the promise settles. The metadata of the pass is returned, so the
 * first pass can count and time the frames without keeping their pixels.
 * @param {{ codecs: object, mime: string, bytes: Buffer, onFrame?: Function|null }} request
 * @returns {Promise<{ durationUs: number, width: number, height: number, frames: number }>}
 * @ai.hint io
 */
async function decodeVideoPass({ codecs, mime, bytes, onFrame = null }) {
    const Demuxer = demuxerOf(codecs, mime);
    if (!Demuxer) throw new Error(`The video container ${mime} is not supported by webcodecs.`);
    let failure = null;
    let decoder = null;
    const demuxer = new Demuxer({
        videoOutput: (chunk) => {
            try {
                decoder?.decode(chunk);
            } catch (error) {
                failure = failure ?? error;
            }
        },
        error: (error) => {
            failure = failure ?? error;
        },
    });
    try {
        await demuxer.loadBuffer(bytes);
        if (failure) throw failure;
        const config = demuxer.videoDecoderConfig;
        if (!config) throw new Error('The video has no video track.');
        const durationUs = Number(demuxer.duration) || 0;
        const tracks = Array.isArray(demuxer.tracks) ? demuxer.tracks : [];
        const track = tracks.find((item) => item?.trackType === 'video') ?? tracks[0] ?? null;
        const width = Number(config.codedWidth ?? track?.codedWidth ?? 0) || 0;
        const height = Number(config.codedHeight ?? track?.codedHeight ?? 0) || 0;
        const pending = [];
        let index = 0;
        decoder = new codecs.VideoDecoder({
            output: (frame) => {
                const at = index;
                index += 1;
                const info = {
                    index: at,
                    timestamp: Number(frame.timestamp) || 0,
                    duration: Number(frame.duration) || 0,
                    width: Number(frame.codedWidth) || width,
                    height: Number(frame.codedHeight) || height,
                };
                const close = () => {
                    try {
                        frame.close();
                    } catch { /* the frame is already closed */ }
                };
                let answer = null;
                try {
                    answer = typeof onFrame === 'function' ? onFrame(frame, info) : null;
                } catch (error) {
                    failure = failure ?? error;
                    close();
                    return;
                }
                if (answer && typeof answer.then === 'function') {
                    pending.push(Promise.resolve(answer).catch((error) => {
                        failure = failure ?? error;
                    }).finally(close));
                } else {
                    close();
                }
            },
            error: (error) => {
                failure = failure ?? error;
            },
        });
        decoder.configure(config);
        await demuxer.demuxAsync();
        try {
            await decoder.flush();
        } catch (error) {
            failure = failure ?? error;
        }
        await Promise.all(pending);
        if (failure) throw failure;
        return { durationUs, width, height, frames: index };
    } finally {
        try {
            decoder?.close();
        } catch { /* the decoder is already closed */ }
        try {
            demuxer.close();
        } catch { /* the demuxer is already closed */ }
    }
}

/**
 * The metadata of a video: the frame, the duration and the video track.
 * @param {{ codecs: object, mime: string, bytes: Buffer }} request
 * @returns {Promise<{ durationUs: number, width: number, height: number }|null>}
 * @ai.hint io
 */
async function videoInfo({ codecs, mime, bytes }) {
    const Demuxer = demuxerOf(codecs, mime);
    if (!Demuxer) return null;
    let failure = null;
    const demuxer = new Demuxer({
        error: (error) => {
            failure = failure ?? error;
        },
    });
    try {
        await demuxer.loadBuffer(bytes);
        if (failure) throw failure;
        const config = demuxer.videoDecoderConfig;
        const tracks = Array.isArray(demuxer.tracks) ? demuxer.tracks : [];
        const track = tracks.find((item) => item?.trackType === 'video') ?? tracks[0] ?? null;
        const width = Number(config?.codedWidth ?? track?.codedWidth ?? 0) || null;
        const height = Number(config?.codedHeight ?? track?.codedHeight ?? 0) || null;
        const durationUs = Number(demuxer.duration) || 0;
        return { durationUs, width, height };
    } catch {
        return null;
    } finally {
        try {
            demuxer.close();
        } catch { /* the demuxer is already closed */ }
    }
}

/**
 * The frames of a video: sample them evenly (or at the asked times / indexes) and
 * return each as RGBA, PNG and a data URL.
 * @param {{ codecs: object, bytes: Buffer, mime: string, wanted?: number[], times?: number[],
 *   count?: number|null, maxFrames?: number|null }} request
 * @returns {Promise<object>}
 * @ai.hint io
 */
async function videoFrames({ codecs, bytes, mime, wanted = [], times = [], count = null, maxFrames = null }) {
    const meta = [];
    const first = await decodeVideoPass({
        codecs,
        mime,
        bytes,
        onFrame: (_frame, info) => {
            meta.push(info);
        },
    });
    const total = meta.length;
    if (!total) {
        return {
            ok: false, frames: 0, delays: [], loop: null, duration: 0, images: [],
            error: 'The video has no frames.',
        };
    }
    // The decoded frame carries no duration on some containers: take the distance to the
    // next frame, and for the last frame the distance from the previous one.
    const computedDelays = meta.map((frame, index) => {
        const next = meta[index + 1];
        const previous = meta[index - 1];
        let us = frame.duration || (next ? Math.max(0, next.timestamp - frame.timestamp) : 0);
        if (!us && previous) us = Math.max(0, frame.timestamp - previous.timestamp);
        return Math.round(us / 1000);
    });
    const cap = Number.isSafeInteger(maxFrames) && maxFrames > 0
        ? Math.min(maxFrames, VIDEO_MAX_FRAMES)
        : VIDEO_DEFAULT_FRAMES;
    const validWanted = (Array.isArray(wanted) ? wanted : [])
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item >= 0 && item < total);
    const validTimes = (Array.isArray(times) ? times : [])
        .map((item) => Number(item))
        .filter((item) => Number.isFinite(item) && item >= 0);
    let selected = [];
    if (validTimes.length) {
        const picked = new Set();
        for (const timeMs of validTimes) {
            const targetUs = timeMs * 1000;
            let best = 0;
            let bestDistance = Infinity;
            for (let index = 0; index < total; index += 1) {
                const distance = Math.abs(meta[index].timestamp - targetUs);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    best = index;
                }
            }
            picked.add(best);
        }
        selected = [...picked].sort((a, b) => a - b).slice(0, cap);
    } else if (validWanted.length) {
        selected = [...new Set(validWanted)].sort((a, b) => a - b).slice(0, cap);
    } else {
        const askedCount = Number.isSafeInteger(count) && count > 0 ? count : VIDEO_DEFAULT_FRAMES;
        const sampleCount = Math.min(total, cap, askedCount);
        if (sampleCount >= total) {
            selected = Array.from({ length: total }, (_, index) => index);
        } else if (sampleCount <= 1) {
            selected = [0];
        } else {
            const picked = new Set();
            for (let at = 0; at < sampleCount; at += 1) {
                picked.add(Math.round((at * (total - 1)) / (sampleCount - 1)));
            }
            selected = [...picked].sort((a, b) => a - b);
        }
    }
    const selectedSet = new Set(selected);
    const images = [];
    await decodeVideoPass({
        codecs,
        mime,
        bytes,
        onFrame: async (frame, info) => {
            if (!selectedSet.has(info.index)) return;
            const width = Number(frame.codedWidth) || info.width;
            const height = Number(frame.codedHeight) || info.height;
            const size = frame.allocationSize({ format: 'RGBA' });
            const raw = new Uint8Array(size);
            await frame.copyTo(raw, { format: 'RGBA' });
            const data = Buffer.from(raw);
            images.push({
                index: info.index,
                bytes: base64Of(data),
                ...viewableOf(width, height, data),
                width,
                height,
                duration: info.duration || (computedDelays[info.index] ?? 0) * 1000,
                timestamp: info.timestamp,
            });
        },
    });
    images.sort((a, b) => a.index - b.index);
    const delays = total <= VIDEO_DELAY_LIMIT ? computedDelays : [];
    const duration = first.durationUs > 0
        ? Math.round(first.durationUs / 1000)
        : delays.reduce((sum, item) => sum + item, 0);
    return {
        ok: true,
        frames: total,
        delays,
        loop: null,
        duration,
        images,
        error: null,
    };
}

/**
 * Evenly spaced indexes of a media of `total` frames.
 * @param {number} total
 * @param {number|null} count the asked number of frames
 * @param {number|null} maxFrames the ceiling
 * @returns {number[]}
 * @ai.hint pure
 */
function sampleIndexes(total, count = null, maxFrames = null) {
    const n = Math.trunc(Number(total) || 0);
    if (n <= 0) return [];
    const cap = Number.isSafeInteger(maxFrames) && maxFrames > 0
        ? Math.min(maxFrames, VIDEO_MAX_FRAMES)
        : VIDEO_DEFAULT_FRAMES;
    const asked = Number.isSafeInteger(count) && count > 0 ? count : VIDEO_DEFAULT_FRAMES;
    const sampleCount = Math.min(n, cap, asked);
    if (sampleCount >= n) return Array.from({ length: n }, (_, index) => index);
    if (sampleCount <= 1) return [0];
    const picked = new Set();
    for (let at = 0; at < sampleCount; at += 1) {
        picked.add(Math.round((at * (n - 1)) / (sampleCount - 1)));
    }
    return [...picked].sort((a, b) => a - b);
}

/**
 * Decode a picture into its pixels.
 *
 * Байты картинки входят в base64 и выходят в base64: программа получает **данные**, а
 * не нативный объект. Размер картинки отдаётся вместе с ними.
 *
 * @param {{ image?: unknown, format?: string }} request
 * @returns {Promise<{ ok: boolean, bytes: string|null, width: number|null, height: number|null,
 *   format: string|null, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function mediaDecode({ image = null, format = null } = {}) {
    const bytes = bytesOf(image);
    if (!bytes) {
        return { ok: false, bytes: null, width: null, height: null, format: null, error: 'the bytes of the picture are needed' };
    }
    const detected = detectMediaMime('', bytes);
    if (isJxlBytes(bytes) || detected === 'image/jxl') {
        try {
            const decoded = await jxlDecodePng(bytes);
            return {
                ok: true,
                bytes: decoded.data.toString('base64'),
                width: decoded.width,
                height: decoded.height,
                format: 'image/jxl',
                mime: 'image/jxl',
                png: decoded.base64,
                dataUrl: decoded.dataUrl,
                error: null,
            };
        } catch (error) {
            return {
                ok: false, bytes: null, width: null, height: null, format: 'image/jxl',
                error: error?.message ?? String(error),
            };
        }
    }
    if (isVideoMime(detected)) {
        const first = await mediaFrames({ media: bytes, count: 1, maxFrames: 1 });
        const image = first.images?.[0] ?? null;
        if (first.ok && image) {
            return {
                ok: true,
                bytes: image.bytes,
                width: image.width,
                height: image.height,
                format: detected,
                mime: detected,
                png: image.png,
                dataUrl: image.dataUrl,
                error: null,
            };
        }
        return {
            ok: false, bytes: null, width: null, height: null, format: detected,
            error: first.error ?? 'The first frame of the video could not be decoded.',
        };
    }
    const codecs = await webcodecsOf();
    if (!codecs?.ImageDecoder) {
        const fallback = await sharpDecodeFallback(bytes, detected ?? format ?? 'image/png');
        if (fallback) return fallback;
        return { ok: false, bytes: null, width: null, height: null, format: null, error: 'webcodecs is not installed' };
    }
    const mime = format ?? detected ?? 'image/png';
    let decoder = null;
    try {
        decoder = new codecs.ImageDecoder({ data: bytes, type: mime });
        await decoder.tracks.ready;
        const answer = await decoder.decode({ frameIndex: 0 });
        const frame = answer.image;
        const width = frame.codedWidth;
        const height = frame.codedHeight;
        const size = frame.allocationSize({ format: 'RGBA' });
        const raw = new Uint8Array(size);
        await frame.copyTo(raw, { format: 'RGBA' });
        const data = Buffer.from(raw);
        const result = {
            ok: true,
            bytes: base64Of(data),
            ...viewableOf(width, height, data),
            width,
            height,
            format: mime,
            mime,
            error: null,
        };
        frame.close();
        return result;
    } catch (error) {
        const fallback = await sharpDecodeFallback(bytes, mime);
        if (fallback) return fallback;
        return {
            ok: false, bytes: null, width: null, height: null, format: mime,
            error: error?.message ?? String(error),
        };
    } finally {
        try {
            decoder?.close();
        } catch { /* the decoder is already closed */ }
    }
}

/**
 * What a media file is: the format, the frame, and the animation inside it.
 *
 * Сведения читаются **без** WebCodecs: из байтов самого файла. Так они есть всегда,
 * даже когда библиотеки нет.
 *
 * @param {{ media?: unknown }} request
 * @returns {Promise<{ ok: boolean, mime: string|null, width: number|null, height: number|null,
 *   frames: number, delays: number[], loop: number|null, duration: number, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function mediaInfo({ media = null } = {}) {
    const bytes = bytesOf(media);
    if (!bytes) {
        return {
            ok: false, mime: null, width: null, height: null, frames: 0, delays: [],
            loop: null, duration: 0, error: 'the bytes of the file are needed',
        };
    }
    const mime = detectMediaMime('', bytes);
    if (isJxlBytes(bytes) || mime === 'image/jxl') {
        try {
            const info = await jxlInfo(bytes);
            return {
                ok: Boolean(info.width && info.height) || info.frames > 0,
                mime: 'image/jxl',
                width: info.width,
                height: info.height,
                frames: info.frames,
                delays: info.delays,
                loop: info.loop,
                duration: info.duration,
                error: null,
            };
        } catch (error) {
            return {
                ok: false, mime: 'image/jxl', width: null, height: null, frames: 0, delays: [],
                loop: null, duration: 0, error: error?.message ?? String(error),
            };
        }
    }
    const { readRasterSize } = await import('./image-size.js');
    if (isVideoMime(mime)) {
        const codecs = await webcodecsOf();
        if (!codecs?.VideoDecoder) {
            return {
                ok: false, mime, width: null, height: null, frames: 0, delays: [],
                loop: null, duration: 0, error: 'webcodecs is not installed',
            };
        }
        const video = await videoInfo({ codecs, mime, bytes });
        return {
            ok: Boolean(video?.width && video?.height),
            mime,
            width: video?.width ?? null,
            height: video?.height ?? null,
            frames: 0,
            delays: [],
            loop: null,
            duration: video?.durationUs ? Math.round(video.durationUs / 1000) : 0,
            error: video ? null : 'The video could not be probed.',
        };
    }
    const size = readRasterSize(bytes, mime);
    const animation = readAnimationInfo(bytes, mime);
    return {
        ok: size.width !== null || animation.frames > 0,
        mime,
        width: size.width,
        height: size.height,
        frames: animation.frames,
        delays: animation.delays,
        loop: animation.loop,
        duration: animation.duration,
        error: null,
    };
}

/**
 * The frames of an animation: their number, their delays and the pixels of the asked ones.
 *
 * Кадры читаются через WebCodecs: он понимает GIF, WebP и APNG одинаково, и говорит
 * про каждый кадр его длительность. Без библиотеки доступны только сведения о
 * анимации, без самих кадров.
 *
 * @param {{ media?: unknown, indexes?: number[]|number, times?: number[]|number,
 *   count?: number|null, maxFrames?: number|null }} request
 *   `times` are milliseconds of the video; `count` is how many evenly spaced frames to
 *   sample from a video (the default is 12, the ceiling is 64); `indexes` names the frames
 *   by ordinal.
 * @returns {Promise<{ ok: boolean, frames: number, delays: number[], loop: number|null,
 *   duration: number, images: object[], error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function mediaFrames({ media = null, indexes = null, times = null, count = null, maxFrames = null } = {}) {
    const bytes = bytesOf(media);
    if (!bytes) {
        return {
            ok: false, frames: 0, delays: [], loop: null, duration: 0, images: [],
            error: 'the bytes of the file are needed',
        };
    }
    const mime = detectMediaMime('', bytes);
    const asked = indexes === null || indexes === undefined
        ? []
        : (Array.isArray(indexes) ? indexes : [indexes]);
    const wanted = asked
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item >= 0);
    const askedCount = Number.isSafeInteger(Number(count)) && Number(count) > 0 ? Number(count) : null;
    const askedCap = Number.isSafeInteger(Number(maxFrames)) && Number(maxFrames) > 0
        ? Math.min(Number(maxFrames), VIDEO_MAX_FRAMES)
        : null;
    if (isVideoMime(mime)) {
        const codecs = await webcodecsOf();
        if (!codecs?.VideoDecoder) {
            return {
                ok: false, frames: 0, delays: [], loop: null, duration: 0, images: [],
                error: 'webcodecs is not installed',
            };
        }
        try {
            const askedTimes = times === null || times === undefined
                ? []
                : (Array.isArray(times) ? times : [times]);
            return await videoFrames({
                codecs,
                bytes,
                mime,
                wanted,
                times: askedTimes,
                count: askedCount,
                maxFrames: askedCap,
            });
        } catch (error) {
            return {
                ok: false, frames: 0, delays: [], loop: null, duration: 0, images: [],
                error: error?.message ?? String(error),
            };
        }
    }
    if (isJxlBytes(bytes) || mime === 'image/jxl') {
        try {
            const decoded = await jxlDecodeFrames(bytes);
            const list = wanted.length
                ? decoded.frames.filter((frame) => wanted.includes(frame.index))
                : (askedCount || askedCap)
                    ? sampleIndexes(decoded.frames.length, askedCount, askedCap)
                        .map((index) => decoded.frames[index])
                        .filter(Boolean)
                    : decoded.frames;
            return {
                ok: true,
                frames: decoded.frames.length,
                delays: decoded.delays,
                loop: decoded.loop,
                duration: decoded.duration,
                images: list.map((frame) => {
                    const png = rgbaToPng(frame).toString('base64');
                    return {
                        index: frame.index,
                        bytes: frame.data.toString('base64'),
                        png,
                        dataUrl: `data:image/png;base64,${png}`,
                        width: frame.width,
                        height: frame.height,
                        duration: Math.round((frame.durationMs ?? 0) * 1000),
                        name: frame.name,
                    };
                }),
                error: null,
            };
        } catch (error) {
            return {
                ok: false, frames: 0, delays: [], loop: null, duration: 0, images: [],
                error: error?.message ?? String(error),
            };
        }
    }
    const animation = readAnimationInfo(bytes, mime);
    // **Пустой список — это «все кадры», а не «кадр номер ноль».** `Number(null)` — это
    // ноль, поэтому отсутствие значения проверяется раньше, чем число.
    const sampled = wanted.length
        ? wanted
        : (askedCount || askedCap) && animation.frames > 0
            ? sampleIndexes(animation.frames, askedCount, askedCap)
            : [];
    const codecs = await webcodecsOf();
    if (!codecs?.ImageDecoder) {
        const fallback = await framesFallback({ bytes, mime, animation, wanted: sampled });
        if (fallback) return fallback;
        return {
            ok: false,
            frames: animation.frames,
            delays: animation.delays,
            loop: animation.loop,
            duration: animation.duration,
            images: [],
            error: 'webcodecs is not installed',
        };
    }
    let decoder = null;
    try {
        decoder = new codecs.ImageDecoder({ data: bytes, type: mime });
        await decoder.tracks.ready;
        const track = decoder.tracks.item(0);
        const count = track?.frameCount ?? animation.frames ?? 0;
        const images = [];
        const list = sampled.length
            ? sampled
            : (wanted.length ? wanted : Array.from({ length: count }, (_, index) => index));
        for (const index of list) {
            if (index >= count) continue;
            const answer = await decoder.decode({ frameIndex: index });
            const frame = answer.image;
            const width = frame.codedWidth;
            const height = frame.codedHeight;
            const size = frame.allocationSize({ format: 'RGBA' });
            const raw = new Uint8Array(size);
            await frame.copyTo(raw, { format: 'RGBA' });
            const data = Buffer.from(raw);
            images.push({
                index,
                bytes: base64Of(data),
                ...viewableOf(width, height, data),
                width,
                height,
                duration: frame.duration ?? animation.delays[index] ?? 0,
            });
            frame.close();
        }
        return {
            ok: true,
            frames: count,
            delays: animation.delays,
            loop: animation.loop ?? track?.repetitionCount ?? null,
            duration: animation.duration,
            images,
            error: null,
        };
    } catch (error) {
        const fallback = await framesFallback({ bytes, mime, animation, wanted: sampled });
        if (fallback) return fallback;
        return {
            ok: false, frames: animation.frames, delays: animation.delays, loop: animation.loop,
            duration: animation.duration, images: [], error: error?.message ?? String(error),
        };
    } finally {
        try {
            decoder?.close();
        } catch { /* the decoder is already closed */ }
    }
}

/**
 * Encode raw RGBA pixels into a picture: PNG in memory or JPEG XL (lossless or lossy).
 *
 * The pixels enter and leave in base64, like the rest of the facade. JPEG XL decoding
 * gives `png` and `dataUrl` alongside the raw RGBA, so a model can see the picture
 * without a temporary file.
 *
 * @param {{ pixels?: unknown, width?: number, height?: number, format?: string,
 *   quality?: number, lossless?: boolean }} request
 * @returns {Promise<{ ok: boolean, bytes: string|null, base64: string|null, dataUrl: string|null,
 *   mime: string|null, width: number|null, height: number|null, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function mediaEncode({ pixels = null, width = null, height = null, format = 'png',
    quality = 92, lossless = null } = {}) {
    const bytes = bytesOf(pixels);
    const w = Math.trunc(Number(width) || 0);
    const h = Math.trunc(Number(height) || 0);
    if (!bytes || !w || !h || bytes.length !== w * h * 4) {
        return {
            ok: false, bytes: null, base64: null, dataUrl: null, mime: null, width: null, height: null,
            error: 'the RGBA pixels of width * height * 4 bytes are needed',
        };
    }
    const kind = String(format ?? 'png').trim().toLowerCase();
    try {
        if (kind === 'jxl' || kind === 'jpegxl' || kind === 'image/jxl') {
            const encoded = await jxlEncode({ width: w, height: h, data: bytes }, {
                lossless: lossless === null ? true : Boolean(lossless),
                quality: Number(quality) || 92,
            });
            const base64 = encoded.toString('base64');
            return {
                ok: true,
                bytes: base64,
                base64,
                dataUrl: `data:image/jxl;base64,${base64}`,
                mime: 'image/jxl',
                width: w,
                height: h,
                error: null,
            };
        }
        if (kind === 'png' || kind === 'image/png') {
            const png = rgbaToPng({ width: w, height: h, data: bytes });
            const base64 = png.toString('base64');
            return {
                ok: true,
                bytes: base64,
                base64,
                dataUrl: `data:image/png;base64,${base64}`,
                mime: 'image/png',
                width: w,
                height: h,
                error: null,
            };
        }
        return {
            ok: false, bytes: null, base64: null, dataUrl: null, mime: null, width: null, height: null,
            error: `the format "${kind}" is not written here: use png or jxl`,
        };
    } catch (error) {
        return {
            ok: false, bytes: null, base64: null, dataUrl: null, mime: null, width: null, height: null,
            error: error?.message ?? String(error),
        };
    }
}

/**
 * The operations над медиа, by name.
 *
 * @type {Readonly<Record<string, Function>>}
 * @exports
 * @ai.hint pure
 */
export const MEDIA_FUNCTIONS = Object.freeze({
    decode: (request) => mediaDecode(request ?? {}),
    info: (request) => mediaInfo(request ?? {}),
    frames: (request) => mediaFrames(request ?? {}),
    encode: (request) => mediaEncode(request ?? {}),
});
