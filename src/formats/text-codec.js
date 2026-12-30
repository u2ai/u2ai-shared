/**
 * @file src/formats/text-codec.js
 * @module formats/text-codec
 * @purpose Decode (and encode) the text encodings the agent meets every day:
 *          URI/URL percent-encoding, base64, base64url, hex and HTML entities.
 *
 *   A tool answer or a saved page often holds `%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82`
 *   or a wall of base64. The model asks the system to decode it once and reads the text,
 *   instead of guessing the bytes.
 *
 * @depends none
 * @usedBy tools/tools
 * @exports TEXT_ENCODINGS, decodeText, encodeText
 * @ai.tags text, encoding, decode
 * @ai.hint pure
 */

/** The encodings the codec knows. */
export const TEXT_ENCODINGS = Object.freeze(['auto', 'uri', 'uri_component', 'base64', 'base64url', 'hex', 'html']);

const HTML_ENTITIES = Object.freeze({
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
    copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
    laquo: '«', raquo: '»', times: '×', divide: '÷', deg: '°', plusmn: '±',
    euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', middot: '·',
    bull: '•', larr: '←', rarr: '→', uarr: '↑', darr: '↓', check: '✓',
});

/**
 * Whether bytes look like text: no zero bytes and few control characters.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 * @ai.hint pure
 */
function looksLikeText(bytes) {
    if (!bytes?.length) return true;
    let control = 0;
    const sample = bytes.length > 4096 ? bytes.subarray(0, 4096) : bytes;
    for (const byte of sample) {
        if (byte === 0) return false;
        if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) control += 1;
    }
    return control / sample.length < 0.02;
}

/**
 * Decode HTML entities: named ones and numeric `&#123;` / `&#x7b;`.
 * @param {string} text
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function decodeHtmlEntities(text) {
    return String(text ?? '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/gi, (match, dec, hex, name) => {
        if (dec !== undefined) {
            const code = Number(dec);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
        }
        if (hex !== undefined) {
            const code = Number.parseInt(hex, 16);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
        }
        const key = String(name ?? '').toLowerCase();
        return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, key) ? HTML_ENTITIES[key] : match;
    });
}

/**
 * Decode one base64/base64url string into bytes, or throw.
 * @param {string} text
 * @param {{ urlSafe?: boolean }} [options]
 * @returns {Buffer}
 * @ai.hint pure
 */
function decodeBase64Bytes(text, { urlSafe = false } = {}) {
    const cleaned = String(text ?? '').replace(/\s+/g, '');
    if (!cleaned) throw new Error('The base64 text is empty.');
    const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
        throw new Error('The text is not valid base64.');
    }
    const padding = normalized.length % 4;
    if (padding === 1) throw new Error('The length of the base64 text is wrong.');
    const padded = padding ? normalized + '='.repeat(4 - padding) : normalized;
    void urlSafe;
    return Buffer.from(padded, 'base64');
}

/**
 * Decode one text in the encoding named.
 * @param {string} source
 * @param {{ encoding?: string }} [options]
 * @returns {{ encoding: string, text: string, bytes: number|null, binary: boolean }}
 * @exports
 * @ai.hint pure
 */
export function decodeText(source, { encoding = 'auto' } = {}) {
    const raw = String(source ?? '');
    const kind = String(encoding ?? 'auto').trim().toLowerCase();
    if (kind === 'auto') {
        const data = /^data:[^,]*;base64,([\s\S]+)$/i.exec(raw.trim());
        if (data) return decodeText(data[1], { encoding: 'base64' });
        if (/%[0-9a-f]{2}/i.test(raw)) {
            try {
                return { encoding: 'uri_component', text: decodeURIComponent(raw), bytes: null, binary: false };
            } catch {
                return { encoding: 'uri', text: decodeURI(raw), bytes: null, binary: false };
            }
        }
        if (/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i.test(raw)) {
            return { encoding: 'html', text: decodeHtmlEntities(raw), bytes: null, binary: false };
        }
        if (/\\x[0-9a-f]{2}/i.test(raw)) {
            const bytes = Buffer.from(raw.replace(/\\x([0-9a-f]{2})/gi, '$1'), 'hex');
            const binary = !looksLikeText(bytes);
            return {
                encoding: 'hex',
                text: bytes.toString('utf8'),
                bytes: bytes.length,
                binary,
                ...(binary ? { hex: bytes.subarray(0, 64).toString('hex') } : {}),
            };
        }
        // A base64 stream: only letters, digits, +, /, = (or url-safe -,_).
        const compact = raw.replace(/\s+/g, '');
        if (compact.length >= 8 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) {
            try {
                const bytes = decodeBase64Bytes(compact, { urlSafe: /[-_]/.test(compact) });
                const binary = !looksLikeText(bytes);
                if (!binary) {
                    return {
                        encoding: /[-_]/.test(compact) ? 'base64url' : 'base64',
                        text: bytes.toString('utf8'),
                        bytes: bytes.length,
                        binary: false,
                    };
                }
            } catch {
                // Not base64: leave the text as it is.
            }
        }
        return { encoding: 'none', text: raw, bytes: null, binary: false };
    }
    if (kind === 'uri' || kind === 'uri_component') {
        return {
            encoding: kind,
            text: kind === 'uri' ? decodeURI(raw) : decodeURIComponent(raw),
            bytes: null,
            binary: false,
        };
    }
    if (kind === 'base64' || kind === 'base64url') {
        const bytes = decodeBase64Bytes(raw, { urlSafe: kind === 'base64url' });
        const binary = !looksLikeText(bytes);
        return {
            encoding: kind,
            text: bytes.toString('utf8'),
            bytes: bytes.length,
            binary,
            ...(binary ? { hex: bytes.subarray(0, 64).toString('hex') } : {}),
        };
    }
    if (kind === 'hex') {
        const cleaned = raw.trim().replace(/^0x/i, '').replace(/\\x/gi, '').replace(/[\s:,-]+/g, '');
        if (!cleaned || !/^[0-9a-f]+$/i.test(cleaned) || cleaned.length % 2) {
            throw new Error('The text is not valid hex.');
        }
        const bytes = Buffer.from(cleaned, 'hex');
        const binary = !looksLikeText(bytes);
        return {
            encoding: 'hex',
            text: bytes.toString('utf8'),
            bytes: bytes.length,
            binary,
            ...(binary ? { hex: bytes.subarray(0, 64).toString('hex') } : {}),
        };
    }
    if (kind === 'html' || kind === 'entities') {
        return { encoding: 'html', text: decodeHtmlEntities(raw), bytes: null, binary: false };
    }
    throw new Error(`The encoding ${encoding} is not known: use one of ${TEXT_ENCODINGS.join(', ')}.`);
}

/**
 * Encode text in the encoding named.
 * @param {string} source
 * @param {{ encoding?: string }} [options]
 * @returns {{ encoding: string, text: string }}
 * @exports
 * @ai.hint pure
 */
export function encodeText(source, { encoding = 'uri_component' } = {}) {
    const raw = String(source ?? '');
    let kind = String(encoding ?? 'uri_component').trim().toLowerCase();
    if (kind === 'auto') kind = 'uri_component';
    if (kind === 'uri') return { encoding: kind, text: encodeURI(raw) };
    if (kind === 'uri_component') return { encoding: kind, text: encodeURIComponent(raw) };
    if (kind === 'base64') return { encoding: kind, text: Buffer.from(raw, 'utf8').toString('base64') };
    if (kind === 'base64url') return { encoding: kind, text: Buffer.from(raw, 'utf8').toString('base64url') };
    if (kind === 'hex') return { encoding: kind, text: Buffer.from(raw, 'utf8').toString('hex') };
    if (kind === 'html') {
        const escaped = raw
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
        return { encoding: 'html', text: escaped };
    }
    throw new Error(`The encoding ${encoding} is not known: use one of ${TEXT_ENCODINGS.join(', ')}.`);
}
