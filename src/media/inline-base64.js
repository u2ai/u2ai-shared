/**
 * @file src/media/inline-base64.js
 * @module media/inline-base64
 * @purpose Find, read and replace base64 data inside a text file (inline assets).
 *
 *   A stylesheet or a script keeps a small picture, an icon or an SVG as
 *   `data:image/svg+xml;base64,…` or as a long quoted base64 literal. The model cannot
 *   read or rewrite a wall of letters; so the house decodes the payload, gives the text
 *   (an SVG is XML), and packs the changed text back into the same place — keeping the
 *   prefix, the quotes and the rest of the file.
 *
 * @depends node:path, media/data-urls
 * @usedBy tools/tools
 * @exports INLINE_BASE64_MIN, findBase64Payloads, readBase64Payload, replaceBase64Payload
 * @ai.tags base64, data-urls, inline, media
 * @ai.hint pure
 */

import { sniffType, isTextBytes, DATA_URL_PATTERN } from './data-urls.js';

/** The shortest quoted base64 literal that is treated as an embedded asset. */
export const INLINE_BASE64_MIN = 32;

/**
 * The 1-based line of a position in a text.
 * @param {string} text
 * @param {number} offset
 * @returns {number}
 * @ai.hint pure
 */
function lineAt(text, offset) {
    let line = 1;
    for (let i = 0; i < offset && i < text.length; i += 1) {
        if (text[i] === '\n') line += 1;
    }
    return line;
}

/**
 * Decode the payload and decide what it is.
 * @param {string} base64
 * @param {string} mime
 * @returns {{ bytes: Buffer, mime: string, kind: 'text'|'binary', text: string|null, urlSafe: boolean, padded: boolean }}
 * @ai.hint pure
 */
function decodePayload(base64, mime) {
    const raw = String(base64 ?? '');
    const urlSafe = /[-_]/.test(raw) && !/[+/]/.test(raw);
    const padded = /=+$/.test(raw.trim());
    const cleaned = raw.replace(/\s+/g, '');
    const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
    const missing = normalized.length % 4;
    const paddedText = missing ? normalized + '='.repeat(4 - missing) : normalized;
    const bytes = Buffer.from(paddedText, 'base64');
    // The round trip proves it is really base64 and not some other text.
    const round = bytes.toString(urlSafe ? 'base64url' : 'base64').replace(/=+$/, '');
    if (round !== cleaned.replace(/=+$/, '')) {
        throw new Error('The inline payload is not valid base64.');
    }
    const sniffed = sniffType(bytes, mime || '');
    const kind = sniffed.kind === 'text' || isTextBytes(bytes) ? 'text' : 'binary';
    return {
        bytes,
        mime: sniffed.mime || mime || 'application/octet-stream',
        kind,
        text: kind === 'text' ? bytes.toString('utf8') : null,
        urlSafe,
        padded,
    };
}

/**
 * Find every inline base64 payload of a text: data URLs and long quoted base64 literals.
 *
 * A quoted literal is accepted only when its decoded bytes are a text document (SVG, XML,
 * JSON, HTML) or a file format the house knows by its magic bytes — so a random long
 * identifier is not mistaken for an asset.
 * @param {string} source
 * @returns {object[]}
 * @exports
 * @ai.hint pure
 */
export function findBase64Payloads(source) {
    const text = String(source ?? '');
    const found = [];
    const covered = [];
    const overlaps = (start, end) => covered.some((range) => start < range.end && end > range.start);
    const add = (item) => {
        found.push(item);
        covered.push({ start: item.start, end: item.end });
    };
    const pattern = new RegExp(DATA_URL_PATTERN.source, 'gi');
    for (const match of text.matchAll(pattern)) {
        const full = match[0];
        const mime = String(match[1] ?? '').toLowerCase();
        const params = String(match[2] ?? '');
        const saysBase64 = Boolean(match[3]);
        if (!saysBase64) continue;
        const payload = String(match[4] ?? '');
        if (payload.length < 8) continue;
        const start = match.index ?? 0;
        const payloadStart = start + full.length - payload.length;
        const payloadEnd = start + full.length;
        let decoded;
        try {
            decoded = decodePayload(payload, mime);
        } catch {
            continue;
        }
        add({
            source: 'data-url',
            start,
            end: payloadEnd,
            payloadStart,
            payloadEnd,
            prefixStart: start,
            prefixEnd: payloadStart,
            mime: mime || decoded.mime,
            params,
            base64: payload,
            ...decoded,
        });
    }
    // Quoted base64 literals: '...', "...", `...`.
    const literal = /(['"`])([A-Za-z0-9+/_-]{32,}={0,2})\1/g;
    for (const match of text.matchAll(literal)) {
        const quote = match[1];
        const payload = match[2];
        const start = match.index ?? 0;
        const payloadStart = start + quote.length;
        const payloadEnd = payloadStart + payload.length;
        if (overlaps(payloadStart, payloadEnd)) continue;
        if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(payload)) continue;
        let decoded;
        try {
            decoded = decodePayload(payload, '');
        } catch {
            continue;
        }
        const head = String(decoded.text ?? '').trimStart().slice(0, 64).toLowerCase();
        const isDocument = decoded.kind === 'text'
            && (head.startsWith('<') || head.startsWith('{') || head.startsWith('['));
        const knownMagic = decoded.kind === 'binary' && decoded.mime !== 'application/octet-stream';
        if (!isDocument && !knownMagic) continue;
        add({
            source: 'literal',
            start,
            end: payloadEnd,
            payloadStart: payloadEnd - payload.length,
            payloadEnd,
            prefixStart: start,
            prefixEnd: start + quote.length,
            mime: decoded.mime,
            params: '',
            base64: payload,
            ...decoded,
        });
    }
    found.sort((a, b) => a.start - b.start);
    return found.map((item, index) => ({
        ...item,
        index,
        line: lineAt(text, item.start),
    }));
}

/**
 * Pick one payload by index, line or MIME type.
 * @param {object[]} payloads
 * @param {{ index?: number|null, line?: number|null, mime?: string|null }} [selector]
 * @returns {object}
 * @ai.hint pure
 */
export function pickBase64Payload(payloads, selector = {}) {
    return pickPayload(payloads, selector);
}

/**
 * Pick one payload by index, line or MIME type.
 * @param {object[]} payloads
 * @param {{ index?: number|null, line?: number|null, mime?: string|null }} [selector]
 * @returns {object}
 * @ai.hint pure
 */
function pickPayload(payloads, { index = null, line = null, mime = null } = {}) {
    if (!payloads.length) throw new Error('The file has no inline base64 payload (no data:…;base64 and no long quoted base64 literal).');
    if (Number.isInteger(index)) {
        const found = payloads[index];
        if (!found) throw new Error(`The index ${index} is out of range: the file has ${payloads.length} payload(s), numbered from 0.`);
        return found;
    }
    if (Number.isInteger(line) && line > 0) {
        const onLine = payloads.filter((item) => item.line === line);
        if (!onLine.length) throw new Error(`There is no inline base64 payload on line ${line}.`);
        if (onLine.length === 1) return onLine[0];
        const wanted = String(mime ?? '').trim().toLowerCase();
        if (wanted) {
            const filtered = onLine.filter((item) => item.mime.toLowerCase().includes(wanted));
            if (filtered.length === 1) return filtered[0];
        }
        throw new Error(`Line ${line} has ${onLine.length} payloads (indices ${onLine.map((item) => item.index).join(', ')}); name the index.`);
    }
    if (mime && String(mime).trim()) {
        const wanted = String(mime).trim().toLowerCase();
        const matched = payloads.filter((item) => item.mime.toLowerCase().includes(wanted));
        if (matched.length === 1) return matched[0];
        if (matched.length > 1) {
            throw new Error(`${matched.length} payloads match ${mime} (indices ${matched.map((item) => item.index).join(', ')}); name the index.`);
        }
        throw new Error(`There is no payload of type ${mime}.`);
    }
    if (payloads.length === 1) return payloads[0];
    throw new Error(`The file has ${payloads.length} payloads (indices ${payloads.map((item) => item.index).join(', ')}); name the index, the line or the MIME type.`);
}

/**
 * The description of one payload for the model: a short line or the decoded text.
 * @param {object} payload
 * @param {{ detail?: boolean, maxTextBytes?: number }} [options]
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function readBase64Payload(payload, { detail = false, maxTextBytes = 256 * 1024 } = {}) {
    const where = `#${payload.index} (line ${payload.line}, ${payload.source === 'data-url' ? 'data URL' : 'quoted base64'})`;
    const type = `${payload.mime}, ${payload.bytes.length} bytes`;
    if (!detail) return `${where}: ${type}${payload.kind === 'text' ? ' — text' : ' — binary'}`;
    if (payload.kind === 'text') {
        const text = String(payload.text ?? '');
        const bytes = Buffer.byteLength(text, 'utf8');
        if (bytes > maxTextBytes) {
            return `${where}: ${type}\n${text.slice(0, Math.max(0, maxTextBytes))}\n…the decoded text is cut (${bytes} bytes); replace it with a smaller document or use edit_base64 with content.`;
        }
        return `${where}: ${type}\n${text}`;
    }
    const hex = payload.bytes.subarray(0, 64).toString('hex');
    return `${where}: ${type} — binary\nhex (first ${Math.min(64, payload.bytes.length)} bytes): ${hex}`;
}

/**
 * Replace one inline payload with new decoded content (or bytes).
 *
 * @param {string} source the whole file text
 * @param {{ index?: number|null, line?: number|null, mime?: string|null,
 *           content?: string|null, base64?: string|null, sourceBytes?: Uint8Array|Buffer|null,
 *           newMime?: string|null, maxBytes?: number }} request
 * @returns {{ text: string, payload: object, mime: string, size: number, oldSize: number }}
 * @exports
 * @ai.hint pure
 */
export function replaceBase64Payload(source, {
    index = null,
    line = null,
    mime = null,
    content = null,
    base64 = null,
    sourceBytes = null,
    newMime = null,
    maxBytes = 4 * 1024 * 1024,
} = {}) {
    const text = String(source ?? '');
    const payloads = findBase64Payloads(text);
    const target = pickPayload(payloads, { index, line, mime });
    let bytes;
    const hasContent = typeof content === 'string';
    const hasBase64 = typeof base64 === 'string';
    const hasSource = sourceBytes instanceof Uint8Array || Buffer.isBuffer(sourceBytes);
    const given = [hasContent, hasBase64, hasSource].filter(Boolean).length;
    if (given !== 1) {
        throw new Error('Give exactly one of `content` (the decoded text), `base64` (raw base64) or `source_file` (bytes of another file).');
    }
    if (hasContent) {
        if (target.kind === 'binary') {
            throw new Error(`The payload #${target.index} is binary (${target.mime}); use source_file or base64 to replace it, not text.`);
        }
        bytes = Buffer.from(content, 'utf8');
    } else if (hasBase64) {
        const cleaned = String(base64).replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(cleaned)) throw new Error('The `base64` argument is not valid base64.');
        const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized.length % 4 ? normalized + '='.repeat(4 - (normalized.length % 4)) : normalized;
        bytes = Buffer.from(padded, 'base64');
    } else {
        bytes = Buffer.from(sourceBytes);
    }
    if (bytes.length > maxBytes) throw new Error(`The new payload is bigger than the limit (${maxBytes} bytes).`);
    const alphabet = target.urlSafe ? 'base64url' : 'base64';
    let encoded = bytes.toString(alphabet);
    if (!target.padded) encoded = encoded.replace(/=+$/, '');
    const wantedMime = String(newMime ?? '').trim();
    const mimeOut = wantedMime || target.mime;
    let replacement;
    let from;
    let to;
    const changesMime = Boolean(wantedMime) && wantedMime.toLowerCase() !== String(target.mime).toLowerCase();
    if (target.source === 'data-url' && changesMime) {
        replacement = `data:${wantedMime}${target.params || ''};base64,${encoded}`;
        from = target.prefixStart;
        to = target.payloadEnd;
    } else {
        replacement = encoded;
        from = target.payloadStart;
        to = target.payloadEnd;
    }
    const next = `${text.slice(0, from)}${replacement}${text.slice(to)}`;
    return {
        text: next,
        payload: target,
        mime: mimeOut,
        size: bytes.length,
        oldSize: target.bytes.length,
    };
}
