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
 * @exports MEDIA_NAMES, MEDIA_FUNCTIONS, mediaDecode, mediaInfo, mediaFrames
 * @ai.tags house, code-mode, media, webcodecs, video, animation
 * @ai.hint io
 * @changed 2026-12-02 Фасад WebCodecs: декодер, сведения о файле и кадры анимации.
 * @changed 2026-12-13 Библиотека ищется и в пакете, который её использует.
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
    const codecs = await webcodecsOf();
    if (!codecs?.ImageDecoder) {
        return { ok: false, bytes: null, width: null, height: null, format: null, error: 'webcodecs is not installed' };
    }
    const mime = format ?? detected ?? 'image/png';
    let decoder = null;
    try {
        decoder = new codecs.ImageDecoder({ data: bytes, type: mime });
        await decoder.tracks.ready;
        const answer = await decoder.decode({ frameIndex: 0 });
        const frame = answer.image;
        const size = frame.allocationSize({ format: 'RGBA' });
        const raw = new Uint8Array(size);
        await frame.copyTo(raw, { format: 'RGBA' });
        const result = {
            ok: true,
            bytes: base64Of(raw),
            width: frame.codedWidth,
            height: frame.codedHeight,
            format: mime,
            error: null,
        };
        frame.close();
        return result;
    } catch (error) {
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
 * @param {{ media?: unknown, indexes?: number[]|number }} request
 * @returns {Promise<{ ok: boolean, frames: number, delays: number[], loop: number|null,
 *   duration: number, images: object[], error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function mediaFrames({ media = null, indexes = null } = {}) {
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
    if (isJxlBytes(bytes) || mime === 'image/jxl') {
        try {
            const decoded = await jxlDecodeFrames(bytes);
            const list = wanted.length
                ? decoded.frames.filter((frame) => wanted.includes(frame.index))
                : decoded.frames;
            return {
                ok: true,
                frames: decoded.frames.length,
                delays: decoded.delays,
                loop: decoded.loop,
                duration: decoded.duration,
                images: list.map((frame) => ({
                    index: frame.index,
                    bytes: frame.data.toString('base64'),
                    png: rgbaToPng(frame).toString('base64'),
                    width: frame.width,
                    height: frame.height,
                    duration: Math.round((frame.durationMs ?? 0) * 1000),
                    name: frame.name,
                })),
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
    const codecs = await webcodecsOf();
    if (!codecs?.ImageDecoder) {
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
        const list = wanted.length ? wanted : Array.from({ length: count }, (_, index) => index);
        for (const index of list) {
            if (index >= count) continue;
            const answer = await decoder.decode({ frameIndex: index });
            const frame = answer.image;
            const size = frame.allocationSize({ format: 'RGBA' });
            const raw = new Uint8Array(size);
            await frame.copyTo(raw, { format: 'RGBA' });
            images.push({
                index,
                bytes: base64Of(raw),
                width: frame.codedWidth,
                height: frame.codedHeight,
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
