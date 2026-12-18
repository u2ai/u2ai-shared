/**
 * @file src/utils/smartcrop.js
 * @module utils/smartcrop
 * @purpose Content-aware cropping of a raw RGBA frame (a port of smartcrop.js by Jonas Wagner,
 *          MIT) extended for the house: alpha-aware attention, focus regions (`boost`) and
 *          Node.js use without a canvas.
 *
 *   The frame is `{ width, height, data }` with `data` as a raw RGBA buffer — the same frame
 *   every raster engine of the house produces (`decodeRgba` of `image/raster`). No DOM, no
 *   canvas: the analysis runs on plain pixels, so the server, the images package and the
 *   measurer give the same crop for the same picture.
 *
 *   The improvements over the upstream library:
 *   - **Alpha is respected.** A transparent pixel of a cut-out PNG is not detail: it never
 *     pulls the crop. A mostly transparent frame with an opaque subject is focused on the
 *     subject (the bounding box of the alpha is a soft boost).
 *   - **`focus` replaces `boost` safely.** A focus box (pixels or a string `x,y,w,h`) is
 *     converted into a boost of the analysis grid, and `applyBoosts` clears the whole boost
 *     channel (the upstream loop cleared only the first scanline).
 *   - **A plain function API.** `smartCropBox(frame, options)` answers `{ x, y, width,
 *     height, score }` in the pixels of the source frame; `smartcrop.crop(input, options)`
 *     keeps the upstream promise face and accepts a frame too.
 *   - **Safe geometry.** Every box is clamped to the frame and is at least one pixel.
 *
 * @depends none
 * @usedBy image/smartcrop of the packages, tools of the images and the measurer
 * @exports DEFAULT_SMARTCROP_OPTIONS, smartcrop, smartCropBox, smartCropFrame, parseSmartcropAspect,
 *          parseSmartcropFocus, smartCropAnalysis
 * @ai.tags image, crop, smartcrop, attention
 * @ai.hint pure
 */

/**
 * smartcrop.js
 * A javascript library implementing content aware image cropping
 *
 * Copyright (C) 2018 Jonas Wagner
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

/** The default knobs of the analysis. The names of upstream smartcrop are kept. */
export const DEFAULT_SMARTCROP_OPTIONS = Object.freeze({
    width: 0,
    height: 0,
    aspect: 0,
    cropWidth: 0,
    cropHeight: 0,
    detailWeight: 0.2,
    skinColor: [0.78, 0.57, 0.44],
    skinBias: 0.01,
    skinBrightnessMin: 0.2,
    skinBrightnessMax: 1.0,
    skinThreshold: 0.8,
    skinWeight: 1.8,
    saturationBrightnessMin: 0.05,
    saturationBrightnessMax: 0.9,
    saturationThreshold: 0.4,
    saturationBias: 0.2,
    saturationWeight: 0.1,
    scoreDownSample: 8,
    step: 8,
    scaleStep: 0.1,
    minScale: 0.8,
    maxScale: 1.0,
    edgeRadius: 0.4,
    edgeWeight: -20.0,
    outsideImportance: -0.5,
    boostWeight: 100.0,
    focusWeight: 1.0,
    alphaWeight: 1.0,
    ruleOfThirds: true,
    alphaAware: true,
    prescale: false,
    debug: false,
});

const min = Math.min;
const max = Math.max;
const abs = Math.abs;
const sqrt = Math.sqrt;

/**
 * `x,y,w,h` / `x y w h` / `x,y` (a point -> a tiny box) as a pixel box, or null.
 * @param {unknown} value
 * @param {{ width?: number, height?: number }|null} [frame]
 * @returns {{ x: number, y: number, width: number, height: number }|null}
 * @exports
 * @ai.hint pure
 */
export function parseSmartcropFocus(value, frame = null) {
    if (value == null || value === '') return null;
    if (Array.isArray(value) && value.length >= 2) {
        const [x, y, w, h] = value.map((item) => Number(item));
        if (![x, y].every(Number.isFinite)) return null;
        const width = Number.isFinite(w) && w > 0 ? w : 1;
        const height = Number.isFinite(h) && h > 0 ? h : 1;
        return normalizeFocusBox({ x, y, width, height }, frame);
    }
    if (typeof value === 'object') {
        const box = value.box ?? value;
        const x = Number(box.x);
        const y = Number(box.y);
        const width = Number(box.width);
        const height = Number(box.height);
        if (![x, y].every(Number.isFinite)) return null;
        return normalizeFocusBox({
            x, y,
            width: Number.isFinite(width) && width > 0 ? width : 1,
            height: Number.isFinite(height) && height > 0 ? height : 1,
        }, frame);
    }
    const parts = String(value).split(/[\s,;:]+/).map((item) => Number(item)).filter((item) => Number.isFinite(item));
    if (parts.length >= 4) {
        return normalizeFocusBox(
            { x: parts[0], y: parts[1], width: Math.max(1, parts[2]), height: Math.max(1, parts[3]) },
            frame,
        );
    }
    if (parts.length >= 2) {
        return normalizeFocusBox({ x: parts[0], y: parts[1], width: 1, height: 1 }, frame);
    }
    return null;
}

/** @param {object} box @param {{ width?: number, height?: number }|null} frame */
function normalizeFocusBox(box, frame) {
    const frameWidth = Number(frame?.width) > 0 ? Number(frame.width) : null;
    const frameHeight = Number(frame?.height) > 0 ? Number(frame.height) : null;
    let x = Number(box.x);
    let y = Number(box.y);
    let width = Number(box.width);
    let height = Number(box.height);
    // A normalized box (0..1) is read as a share of the frame.
    if (frameWidth && frameHeight && Math.abs(x) <= 1 && Math.abs(y) <= 1 && width <= 1 && height <= 1) {
        x *= frameWidth;
        y *= frameHeight;
        width *= frameWidth;
        height *= frameHeight;
    }
    if (![x, y, width, height].every(Number.isFinite)) return null;
    if (frameWidth) {
        x = Math.floor(min(max(0, x), frameWidth - 1));
        width = min(width, frameWidth - x);
    }
    if (frameHeight) {
        y = Math.floor(min(max(0, y), frameHeight - 1));
        height = min(height, frameHeight - y);
    }
    return { x, y, width: Math.max(1, Math.ceil(width)), height: Math.max(1, Math.ceil(height)) };
}

/**
 * The aspect ratio of a target: a number (`1.5`), a ratio (`"16:9"`), or `{ width, height }`.
 * Zero / null when it does not name one.
 * @param {unknown} value
 * @returns {number}
 * @exports
 * @ai.hint pure
 */
export function parseSmartcropAspect(value) {
    if (value == null || value === '') return 0;
    if (typeof value === 'number') return value > 0 && Number.isFinite(value) ? value : 0;
    if (typeof value === 'object') {
        const width = Number(value.width);
        const height = Number(value.height);
        return width > 0 && height > 0 ? width / height : 0;
    }
    const text = String(value).trim().toLowerCase();
    const ratio = /^(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)$/.exec(text);
    if (ratio) {
        const width = Number(ratio[1]);
        const height = Number(ratio[2]);
        return width > 0 && height > 0 ? width / height : 0;
    }
    const number = Number(text);
    return number > 0 && Number.isFinite(number) ? number : 0;
}

/**
 * A frame validated: `{ width, height, data }` of RGBA bytes.
 * @param {object} frame
 * @returns {boolean}
 * @ai.hint pure
 */
function validFrame(frame) {
    return Boolean(frame) && Number.isInteger(frame.width) && Number.isInteger(frame.height)
        && frame.width > 0 && frame.height > 0
        && frame.data && frame.data.length >= frame.width * frame.height * 4;
}

/**
 * Does the frame have usable transparency? True when at least 2% of pixels are transparent and
 * at least 2% are opaque — a cut-out with a real subject.
 * @param {{ width: number, height: number, data: Uint8Array }} frame
 * @returns {{ cutout: boolean, bbox: { x: number, y: number, width: number, height: number }|null }}
 * @ai.hint pure
 */
function alphaShape(frame) {
    const { width, height, data } = frame;
    let clear = 0;
    let solid = 0;
    let left = width;
    let top = height;
    let right = -1;
    let bottom = -1;
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const alpha = data[(y * width + x) * 4 + 3];
            if (alpha < 16) {
                clear += 1;
                continue;
            }
            if (alpha > 200) {
                solid += 1;
                if (x < left) left = x;
                if (x > right) right = x;
                if (y < top) top = y;
                if (y > bottom) bottom = y;
            }
        }
    }
    const total = width * height;
    const cutout = clear > total * 0.02 && solid > total * 0.02 && right >= left && bottom >= top;
    return {
        cutout,
        bbox: cutout ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : null,
    };
}

function cie(r, g, b) {
    return 0.5126 * b + 0.7152 * g + 0.0722 * r;
}

function sample(id, p) {
    return cie(id[p], id[p + 1], id[p + 2]);
}

function saturation(r, g, b) {
    const maximum = max(r / 255, g / 255, b / 255);
    const minimum = min(r / 255, g / 255, b / 255);
    if (maximum === minimum) return 0;
    const l = (maximum + minimum) / 2;
    const d = maximum - minimum;
    return l > 0.5 ? d / (2 - maximum - minimum) : d / (maximum + minimum);
}

function skinColor(options, r, g, b) {
    const mag = sqrt(r * r + g * g + b * b) || 1;
    const rd = r / mag - options.skinColor[0];
    const gd = g / mag - options.skinColor[1];
    const bd = b / mag - options.skinColor[2];
    const d = sqrt(rd * rd + gd * gd + bd * bd);
    return 1 - d;
}

// Gets value in the range of [0, 1] where 0 is the center of the pictures
// returns weight of rule of thirds [0, 1]
function thirds(x) {
    x = (((x - 1 / 3 + 1.0) % 2.0) * 0.5 - 0.5) * 16;
    return Math.max(1.0 - x * x, 0.0);
}

function importance(options, crop, x, y) {
    if (crop.x > x || x >= crop.x + crop.width || crop.y > y || y >= crop.y + crop.height) {
        return options.outsideImportance;
    }
    const nx = (x - crop.x) / crop.width;
    const ny = (y - crop.y) / crop.height;
    const px = abs(0.5 - nx) * 2;
    const py = abs(0.5 - ny) * 2;
    const dx = Math.max(px - 1.0 + options.edgeRadius, 0);
    const dy = Math.max(py - 1.0 + options.edgeRadius, 0);
    const d = (dx * dx + dy * dy) * options.edgeWeight;
    let s = 1.41 - sqrt(px * px + py * py);
    if (options.ruleOfThirds) {
        s += Math.max(0, s + d + 0.5) * 1.2 * (thirds(px) + thirds(py));
    }
    return s + d;
}

class ImgData {
    constructor(width, height, data = null) {
        this.width = width;
        this.height = height;
        this.data = data ? new Uint8ClampedArray(data) : new Uint8ClampedArray(width * height * 4);
    }
}

function downSample(input, factor) {
    const idata = input.data;
    const iwidth = input.width;
    const width = Math.floor(input.width / factor);
    const height = Math.floor(input.height / factor);
    const output = new ImgData(width, height);
    const data = output.data;
    const ifactor2 = 1 / (factor * factor);
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const i = (y * width + x) * 4;
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 0;
            let mr = 0;
            let mg = 0;
            for (let v = 0; v < factor; v += 1) {
                for (let u = 0; u < factor; u += 1) {
                    const j = ((y * factor + v) * iwidth + (x * factor + u)) * 4;
                    r += idata[j];
                    g += idata[j + 1];
                    b += idata[j + 2];
                    a += idata[j + 3];
                    mr = Math.max(mr, idata[j]);
                    mg = Math.max(mg, idata[j + 1]);
                }
            }
            data[i] = r * ifactor2 * 0.5 + mr * 0.5;
            data[i + 1] = g * ifactor2 * 0.7 + mg * 0.3;
            data[i + 2] = b * ifactor2;
            data[i + 3] = a * ifactor2;
        }
    }
    return output;
}

function edgeDetect(frame, output, alphaMask = null) {
    const id = frame.data;
    const od = output.data;
    const w = frame.width;
    const h = frame.height;
    for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
            const p = (y * w + x) * 4;
            const weight = alphaMask ? alphaMask[y * w + x] / 255 : 1;
            if (weight <= 0) {
                od[p + 1] = 0;
                continue;
            }
            let lightness;
            if (x === 0 || x >= w - 1 || y === 0 || y >= h - 1) {
                lightness = sample(id, p);
            } else {
                lightness = sample(id, p) * 4
                    - sample(id, p - w * 4) - sample(id, p - 4)
                    - sample(id, p + 4) - sample(id, p + w * 4);
            }
            od[p + 1] = lightness * weight;
        }
    }
}

function skinDetect(options, frame, output, alphaMask = null) {
    const id = frame.data;
    const od = output.data;
    const w = frame.width;
    const h = frame.height;
    for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
            const p = (y * w + x) * 4;
            const weight = alphaMask ? alphaMask[y * w + x] / 255 : 1;
            if (weight <= 0) {
                od[p] = 0;
                continue;
            }
            const lightness = cie(id[p], id[p + 1], id[p + 2]) / 255;
            const skin = skinColor(options, id[p], id[p + 1], id[p + 2]);
            const isSkinColor = skin > options.skinThreshold;
            const isSkinBrightness = lightness >= options.skinBrightnessMin && lightness <= options.skinBrightnessMax;
            if (isSkinColor && isSkinBrightness) {
                od[p] = (skin - options.skinThreshold) * (255 / (1 - options.skinThreshold)) * weight;
            } else {
                od[p] = 0;
            }
        }
    }
}

function saturationDetect(options, frame, output, alphaMask = null) {
    const id = frame.data;
    const od = output.data;
    const w = frame.width;
    const h = frame.height;
    for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
            const p = (y * w + x) * 4;
            const weight = alphaMask ? alphaMask[y * w + x] / 255 : 1;
            if (weight <= 0) {
                od[p + 2] = 0;
                continue;
            }
            const lightness = cie(id[p], id[p + 1], id[p + 2]) / 255;
            const sat = saturation(id[p], id[p + 1], id[p + 2]);
            const acceptableSaturation = sat > options.saturationThreshold;
            const acceptableLightness = lightness >= options.saturationBrightnessMin && lightness <= options.saturationBrightnessMax;
            if (acceptableLightness && acceptableSaturation) {
                od[p + 2] = (sat - options.saturationThreshold) * (255 / (1 - options.saturationThreshold)) * weight;
            } else {
                od[p + 2] = 0;
            }
        }
    }
}

function applyBoosts(options, output) {
    const boosts = Array.isArray(options.boost) ? options.boost : [];
    if (!boosts.length) return;
    const od = output.data;
    // The upstream loop cleared only `output.width` bytes; the boost channel is every 4th byte.
    for (let i = 0; i < od.length; i += 4) od[i + 3] = 0;
    for (const raw of boosts) {
        if (!raw || typeof raw !== 'object') continue;
        const x0 = Math.floor(Number(raw.x) || 0);
        const y0 = Math.floor(Number(raw.y) || 0);
        const x1 = Math.ceil((Number(raw.x) || 0) + (Number(raw.width) || 0));
        const y1 = Math.ceil((Number(raw.y) || 0) + (Number(raw.height) || 0));
        const weight = Number(raw.weight ?? 1) * 255;
        if (!Number.isFinite(weight)) continue;
        for (let y = Math.max(0, y0); y < Math.min(output.height, y1); y += 1) {
            for (let x = Math.max(0, x0); x < Math.min(output.width, x1); x += 1) {
                const i = (y * output.width + x) * 4;
                od[i + 3] += weight;
            }
        }
    }
}

function generateCrops(options, width, height) {
    const results = [];
    const minDimension = min(width, height);
    const cropWidth = options.cropWidth || minDimension;
    const cropHeight = options.cropHeight || minDimension;
    for (let scale = options.maxScale; scale >= options.minScale - 1e-9; scale -= options.scaleStep) {
        const w = Math.ceil(cropWidth * scale);
        const h = Math.ceil(cropHeight * scale);
        if (w < 1 || h < 1) continue;
        for (let y = 0; y + h <= height; y += options.step) {
            for (let x = 0; x + w <= width; x += options.step) {
                results.push({ x, y, width: w, height: h });
            }
        }
    }
    return results;
}

/** The box of the focus, from the raw option and the frame. @ai.hint pure */
function focusBoxOf(options, frame) {
    if (!options.focus) return null;
    return parseSmartcropFocus(options.focus, frame);
}

/** The share of the target box a crop covers: 0..1. @ai.hint pure */
function coverageOf(crop, target) {
    if (!target) return 0;
    const left = Math.max(crop.x, target.x);
    const top = Math.max(crop.y, target.y);
    const right = Math.min(crop.x + crop.width, target.x + target.width);
    const bottom = Math.min(crop.y + crop.height, target.y + target.height);
    const shared = Math.max(0, right - left) * Math.max(0, bottom - top);
    const area = Math.max(1, target.width * target.height);
    return Math.min(1, shared / area);
}

/** A 2D prefix sum of the opaque pixels of a frame, for O(1) coverage of a crop. @ai.hint pure */
function opaqueIntegral(frame, threshold = 128) {
    const { width, height, data } = frame;
    const sums = new Int32Array((width + 1) * (height + 1));
    const stride = width + 1;
    for (let y = 0; y < height; y += 1) {
        let row = 0;
        for (let x = 0; x < width; x += 1) {
            const alpha = data[(y * width + x) * 4 + 3];
            row += alpha >= threshold ? 1 : 0;
            sums[(y + 1) * stride + (x + 1)] = sums[y * stride + (x + 1)] + row;
        }
    }
    const total = sums[height * stride + width];
    const count = (crop) => {
        const x0 = Math.max(0, Math.min(width, Math.floor(crop.x)));
        const y0 = Math.max(0, Math.min(height, Math.floor(crop.y)));
        const x1 = Math.max(0, Math.min(width, Math.ceil(crop.x + crop.width)));
        const y1 = Math.max(0, Math.min(height, Math.ceil(crop.y + crop.height)));
        return sums[y1 * stride + x1] - sums[y0 * stride + x1] - sums[y1 * stride + x0] + sums[y0 * stride + x0];
    };
    return { total, count };
}

function score(options, output, crop) {
    const result = { detail: 0, saturation: 0, skin: 0, boost: 0, focus: 0, alpha: 0, total: 0 };
    const od = output.data;
    const downSampleStep = options.scoreDownSample;
    const invDownSample = 1 / downSampleStep;
    const outputHeightDownSample = output.height * downSampleStep;
    const outputWidthDownSample = output.width * downSampleStep;
    const outputWidth = output.width;
    for (let y = 0; y < outputHeightDownSample; y += downSampleStep) {
        for (let x = 0; x < outputWidthDownSample; x += downSampleStep) {
            const p = (~~(y * invDownSample) * outputWidth + ~~(x * invDownSample)) * 4;
            const i = importance(options, crop, x, y);
            const detail = od[p + 1] / 255;
            result.skin += (od[p] / 255) * (detail + options.skinBias) * i;
            result.detail += detail * i;
            result.saturation += (od[p + 2] / 255) * (detail + options.saturationBias) * i;
            result.boost += (od[p + 3] / 255) * i;
        }
    }
    if (options._focus) result.focus = coverageOf(crop, options._focus);
    if (options._opaque?.total > 0) {
        result.alpha = options._opaque.count(crop) / options._opaque.total;
    }
    result.total = (
        result.detail * options.detailWeight
        + result.skin * options.skinWeight
        + result.saturation * options.saturationWeight
        + result.boost * options.boostWeight
    ) / Math.max(1, crop.width * crop.height)
        + result.focus * options.focusWeight * 2
        + result.alpha * options.alphaWeight;
    return result;
}

/**
 * The analysis of a frame: the crop candidates and the best one.
 * @param {object} frame raw RGBA frame
 * @param {object} [options]
 * @returns {{ topCrop: object|null, crops?: object[], shape: object }}
 * @exports
 * @ai.hint pure
 */
export function smartCropAnalysis(frame, options = {}) {
    if (!validFrame(frame)) throw new Error('smartcrop: a frame with width, height and RGBA data is needed.');
    const opts = { ...DEFAULT_SMARTCROP_OPTIONS, ...(options ?? {}) };
    const aspect = parseSmartcropAspect(opts.aspect)
        || (opts.width > 0 && opts.height > 0 ? opts.width / opts.height : 0);
    if (aspect > 0) {
        opts.width = aspect;
        opts.height = 1;
    }
    const shape = opts.alphaAware ? alphaShape(frame) : { cutout: false, bbox: null };
    opts._focus = focusBoxOf(opts, frame);
    opts._opaque = shape.cutout ? opaqueIntegral(frame) : null;
    const boosted = [];
    for (const item of Array.isArray(opts.boost) ? opts.boost : []) {
        if (item && typeof item === 'object') boosted.push({ weight: 1, ...item });
    }
    if (opts._focus) boosted.push({ ...opts._focus, weight: 0.5 });
    opts.boost = boosted;

    if (aspect > 0) {
        const scale = min(frame.width / opts.width, frame.height / opts.height);
        opts.cropWidth = Math.ceil(opts.width * scale);
        opts.cropHeight = Math.ceil(opts.height * scale);
        opts.minScale = min(opts.maxScale, max(1 / scale, opts.minScale));
        if (opts.cropWidth > frame.width) opts.cropWidth = frame.width;
        if (opts.cropHeight > frame.height) opts.cropHeight = frame.height;
    }
    if (opts.prescale !== false) {
        const prescale = min(max(256 / frame.width, 256 / frame.height), 1);
        if (prescale < 1) {
            opts.cropWidth = Math.ceil(opts.cropWidth * prescale);
            opts.cropHeight = Math.ceil(opts.cropHeight * prescale);
            opts.boost = opts.boost.map((boost) => ({
                x: Math.floor(boost.x * prescale),
                y: Math.floor(boost.y * prescale),
                width: Math.ceil(boost.width * prescale),
                height: Math.ceil(boost.height * prescale),
                weight: boost.weight,
            }));
        }
    }

    const alphaMask = opts.alphaAware ? buildAlphaMask(frame) : null;
    const output = new ImgData(frame.width, frame.height);
    edgeDetect(frame, output, alphaMask);
    skinDetect(opts, frame, output, alphaMask);
    saturationDetect(opts, frame, output, alphaMask);
    applyBoosts(opts, output);
    const scoreOutput = downSample(output, opts.scoreDownSample);

    let topScore = -Infinity;
    let topCrop = null;
    const crops = generateCrops(opts, frame.width, frame.height);
    for (const crop of crops) {
        crop.score = score(opts, scoreOutput, crop);
        if (crop.score.total > topScore) {
            topCrop = crop;
            topScore = crop.score.total;
        }
    }
    // A frame smaller than the step grid or with no candidate: the whole frame.
    if (!topCrop) {
        const width = opts.cropWidth > 0 ? min(frame.width, opts.cropWidth) : frame.width;
        const height = opts.cropHeight > 0 ? min(frame.height, opts.cropHeight) : frame.height;
        topCrop = { x: Math.floor((frame.width - width) / 2), y: Math.floor((frame.height - height) / 2), width: Math.ceil(width), height: Math.ceil(height), score: { total: 0 } };
    }
    topCrop = clampBox(topCrop, frame.width, frame.height);
    const result = { topCrop, shape };
    if (opts.debug) {
        result.crops = crops;
        result.debugOutput = output;
        result.debugOptions = opts;
        result.debugTopCrop = { ...topCrop };
    }
    return result;
}

function buildAlphaMask(frame) {
    const { width, height, data } = frame;
    const mask = new Uint8Array(width * height);
    for (let index = 0; index < width * height; index += 1) mask[index] = data[index * 4 + 3];
    return mask;
}

function clampBox(crop, width, height) {
    const w = max(1, min(width, Math.ceil(Number(crop.width) || width)));
    const h = max(1, min(height, Math.ceil(Number(crop.height) || height)));
    const x = max(0, min(width - w, Math.floor(Number(crop.x) || 0)));
    const y = max(0, min(height - h, Math.floor(Number(crop.y) || 0)));
    return { ...crop, x, y, width: w, height: h };
}

/**
 * The best crop box of a raw RGBA frame: synchronous and canvas-free.
 * @param {{ width: number, height: number, data: Uint8Array|Buffer }} frame
 * @param {{ aspect?: number|string|object, width?: number, height?: number, focus?: unknown,
 *   boost?: object[], minScale?: number, maxScale?: number, step?: number, alphaAware?: boolean }} [options]
 * @returns {{ x: number, y: number, width: number, height: number, score: object }}
 * @exports
 * @ai.hint pure
 */
export function smartCropBox(frame, options = {}) {
    return smartCropAnalysis(frame, options).topCrop;
}

/**
 * The upstream face of `smartcrop.crop`: a promise of `{ topCrop, ... }`.
 *
 * The input may be a raw RGBA frame or an image-like object with a canvas factory (the
 * browser transcript). In Node.js the frame is the way.
 * @param {object} input frame or image
 * @param {object} [options]
 * @returns {Promise<{ topCrop: object, shape?: object }>}
 * @exports
 * @ai.hint pure
 */
function crop(input, options = {}) {
    if (validFrame(input)) {
        return Promise.resolve(smartCropAnalysis(input, options));
    }
    if (typeof input?.getContext === 'function' || (input && typeof input.naturalWidth === 'number')) {
        const opts = options ?? {};
        const width = input.naturalWidth || input.width;
        const height = input.naturalHeight || input.height;
        if (opts.aspect) {
            opts.width = opts.aspect;
            opts.height = 1;
        }
        const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
        if (!canvas) return Promise.reject(new Error('smartcrop: no canvas in this environment; pass a raw frame.'));
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(input, 0, 0);
        const id = ctx.getImageData(0, 0, width, height);
        return Promise.resolve(smartCropAnalysis({ width, height, data: id.data }, opts));
    }
    return Promise.reject(new Error('smartcrop: expected a raw RGBA frame { width, height, data }.'));
}

/** The named API of the port. */
export const smartcrop = Object.freeze({
    DEFAULTS: DEFAULT_SMARTCROP_OPTIONS,
    crop,
    box: smartCropBox,
    analyse: smartCropAnalysis,
    importance,
    ImgData,
    _downSample: downSample,
    parseFocus: parseSmartcropFocus,
    parseAspect: parseSmartcropAspect,
});

/** The frame face of `smartcrop.box`, spelled out for the callers. */
export const smartCropFrame = smartCropBox;

export default smartcrop;
