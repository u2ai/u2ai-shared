/**
 * @file src/media/jxl.js
 * @module media/jxl
 * @purpose JPEG XL (ISO/IEC 18181) in the house: decoding to raw RGBA and PNG data URLs,
 *          encoding still pictures, animations and native multi-layer images.
 *
 *   The house speaks two decoders and one encoder, all WebAssembly and optional:
 *
 *   - `@bitruvius/turbo-jxl` decodes stills and small layer stacks without a native build;
 *   - `jpegxl` (rapier-jxl) covers the rest: animations, large layer stacks, frame and XMP
 *     metadata, encoding, native JPEG XL layers with blend modes and exact alpha;
 *   - `rgbaToPng` writes a PNG with Node's own `zlib`, so a decoded JPEG XL can reach a model
 *     as `data:image/png;base64,...` without a temporary file.
 *
 *   The facade is flat data: bytes in, bytes/numbers out. A missing optional library is a
 *   clear refusal, never a crash of the package.
 *
 * @depends node:fs/promises, node:module, node:path, node:zlib, utils/optional
 * @usedBy media/image-size, media/code-media, media/data-urls, images/raster, decomposer
 * @exports JXL_MIME, JXL_EXTENSIONS, isJxlBytes, readJxlSize, rgbaToPng, jxlAvailable,
 *   jxlHeader, jxlInfo, jxlDecode, jxlDecodePng, jxlToPng, jxlDataUrl, jxlEncode, jxlEncodeAnimation,
 *   jxlDecodeFrames, jxlPackLayers, jxlExtractLayers, jxlComposite, jxlFrameDifference, jxlXmp
 * @ai.tags media, jpeg-xl, jxl, codec, encode, decode, layers
 * @ai.hint io
 */

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { loadOptional, optionalBases } from '../utils/optional.js';

/** The mime type of JPEG XL. */
export const JXL_MIME = 'image/jxl';

/** The extensions the house reads and writes as JPEG XL. */
export const JXL_EXTENSIONS = Object.freeze(['.jxl']);

/** The 12 bytes that begin an ISOBMFF JPEG XL container. */
const CONTAINER_SIGNATURE = Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]);

/** The aspect ratios JPEG XL stores in three bits: numerator / denominator. */
const JXL_RATIOS = Object.freeze([
    null,
    [1, 1], [12, 10], [4, 3], [3, 2], [16, 9], [5, 4], [2, 1],
]);

/** The PNG CRC table. */
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c >>> 0;
    }
    return table;
})();

/**
 * The CRC32 of bytes, as PNG wants it.
 * @param {Buffer} bytes
 * @returns {number}
 * @ai.hint pure
 */
function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * A PNG chunk with its length, type, data and CRC.
 * @param {string} type
 * @param {Buffer} data
 * @returns {Buffer}
 * @ai.hint pure
 */
function pngChunk(type, data) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 4, 'latin1');
    const body = Buffer.concat([head.subarray(4), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([head, data, tail]);
}

/**
 * Encode a straight RGBA frame as a PNG, with no native library and no temporary file.
 *
 * The PNG is 8-bit RGBA, the filter of every row is `None` (0), and the image data is
 * deflated by `node:zlib`. A model reads `data:image/png;base64,...` directly.
 *
 * @param {{ width: number, height: number, data: Buffer|Uint8Array }} frame
 * @returns {Buffer}
 * @exports
 * @ai.hint pure
 */
export function rgbaToPng(frame) {
    const width = Math.max(0, Math.trunc(Number(frame?.width) || 0));
    const height = Math.max(0, Math.trunc(Number(frame?.height) || 0));
    const data = Buffer.from(frame?.data ?? []);
    if (!width || !height) throw new Error('rgbaToPng: the frame has no size.');
    if (data.length < width * height * 4) throw new Error('rgbaToPng: the frame has too few bytes.');
    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        raw[y * (stride + 1)] = 0;
        data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // colour type: RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw, { level: 6 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

/**
 * Whether bytes begin with the JPEG XL signature: a raw codestream or the container.
 * @param {Buffer|Uint8Array|null|undefined} bytes
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isJxlBytes(bytes) {
    if (!bytes || typeof bytes.length !== 'number') return false;
    const buffer = Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength ?? bytes.length);
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0x0a) return true;
    if (buffer.length < CONTAINER_SIGNATURE.length) return false;
    for (let i = 0; i < CONTAINER_SIGNATURE.length; i++) {
        if (buffer[i] !== CONTAINER_SIGNATURE[i]) return false;
    }
    return true;
}

/**
 * The boxes of an ISOBMFF container of JPEG XL.
 * @param {Buffer} buffer
 * @returns {Array<{ type: string, data: Buffer }>}
 * @ai.hint pure
 */
function containerBoxes(buffer) {
    const out = [];
    let offset = 0;
    while (offset + 8 <= buffer.length) {
        let size = buffer.readUInt32BE(offset);
        const type = buffer.toString('latin1', offset + 4, offset + 8);
        let header = 8;
        if (size === 1 && offset + 16 <= buffer.length) {
            const high = buffer.readUInt32BE(offset + 8);
            const low = buffer.readUInt32BE(offset + 12);
            size = high * 2 ** 32 + low;
            header = 16;
        } else if (size === 0) {
            size = buffer.length - offset;
        }
        if (size < header || offset + size > buffer.length) break;
        out.push({ type, data: buffer.subarray(offset + header, offset + size) });
        offset += size;
    }
    return out;
}

/**
 * Whether the bytes are an ISOBMFF container of JPEG XL (as opposed to a raw codestream).
 * @param {Buffer} buffer
 * @returns {boolean}
 * @ai.hint pure
 */
function isContainerBytes(buffer) {
    return Boolean(buffer?.length >= CONTAINER_SIGNATURE.length)
        && CONTAINER_SIGNATURE.every((byte, index) => buffer[index] === byte);
}

/**
 * Append one ISOBMFF box to a JPEG XL container. A raw codestream cannot carry boxes; the
 * original bytes are returned in that case.
 * @param {Buffer} buffer
 * @param {string} type four-character box type
 * @param {Buffer} data
 * @returns {Buffer}
 * @ai.hint pure
 */
function appendContainerBox(buffer, type, data) {
    if (!isContainerBytes(buffer) || typeof type !== 'string' || type.length !== 4) return buffer;
    const size = 8 + data.length;
    if (size > 0xffffffff) return buffer;
    const header = Buffer.alloc(8);
    header.writeUInt32BE(size, 0);
    header.write(type, 4, 4, 'latin1');
    return Buffer.concat([buffer, header, data]);
}

/**
 * Read the XMP JSON directly from the container boxes without decoding the pixels.
 * @param {Buffer} buffer
 * @returns {object|null}
 * @ai.hint pure
 */
function xmpFromContainer(buffer) {
    if (!isContainerBytes(buffer)) return null;
    for (const box of containerBoxes(buffer)) {
        if (box.type !== 'xml ' && box.type !== 'xml\0') continue;
        try {
            return JSON.parse(box.data.toString('utf8'));
        } catch {
            // Not JSON XMP; the caller may still try the decoder.
        }
    }
    return null;
}

/**
 * The raw codestream of a JPEG XL file: the bytes themselves or the `jxlc`/`jxlp` payload.
 * @param {Buffer} buffer
 * @returns {Buffer|null}
 * @ai.hint pure
 */
function codestreamOf(buffer) {
    if (!buffer?.length) return null;
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0x0a) return buffer;
    if (!isJxlBytes(buffer)) return null;
    const jxlc = containerBoxes(buffer).find((box) => box.type === 'jxlc');
    if (jxlc) return jxlc.data;
    const fragments = containerBoxes(buffer)
        .filter((box) => box.type === 'jxlp' && box.data.length > 4)
        .map((box, index) => ({ sequence: box.data.readUInt32BE(0) & 0x7fffffff, index, data: box.data.subarray(4) }));
    if (fragments.length) {
        fragments.sort((a, b) => (a.sequence - b.sequence) || (a.index - b.index));
        return Buffer.concat(fragments.map((item) => item.data));
    }
    return null;
}

/**
 * A bit reader of the JPEG XL codestream: bits are read least-significant first.
 * @param {Buffer} bytes
 * @param {number} start
 * @returns {{ read: (count: number) => number, readU32: (choices: Array<{ bits: number, offset: number }>, fallback: number) => number }}
 * @ai.hint pure
 */
function bitReader(bytes, start = 0) {
    let bit = start * 8;
    const total = bytes.length * 8;
    const read = (count) => {
        if (bit + count > total) throw new Error('JPEG XL header is truncated.');
        let value = 0;
        for (let i = 0; i < count; i++) {
            const at = bit + i;
            if ((bytes[at >> 3] >> (at & 7)) & 1) value |= (2 ** i);
        }
        bit += count;
        return value;
    };
    const readU32 = (choices, fallback) => {
        const selector = read(2);
        const choice = choices?.[selector];
        if (!choice) return fallback;
        return read(choice.bits) + choice.offset;
    };
    return { read, readU32 };
}

/**
 * The size of a JPEG XL picture, read from the SizeHeader of its codestream.
 *
 * The header is enough for the size: the file is not decoded and no wasm is loaded.
 * @param {Buffer|Uint8Array|null|undefined} bytes
 * @returns {{ width: number, height: number }|null}
 * @exports
 * @ai.hint pure
 */
export function readJxlSize(bytes) {
    try {
        const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
        const stream = codestreamOf(buffer);
        if (!stream || stream.length < 4 || stream[0] !== 0xff || stream[1] !== 0x0a) return null;
        const reader = bitReader(stream, 2);
        const small = reader.read(1) === 1;
        let height = 0;
        if (small) {
            height = (reader.read(5) + 1) * 8;
        } else {
            height = reader.readU32([
                { bits: 9, offset: 1 }, { bits: 13, offset: 1 },
                { bits: 18, offset: 1 }, { bits: 30, offset: 1 },
            ], 1);
        }
        const ratio = reader.read(3);
        let width = 0;
        if (ratio !== 0) {
            const pair = JXL_RATIOS[ratio];
            if (!pair) return null;
            width = Math.floor((height * pair[0]) / pair[1]);
        } else if (small) {
            width = (reader.read(5) + 1) * 8;
        } else {
            width = reader.readU32([
                { bits: 9, offset: 1 }, { bits: 13, offset: 1 },
                { bits: 18, offset: 1 }, { bits: 30, offset: 1 },
            ], 1);
        }
        if (!(width > 0) || !(height > 0)) return null;
        return { width, height };
    } catch {
        return null;
    }
}

/**
 * Resolve a file inside an optional package, next to the shared package first and then in
 * the package that runs the process.
 * @param {string} specifier
 * @returns {string|null}
 */
function resolveOptionalFile(specifier) {
    const bases = [null, ...optionalBases()];
    for (const base of bases) {
        try {
            const require = base
                ? createRequire(path.join(base, 'package.json'))
                : createRequire(import.meta.url);
            return require.resolve(specifier);
        } catch {
            // The next base.
        }
    }
    return null;
}

let turboPromise = null;
/**
 * The TurboJXL decoder, or null when the package is not installed.
 * @returns {Promise<object|null>}
 */
async function turboDecoder() {
    if (!turboPromise) {
        turboPromise = (async () => {
            const module = await loadOptional('@bitruvius/turbo-jxl');
            const Decoder = module?.JxlDecoder ?? module?.default?.JxlDecoder;
            if (typeof Decoder !== 'function') return null;
            const wasmPath = resolveOptionalFile('@bitruvius/turbo-jxl/wasm/turbojxl_wasm_bg.wasm');
            if (!wasmPath) return null;
            const wasmBytes = await readFile(wasmPath);
            return new Decoder({ wasmInit: { wasmBytes } });
        })().catch(() => null);
    }
    return await turboPromise;
}

const moduleCache = new Map();
/**
 * Load one module of the optional `jpegxl` package.
 * @param {string} name
 * @returns {Promise<object|null>}
 */
async function jpegxlModule(name) {
    if (!moduleCache.has(name)) {
        moduleCache.set(name, loadOptional(name).catch(() => null));
    }
    return await moduleCache.get(name);
}

/**
 * Whether the JPEG XL codecs are usable in this installation.
 * @returns {Promise<{ decode: boolean, encode: boolean, turbo: boolean, layers: boolean, animation: boolean }>}
 * @exports
 * @ai.hint io
 */
export async function jxlAvailable() {
    const [turbo, decodeModule, encodeModule, formatModule, animationModule] = await Promise.all([
        turboDecoder(),
        jpegxlModule('jpegxl/decode'),
        jpegxlModule('jpegxl/rapier'),
        jpegxlModule('jpegxl/format'),
        jpegxlModule('jpegxl/animation'),
    ]);
    return {
        decode: Boolean(turbo || decodeModule?.decode),
        encode: Boolean(encodeModule?.encode),
        turbo: Boolean(turbo),
        layers: Boolean(formatModule?.format),
        animation: Boolean(animationModule?.encode),
    };
}

/**
 * The header of a JPEG XL file: size, alpha, animation clock and extra channels.
 *
 * @param {Buffer|Uint8Array} bytes
 * @returns {Promise<object|null>}
 * @exports
 * @ai.hint io
 */
export async function jxlHeader(bytes) {
    const metadata = await jpegxlModule('jpegxl/metadata');
    if (typeof metadata?.header === 'function') {
        try {
            const view = bytes instanceof Uint8Array
                ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : new Uint8Array(bytes);
            return metadata.header(view);
        } catch {
            // The header of the metadata module refused it: the decoder may still know it.
        }
    }
    return null;
}

/**
 * Make the alpha of a frame straight when a decoder reports premultiplied colour.
 * @param {Buffer} rgba
 * @returns {Buffer}
 * @ai.hint pure
 */
function straightenAlpha(rgba) {
    const out = Buffer.from(rgba);
    for (let i = 0; i < out.length; i += 4) {
        const alpha = out[i + 3];
        if (alpha === 0 || alpha === 255) continue;
        out[i] = Math.min(255, Math.round((out[i] * 255) / alpha));
        out[i + 1] = Math.min(255, Math.round((out[i + 1] * 255) / alpha));
        out[i + 2] = Math.min(255, Math.round((out[i + 2] * 255) / alpha));
    }
    return out;
}

/**
 * Decode a JPEG XL file into straight RGBA pixels.
 *
 * TurboJXL decodes stills first; an animation takes the libjxl decoder (`jpegxl/decode`)
 * so every frame is right, and the same decoder is the fallback when TurboJXL refuses a
 * deep layer stack or a feature it does not cover.
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {{ frameIndex?: number|null, maxPixels?: number|null }} [options]
 * @returns {Promise<{ width: number, height: number, data: Buffer, hasAlpha: boolean,
 *   premultipliedAlpha: boolean, format: string, decoder: string }>}
 * @exports
 * @ai.hint io
 */
export async function jxlDecode(bytes, { frameIndex = null, maxPixels = null } = {}) {
    const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
    if (!isJxlBytes(input)) throw new Error('The bytes are not a JPEG XL picture.');
    const header = await jxlHeader(input);
    const animated = Boolean(header?.animation);
    if (!animated && frameIndex === null) {
        const turbo = await turboDecoder();
        if (turbo) {
            try {
                const image = await turbo.decode(new Uint8Array(input));
                let data = Buffer.from(image.rgba);
                if (image.premultipliedAlpha) data = straightenAlpha(data);
                return {
                    width: image.width,
                    height: image.height,
                    data,
                    hasAlpha: Boolean(image.hasAlpha),
                    premultipliedAlpha: Boolean(image.premultipliedAlpha),
                    format: JXL_MIME,
                    decoder: 'turbo-jxl',
                };
            } catch {
                // The libjxl decoder below is the fallback: deep layer stacks, odd frames.
            }
        }
    }
    const decoder = await jpegxlModule('jpegxl/decode');
    if (typeof decoder?.decode !== 'function') {
        throw new Error('No JPEG XL decoder is installed: add @bitruvius/turbo-jxl or jpegxl.');
    }
    const options = { format: 'uint8', unpremultiplyAlpha: true };
    if (maxPixels) options.maxPixels = maxPixels;
    const inputView = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (frameIndex !== null && Number.isInteger(Number(frameIndex))) {
        const index = Math.max(0, Number(frameIndex));
        const image = await decoder.decode(inputView, options);
        const frame = Array.isArray(image.frames) && image.frames[index] ? image.frames[index] : image;
        return {
            width: frame.width ?? image.width,
            height: frame.height ?? image.height,
            data: Buffer.from(frame.data),
            hasAlpha: Boolean((frame.extraChannels ?? image.extraChannels)?.length),
            premultipliedAlpha: Boolean(frame.alphaPremultiplied ?? image.alphaPremultiplied),
            format: JXL_MIME,
            decoder: 'jpegxl',
        };
    }
    const image = await decoder.decode(inputView, options);
    const data = Buffer.from(image.data);
    return {
        width: image.width,
        height: image.height,
        data,
        hasAlpha: Boolean((image.extraChannels ?? []).some((channel) => channel.type === 'alpha' || channel.type === 0))
            || Boolean(image.header?.extraChannels?.some((channel) => channel.type === 0)),
        premultipliedAlpha: Boolean(image.alphaPremultiplied),
        format: JXL_MIME,
        decoder: 'jpegxl',
    };
}

/**
 * Decode a JPEG XL file into a PNG that a model can read as a data URL.
 *
 * The PNG is produced in memory by Node's own zlib: no temporary file and no native
 * library. `dataUrl` is ready for an `input_image` part of a request.
 *
 * @param {Buffer|Uint8Array} bytes
 * @param {{ frameIndex?: number|null, maxPixels?: number|null }} [options]
 * @returns {Promise<{ width: number, height: number, data: Buffer, png: Buffer, base64: string,
 *   dataUrl: string, hasAlpha: boolean, format: string, sourceMime: string }>}
 * @exports
 * @ai.hint io
 */
export async function jxlDecodePng(bytes, options = {}) {
    const frame = await jxlDecode(bytes, options);
    const png = rgbaToPng(frame);
    const base64 = png.toString('base64');
    return {
        ...frame,
        png,
        base64,
        dataUrl: `data:image/png;base64,${base64}`,
        sourceMime: JXL_MIME,
    };
}

/**
 * Decode a JPEG XL file into PNG bytes only.
 * @param {Buffer|Uint8Array} bytes
 * @param {object} [options]
 * @returns {Promise<Buffer>}
 * @exports
 * @ai.hint io
 */
export async function jxlToPng(bytes, options = {}) {
    return (await jxlDecodePng(bytes, options)).png;
}

/**
 * Decode a JPEG XL file into a PNG data URL — the form a model sees directly.
 * @param {Buffer|Uint8Array} bytes
 * @param {object} [options]
 * @returns {Promise<string>}
 * @exports
 * @ai.hint io
 */
export async function jxlDataUrl(bytes, options = {}) {
    return (await jxlDecodePng(bytes, options)).dataUrl;
}

/**
 * Load the encoding module of `jpegxl` and fail with one sentence when it is absent.
 * @returns {Promise<object>}
 */
async function encoderModule() {
    const module = await jpegxlModule('jpegxl/rapier');
    if (typeof module?.encode !== 'function') {
        throw new Error('The JPEG XL encoder is not installed: add jpegxl.');
    }
    return module;
}

/**
 * Encode an RGBA frame as JPEG XL.
 *
 * Lossless is exact for every colour and alpha; a lossy picture uses the quality tier
 * (1..100) and keeps alpha lossless.
 *
 * @param {{ width: number, height: number, data: Buffer|Uint8Array }} frame
 * @param {{ lossless?: boolean, quality?: number, effort?: number|null }} [options]
 * @returns {Promise<Buffer>}
 * @exports
 * @ai.hint io
 */
export async function jxlEncode(frame, { lossless = true, quality = 92, effort = null } = {}) {
    const width = Math.trunc(Number(frame?.width) || 0);
    const height = Math.trunc(Number(frame?.height) || 0);
    const data = frame?.data instanceof Uint8Array ? frame.data : Uint8Array.from(frame?.data ?? []);
    if (!width || !height || data.length !== width * height * 4) {
        throw new Error('jxlEncode: the frame must be width * height * 4 RGBA bytes.');
    }
    const encoder = await encoderModule();
    const exact = lossless === true || Number(quality) >= 100;
    const rank = Number.isFinite(Number(effort)) ? Math.trunc(Number(effort)) : null;
    const settings = exact
        ? { fidelity: 'exact', effort: Math.max(2, Math.min(9, rank ?? 2)) }
        : {
            fidelity: { quality: Math.max(1, Math.min(100, Number(quality) || 92)) },
            effort: Math.max(6, Math.min(9, rank ?? 6)),
        };
    const result = await encoder.encode(
        { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width, height },
        settings,
    );
    if (!result?.bytes?.length) throw new Error('JPEG XL encoding returned no bytes.');
    return Buffer.from(result.bytes);
}

/**
 * Encode an animation as a JPEG XL file, with the duration of every frame in milliseconds.
 *
 * @param {{ width: number, height: number, loops?: number,
 *   frames: Array<{ data: Buffer|Uint8Array, duration?: number, name?: string }>,
 *   lossless?: boolean, quality?: number, effort?: number|null }} animation
 * @returns {Promise<Buffer>}
 * @exports
 * @ai.hint io
 */
export async function jxlEncodeAnimation({
    width, height, loops = 0, frames = [], lossless = true, quality = 92, effort = null,
} = {}) {
    const w = Math.trunc(Number(width) || 0);
    const h = Math.trunc(Number(height) || 0);
    const list = (Array.isArray(frames) ? frames : []).map((item) => {
        const data = item?.data ?? item;
        const bytes = data instanceof Uint8Array ? data : Uint8Array.from(data ?? []);
        if (bytes.length !== w * h * 4) throw new Error('jxlEncodeAnimation: every frame must be RGBA of width * height.');
        const duration = Number.isFinite(Number(item?.duration)) && Number(item.duration) > 0 ? Number(item.duration) : 100;
        return { data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), duration };
    });
    if (!w || !h || !list.length) throw new Error('jxlEncodeAnimation: the frame size and at least one frame are needed.');
    const module = await jpegxlModule('jpegxl/animation');
    if (typeof module?.encode !== 'function') {
        throw new Error('The JPEG XL animation encoder is not installed: add jpegxl.');
    }
    const exact = lossless === true || Number(quality) >= 100;
    const rank = Number.isFinite(Number(effort)) ? Math.trunc(Number(effort)) : null;
    const settings = exact
        ? { fidelity: 'exact', effort: Math.max(2, Math.min(9, rank ?? 2)) }
        : {
            fidelity: { quality: Math.max(1, Math.min(100, Number(quality) || 92)) },
            effort: Math.max(1, Math.min(9, rank ?? 3)),
        };
    const result = await module.encode({ width: w, height: h, loops: Number(loops) || 0, frames: list }, settings);
    if (!result?.bytes?.length) throw new Error('JPEG XL animation encoding returned no bytes.');
    return Buffer.from(result.bytes);
}

/**
 * Decode every frame of a JPEG XL file (an animation, a still or a layered image).
 *
 * @param {Buffer|Uint8Array} bytes
 * @returns {Promise<{ width: number, height: number, frames: Array<{ index: number,
 *   width: number, height: number, data: Buffer, durationMs: number, name: string }>,
 *   delays: number[], loop: number|null, duration: number, animated: boolean,
 *   xmp: string[], metadata: object|null }>}
 * @exports
 * @ai.hint io
 */
export async function jxlDecodeFrames(bytes) {
    const module = await jpegxlModule('jpegxl/decode');
    if (typeof module?.decode !== 'function') {
        throw new Error('The JPEG XL decoder is not installed: add jpegxl.');
    }
    const input = bytes instanceof Uint8Array
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes);
    const image = await module.decode(input, { format: 'uint8', unpremultiplyAlpha: true });
    const rawFrames = Array.isArray(image.frames) && image.frames.length ? image.frames : [image];
    const animation = image.animation ?? image.header?.animation ?? null;
    const header = image.header?.animation ?? animation;
    const frames = rawFrames.map((frame, index) => {
        const seconds = Number.isFinite(Number(frame.durationSeconds)) ? Number(frame.durationSeconds) : 0;
        const durationMs = seconds > 0 ? Math.round(seconds * 1000) : 0;
        return {
            index,
            width: frame.width ?? image.width,
            height: frame.height ?? image.height,
            data: Buffer.from(frame.data ?? []),
            durationMs,
            name: String(frame.name ?? ''),
        };
    });
    const delays = frames.map((frame) => frame.durationMs);
    const xmp = (image.xmp ?? []).map((item) => Buffer.from(item).toString('utf8'));
    let metadata = null;
    for (const text of xmp) {
        try {
            metadata = JSON.parse(text);
            break;
        } catch {
            // XMP that is not JSON is still kept in `xmp`.
        }
    }
    return {
        width: image.width,
        height: image.height,
        frames,
        delays,
        loop: header && Number.isFinite(Number(header.loops)) ? Number(header.loops) : null,
        duration: delays.reduce((sum, delay) => sum + delay, 0),
        animated: Boolean(animation) && rawFrames.length > 1,
        xmp,
        metadata,
    };
}

/**
 * What a JPEG XL file is: the frame, the alpha, the animation or the plain still.
 *
 * @param {Buffer|Uint8Array} bytes
 * @returns {Promise<{ width: number|null, height: number|null, hasAlpha: boolean,
 *   frames: number, delays: number[], loop: number|null, duration: number,
 *   animated: boolean, orientation: number, extraChannels: number, metadata: object|null }>}
 * @exports
 * @ai.hint io
 */
export async function jxlInfo(bytes) {
    const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
    const header = await jxlHeader(input);
    const size = header?.width && header?.height
        ? { width: header.width, height: header.height }
        : readJxlSize(input);
    const empty = {
        width: size?.width ?? null,
        height: size?.height ?? null,
        hasAlpha: Boolean(header?.extraChannels?.some((channel) => channel.type === 0)),
        frames: 0,
        delays: [],
        loop: null,
        duration: 0,
        animated: false,
        orientation: Number(header?.orientation ?? 1),
        extraChannels: header?.extraChannels?.length ?? 0,
        metadata: null,
    };
    if (!header?.animation) return empty;
    try {
        const decoded = await jxlDecodeFrames(input);
        return {
            ...empty,
            width: decoded.width,
            height: decoded.height,
            frames: decoded.frames.length,
            delays: decoded.delays,
            loop: decoded.loop,
            duration: decoded.duration,
            animated: decoded.animated,
            metadata: decoded.metadata,
        };
    } catch {
        return { ...empty, animated: true };
    }
}

/**
 * The RGBA planes of a frame as a JPEG XL planar image with an alpha extra channel.
 * @param {{ width: number, height: number, data: Buffer|Uint8Array }} frame
 * @returns {object}
 * @ai.hint pure
 */
function planarOf(frame) {
    const width = Math.trunc(Number(frame.width) || 0);
    const height = Math.trunc(Number(frame.height) || 0);
    const pixels = width * height;
    const data = frame.data;
    if (!width || !height || !data || data.length < pixels * 4) {
        throw new Error('jxlPackLayers: every layer must be width * height * 4 RGBA bytes.');
    }
    const red = new Uint8Array(pixels);
    const green = new Uint8Array(pixels);
    const blue = new Uint8Array(pixels);
    const alpha = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i++) {
        red[i] = data[i * 4];
        green[i] = data[i * 4 + 1];
        blue[i] = data[i * 4 + 2];
        alpha[i] = data[i * 4 + 3];
    }
    return {
        width,
        height,
        color: [red, green, blue],
        extraChannels: [{ type: 'alpha', data: alpha }],
    };
}

/**
 * Whether a layer has any pixel that is not fully opaque.
 * @param {{ width: number, height: number, data: Buffer|Uint8Array }} frame
 * @returns {boolean}
 * @ai.hint pure
 */
function hasTransparency(frame) {
    const data = frame?.data ?? [];
    for (let i = 3; i < data.length; i += 4) {
        if (data[i] !== 255) return true;
    }
    return false;
}

/**
 * Pack layers into one native multi-layer JPEG XL file.
 *
 * The file is a real JPEG XL layered codestream: the first layer is the full canvas
 * (`replace`), every following layer is placed at its `x`/`y` with `replace` or `blend`
 * (straight-alpha source-over), and the final display frame is the composite of all of
 * them. Lossless encoding keeps every pixel: decoding the file gives the same composite
 * as compositing the layer frames in memory. The metadata (names, boxes, z-order) is
 * stored as XMP JSON in the container.
 *
 * @param {{ width: number, height: number,
 *   base?: { width: number, height: number, data: Buffer|Uint8Array }|null,
 *   layers?: Array<{ width: number, height: number, data: Buffer|Uint8Array,
 *     x?: number, y?: number, blend?: 'replace'|'blend', name?: string }>,
 *   metadata?: object|null, effort?: number, embedLayers?: boolean }} request
 * @returns {Promise<Buffer>}
 * @exports
 * @ai.hint io
 */
export async function jxlPackLayers({
    width, height, base = null, layers = [], metadata = null, effort = 2, embedLayers = true,
} = {}) {
    const w = Math.trunc(Number(width) || 0);
    const h = Math.trunc(Number(height) || 0);
    if (!w || !h) throw new Error('jxlPackLayers: the canvas size is needed.');
    const module = await jpegxlModule('jpegxl/format');
    if (typeof module?.format !== 'function') {
        throw new Error('The JPEG XL layer encoder is not installed: add jpegxl.');
    }
    const canvas = base ?? { width: w, height: h, data: Buffer.alloc(w * h * 4) };
    let baseFrame = canvas;
    if (canvas.width !== w || canvas.height !== h) {
        const data = Buffer.alloc(w * h * 4);
        const copyWidth = Math.min(w, canvas.width);
        const copyHeight = Math.min(h, canvas.height);
        for (let y = 0; y < copyHeight; y++) {
            Buffer.from(canvas.data).copy(
                data,
                y * w * 4,
                y * canvas.width * 4,
                y * canvas.width * 4 + copyWidth * 4,
            );
        }
        baseFrame = { width: w, height: h, data };
    }
    const embedded = [{ role: 'base', name: 'base', x: 0, y: 0, blend: 'replace', frame: baseFrame }];
    const encoded = [{
        image: planarOf(baseFrame),
        blend: 'replace',
        saveAs: 0,
        name: 'base',
    }];
    for (const [index, layer] of (Array.isArray(layers) ? layers : []).entries()) {
        if (!layer || !layer.data) continue;
        const frame = { width: layer.width, height: layer.height, data: layer.data };
        const blend = layer.blend === 'blend' || layer.blend === 'replace'
            ? layer.blend
            : (hasTransparency(frame) ? 'blend' : 'replace');
        const name = String(layer.name ?? `layer-${index + 1}`).slice(0, 200);
        const x = Math.trunc(Number(layer.x) || 0);
        const y = Math.trunc(Number(layer.y) || 0);
        encoded.push({
            image: planarOf(frame),
            x,
            y,
            blend,
            source: 0,
            saveAs: 0,
            name,
        });
        embedded.push({ role: 'layer', name, x, y, blend, frame });
    }
    const result = await module.format(
        { kind: 'layers', image: { width: w, height: h, layers: encoded } },
        { effort: Math.max(2, Math.min(9, Math.trunc(Number(effort) || 2))), fidelity: 'exact' },
    );
    if (!result?.bytes?.length) throw new Error('JPEG XL layer encoding returned no bytes.');
    let bytes = Buffer.from(result.bytes);
    if (metadata && typeof metadata === 'object') {
        const metadataModule = await jpegxlModule('jpegxl/metadata');
        if (typeof metadataModule?.edit === 'function') {
            try {
                const edited = await metadataModule.edit(new Uint8Array(bytes), { xmp: JSON.stringify(metadata) });
                if (edited?.length) bytes = Buffer.from(edited);
            } catch {
                // The layers are still valid without the XMP box.
            }
        }
    }
    // The decoder composites the native layers into the final frame and does not expose the
    // individual layer frames. A private container box carries every layer as its own JPEG XL
    // still, so the layers of a packed file can be extracted exactly later; standard decoders
    // ignore the unknown box.
    if (embedLayers && isContainerBytes(bytes)) {
        try {
            const entries = [];
            const chunks = [];
            let offset = 0;
            for (const item of embedded) {
                const encodedLayer = await jxlEncode(item.frame, { lossless: true });
                entries.push({
                    role: item.role,
                    name: item.name,
                    x: item.x,
                    y: item.y,
                    blend: item.blend,
                    width: item.frame.width,
                    height: item.frame.height,
                    offset,
                    length: encodedLayer.length,
                });
                chunks.push(encodedLayer);
                offset += encodedLayer.length;
            }
            const header = Buffer.from(JSON.stringify({
                version: 1,
                kind: 'u2ai-jxl-layer-data',
                width: w,
                height: h,
                entries,
            }), 'utf8');
            const length = Buffer.alloc(4);
            length.writeUInt32BE(header.length, 0);
            bytes = appendContainerBox(bytes, 'u2la', Buffer.concat([length, header, ...chunks]));
        } catch {
            // The native layers are valid even when the sidecar data cannot be encoded.
        }
    }
    return bytes;
}

/**
 * Extract the layers of a layered JPEG XL file.
 *
 * A file packed by `jxlPackLayers` carries the individual layer frames in its `u2la` box, so
 * every layer is decoded exactly (its own size, offset, blend mode and name). A layered file
 * from another encoder is decoded to its composite frame: the standard decoder coalesces the
 * native layers into the final picture, so that frame is returned as `composite` with no
 * separate layers.
 * @param {Buffer|Uint8Array} bytes
 * @returns {Promise<{ width: number, height: number,
 *   base: { name: string, x: number, y: number, blend: string, width: number, height: number,
 *     data: Buffer }|null,
 *   layers: Array<{ role: string, name: string, x: number, y: number, blend: string,
 *     width: number, height: number, data: Buffer }>,
 *   composite: { width: number, height: number, data: Buffer }|null,
 *   metadata: object|null, source: 'embedded'|'composite' }>}
 * @exports
 * @ai.hint io
 */
export async function jxlExtractLayers(bytes) {
    const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
    if (!isJxlBytes(input)) throw new Error('The bytes are not a JPEG XL picture.');
    const metadata = xmpFromContainer(input) ?? await jxlXmp(input);
    const box = isContainerBytes(input)
        ? containerBoxes(input).find((item) => item.type === 'u2la')
        : null;
    if (box && box.data.length >= 4) {
        try {
            const headerLength = box.data.readUInt32BE(0);
            if (headerLength > 0 && 4 + headerLength <= box.data.length) {
                const header = JSON.parse(box.data.subarray(4, 4 + headerLength).toString('utf8'));
                const payload = box.data.subarray(4 + headerLength);
                let base = null;
                const layers = [];
                for (const entry of Array.isArray(header?.entries) ? header.entries : []) {
                    const offset = Math.max(0, Math.trunc(Number(entry?.offset) || 0));
                    const length = Math.max(0, Math.trunc(Number(entry?.length) || 0));
                    if (!length || offset + length > payload.length) continue;
                    const frame = await jxlDecode(payload.subarray(offset, offset + length));
                    const item = {
                        role: String(entry?.role ?? 'layer'),
                        name: String(entry?.name ?? `layer-${layers.length + 1}`),
                        x: Math.trunc(Number(entry?.x) || 0),
                        y: Math.trunc(Number(entry?.y) || 0),
                        blend: String(entry?.blend ?? 'replace'),
                        width: frame.width,
                        height: frame.height,
                        data: frame.data,
                    };
                    if (item.role === 'base') base = item;
                    else layers.push(item);
                }
                if (base || layers.length) {
                    return {
                        width: Number(header?.width) || base?.width || 0,
                        height: Number(header?.height) || base?.height || 0,
                        base,
                        layers,
                        composite: null,
                        metadata,
                        source: 'embedded',
                    };
                }
            }
        } catch {
            // A malformed sidecar falls through to the composite frame below.
        }
    }
    const composite = await jxlDecode(input);
    return {
        width: composite.width,
        height: composite.height,
        base: null,
        layers: [],
        composite: { width: composite.width, height: composite.height, data: composite.data },
        metadata,
        source: 'composite',
    };
}

/**
 * Composite RGBA layers in memory, the same way a decoder composites the JPEG XL layers:
 * `replace` copies the box, `blend` is straight-alpha source-over.
 *
 * @param {{ width: number, height: number,
 *   base?: { width: number, height: number, data: Buffer|Uint8Array }|null,
 *   layers?: Array<{ width: number, height: number, data: Buffer|Uint8Array,
 *     x?: number, y?: number, blend?: 'replace'|'blend' }> }} request
 * @returns {{ width: number, height: number, data: Buffer }}
 * @exports
 * @ai.hint pure
 */
export function jxlComposite({ width, height, base = null, layers = [] } = {}) {
    const w = Math.trunc(Number(width) || 0);
    const h = Math.trunc(Number(height) || 0);
    const data = Buffer.alloc(w * h * 4);
    const blitReplace = (frame, ox, oy) => {
        for (let row = 0; row < frame.height; row++) {
            const ty = oy + row;
            if (ty < 0 || ty >= h) continue;
            for (let col = 0; col < frame.width; col++) {
                const tx = ox + col;
                if (tx < 0 || tx >= w) continue;
                const from = (row * frame.width + col) * 4;
                const to = (ty * w + tx) * 4;
                data[to] = frame.data[from];
                data[to + 1] = frame.data[from + 1];
                data[to + 2] = frame.data[from + 2];
                data[to + 3] = frame.data[from + 3];
            }
        }
    };
    const blitBlend = (frame, ox, oy) => {
        for (let row = 0; row < frame.height; row++) {
            const ty = oy + row;
            if (ty < 0 || ty >= h) continue;
            for (let col = 0; col < frame.width; col++) {
                const tx = ox + col;
                if (tx < 0 || tx >= w) continue;
                const from = (row * frame.width + col) * 4;
                const to = (ty * w + tx) * 4;
                const sa = frame.data[from + 3] / 255;
                if (sa === 0) continue;
                if (sa === 1) {
                    data[to] = frame.data[from];
                    data[to + 1] = frame.data[from + 1];
                    data[to + 2] = frame.data[from + 2];
                    data[to + 3] = 255;
                    continue;
                }
                const da = data[to + 3] / 255;
                const outA = sa + da * (1 - sa);
                for (let channel = 0; channel < 3; channel++) {
                    const value = outA > 0
                        ? (frame.data[from + channel] * sa + data[to + channel] * da * (1 - sa)) / outA
                        : 0;
                    data[to + channel] = Math.max(0, Math.min(255, Math.round(value)));
                }
                data[to + 3] = Math.max(0, Math.min(255, Math.round(outA * 255)));
            }
        }
    };
    if (base) blitReplace(base, 0, 0);
    for (const layer of Array.isArray(layers) ? layers : []) {
        if (!layer?.data) continue;
        const frame = { width: layer.width, height: layer.height, data: layer.data };
        const blend = layer.blend === 'blend' || layer.blend === 'replace'
            ? layer.blend
            : (hasTransparency(frame) ? 'blend' : 'replace');
        const x = Math.trunc(Number(layer.x) || 0);
        const y = Math.trunc(Number(layer.y) || 0);
        if (blend === 'replace') blitReplace(frame, x, y);
        else blitBlend(frame, x, y);
    }
    return { width: w, height: h, data };
}

/**
 * The difference between two frames of the same size: maximum and mean channel error and
 * a 0..100 similarity (100 is identical).
 * @param {{ width: number, height: number, data: Buffer|Uint8Array }} one
 * @param {{ width: number, height: number, data: Buffer|Uint8Array }} two
 * @returns {{ width: number, height: number, maxError: number, meanError: number, similarity: number }}
 * @exports
 * @ai.hint pure
 */
export function jxlFrameDifference(one, two) {
    const width = Math.min(one.width, two.width);
    const height = Math.min(one.height, two.height);
    let maxError = 0;
    let sum = 0;
    let count = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const a = (y * one.width + x) * 4;
            const b = (y * two.width + x) * 4;
            for (let channel = 0; channel < 4; channel++) {
                const delta = Math.abs(one.data[a + channel] - two.data[b + channel]);
                if (delta > maxError) maxError = delta;
                sum += delta;
                count += 1;
            }
        }
    }
    const meanError = count ? sum / count : 0;
    return {
        width,
        height,
        maxError,
        meanError: Number(meanError.toFixed(4)),
        similarity: Number((100 * (1 - meanError / 255)).toFixed(4)),
    };
}

/**
 * The XMP JSON metadata of a JPEG XL file, when the file carries one.
 * @param {Buffer|Uint8Array} bytes
 * @returns {Promise<object|null>}
 * @exports
 * @ai.hint io
 */
export async function jxlXmp(bytes) {
    try {
        const decoded = await jxlDecodeFrames(bytes);
        return decoded.metadata;
    } catch {
        return null;
    }
}
