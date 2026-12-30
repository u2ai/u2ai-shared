/**
 * @file src/fs/archive.js
 * @module fs/archive
 * @purpose The compressed files of the project, unpacked in memory and packed back.
 *
 *   A project often keeps a generated artifact packed — `index.html.gz`, `app.js.br`,
 *   `data.bz2`, a one-file `.zip`, a compressed SVG (`icon.svgz`). The model reads text,
 *   not a wall of binary, so the house opens the container, gives the inner text, and
 *   packs the changed text back into the same format.
 *
 *   The formats:
 *
 *   | Формат | Чтение | Запись |
 *   |---|---|---|
 *   | gzip (`.gz`, `.svgz`) | `node:zlib` | `node:zlib` |
 *   | brotli (`.br`) | `node:zlib` | `node:zlib` |
 *   | bzip2 (`.bz`, `.bz2`) | собственный декодер | программа `bzip2` |
 *   | zip (`.zip`) | собственный читатель (store/deflate) | собственный писатель |
 *
 *   The zip reader keeps the other entries of an archive: a change of one file inside a
 *   zip rewrites only that entry and copies the rest as they were.
 *
 * @depends node:zlib, node:child_process, node:path
 * @usedBy tools/filesystem, tools/archive
 * @exports ARCHIVE_FORMATS, archiveFormatOf, isArchiveName, innerNameOf, listArchive,
 *          readArchive, writeArchive, bzip2Decompress, bzip2Compress, readZipEntries,
 *          writeZipEntries, isTextArchive
 * @ai.tags filesystem, archive, compression
 * @ai.hint io
 */

import {
    gunzipSync,
    gzipSync,
    brotliDecompressSync,
    brotliCompressSync,
    inflateRawSync,
    deflateRawSync,
    crc32,
    constants as zlibConstants,
} from 'node:zlib';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

/** The largest inner text the archive tools unpack by default. */
export const ARCHIVE_MAX_BYTES = 16 * 1024 * 1024;

/** The formats the house understands. */
export const ARCHIVE_FORMATS = Object.freeze(['gzip', 'brotli', 'bzip2', 'zip']);

const EXTENSIONS = Object.freeze([
    { suffix: '.tar.gz', format: 'gzip' },
    { suffix: '.tgz', format: 'gzip' },
    { suffix: '.gzip', format: 'gzip' },
    { suffix: '.svgz', format: 'gzip', inner: '.svg' },
    { suffix: '.gz', format: 'gzip' },
    { suffix: '.br', format: 'brotli' },
    { suffix: '.brotli', format: 'brotli' },
    { suffix: '.bz2', format: 'bzip2' },
    { suffix: '.bz', format: 'bzip2' },
    { suffix: '.bzip2', format: 'bzip2' },
    { suffix: '.zip', format: 'zip' },
]);

/**
 * The format of a compressed file, by its first bytes and then by its name.
 *
 * The bytes decide: a `.gz` that is really a zip (a misnamed file) is read as a zip.
 * Brotli has no magic number, so its name is the only sign.
 * @param {string} name
 * @param {Uint8Array|Buffer|null} [bytes]
 * @returns {'gzip'|'brotli'|'bzip2'|'zip'|null}
 * @exports
 * @ai.hint pure
 */
export function archiveFormatOf(name, bytes = null) {
    if (bytes && bytes.length >= 4) {
        const b = bytes;
        if (b[0] === 0x1f && b[1] === 0x8b) return 'gzip';
        if (b[0] === 0x42 && b[1] === 0x5a && b[2] === 0x68 && b[3] >= 0x31 && b[3] <= 0x39) return 'bzip2';
        if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07)) return 'zip';
    }
    const lower = String(name ?? '').toLowerCase();
    for (const item of EXTENSIONS) {
        if (lower.endsWith(item.suffix)) return item.format;
    }
    return null;
}

/**
 * Whether the name looks like a compressed file.
 * @param {string} name
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isArchiveName(name) {
    return archiveFormatOf(name, null) !== null;
}

/**
 * The name of the inner file of a single-stream archive: `index.html.gz` → `index.html`,
 * `icon.svgz` → `icon.svg`.
 * @param {string} name
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function innerNameOf(name) {
    const base = path.basename(String(name ?? ''));
    const lower = base.toLowerCase();
    for (const item of EXTENSIONS) {
        if (!lower.endsWith(item.suffix)) continue;
        const stem = base.slice(0, base.length - item.suffix.length);
        if (item.inner) return `${stem || 'content'}${item.inner}`;
        return stem || base;
    }
    return base;
}

/**
 * Whether the format is a single stream (one inner file) rather than a zip.
 * @param {string} format
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function isTextArchive(format) {
    return format === 'gzip' || format === 'brotli' || format === 'bzip2';
}

// ---------------------------------------------------------------------------
// bzip2: the decoder is here; compression uses the program of the machine
// ---------------------------------------------------------------------------

/**
 * A reader of the bit stream of bzip2 (most significant bit first).
 * @param {Uint8Array|Buffer} bytes
 * @returns {{ bit: () => number, bits: (n: number) => number, align: () => void, offset: () => number }}
 * @ai.hint pure
 */
function bitReader(bytes) {
    let byte = 0;
    let bit = 0;
    const total = bytes.length;
    const readBit = () => {
        if (byte >= total) throw new Error('The bzip2 stream is cut.');
        const value = (bytes[byte] >> (7 - bit)) & 1;
        bit += 1;
        if (bit === 8) { bit = 0; byte += 1; }
        return value;
    };
    const readBits = (n) => {
        let value = 0;
        for (let i = 0; i < n; i += 1) value = value * 2 + readBit();
        return value;
    };
    return {
        bit: readBit,
        bits: readBits,
        align: () => { if (bit) { bit = 0; byte += 1; } },
        offset: () => byte,
    };
}

/**
 * Build the canonical Huffman decoder of one table of bzip2.
 * @param {number[]} lengths
 * @returns {{ count: number[], firstCode: number[], firstIndex: number[], symbols: number[] }}
 * @ai.hint pure
 */
function huffmanTable(lengths) {
    const count = new Array(21).fill(0);
    for (const length of lengths) {
        if (length < 1 || length > 20) throw new Error('The bzip2 table has a wrong code length.');
        count[length] += 1;
    }
    const firstCode = new Array(21).fill(0);
    const firstIndex = new Array(21).fill(0);
    let code = 0;
    let index = 0;
    for (let length = 1; length <= 20; length += 1) {
        code = (code + count[length - 1]) * 2;
        firstCode[length] = code;
        firstIndex[length] = index;
        index += count[length];
    }
    const symbols = [];
    for (let length = 1; length <= 20; length += 1) {
        for (let symbol = 0; symbol < lengths.length; symbol += 1) {
            if (lengths[symbol] === length) symbols.push(symbol);
        }
    }
    return { count, firstCode, firstIndex, symbols };
}

/**
 * Decode one bzip2 stream into bytes.
 *
 * The decoder follows the format: the bit stream of blocks, each with its Huffman tables,
 * the MTF/RLE2 stream, the inverse BWT and the inverse RLE1.
 * @param {Uint8Array|Buffer} input
 * @param {{ maxBytes?: number }} [options]
 * @returns {Buffer}
 * @exports
 * @ai.hint pure
 */
export function bzip2Decompress(input, { maxBytes = ARCHIVE_MAX_BYTES } = {}) {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
    if (bytes.length < 4 || bytes[0] !== 0x42 || bytes[1] !== 0x5a || bytes[2] !== 0x68) {
        throw new Error('This is not a bzip2 stream.');
    }
    const level = bytes[3] - 0x30;
    if (level < 1 || level > 9) throw new Error('The bzip2 level is wrong.');
    const reader = bitReader(bytes.subarray(4));
    const chunks = [];
    let total = 0;
    const BLOCK_MAGIC = 0x314159265359;
    const EOS_MAGIC = 0x177245385090;
    for (;;) {
        const magic = reader.bits(24) * 0x1000000 + reader.bits(24);
        if (magic === EOS_MAGIC) {
            reader.bits(32);
            break;
        }
        if (magic !== BLOCK_MAGIC) throw new Error('The bzip2 block magic is wrong.');
        reader.bits(32); // block CRC
        const randomized = reader.bit();
        if (randomized) throw new Error('A randomized bzip2 block is not supported.');
        const origPtr = reader.bits(24);
        const inUse16 = reader.bits(16);
        const symbols = [];
        for (let i = 0; i < 16; i += 1) {
            if (!((inUse16 >> (15 - i)) & 1)) continue;
            const inUse = reader.bits(16);
            for (let j = 0; j < 16; j += 1) {
                if ((inUse >> (15 - j)) & 1) symbols.push(i * 16 + j);
            }
        }
        const nInUse = symbols.length;
        if (!nInUse) throw new Error('The bzip2 block has no symbols.');
        const alphaSize = nInUse + 2;
        const nGroups = reader.bits(3);
        if (nGroups < 2 || nGroups > 6) throw new Error('The bzip2 group count is wrong.');
        const nSelectors = reader.bits(15);
        if (nSelectors < 1) throw new Error('The bzip2 selector count is wrong.');
        const selectorMtf = Array.from({ length: nGroups }, (_, index) => index);
        const selectors = [];
        for (let i = 0; i < nSelectors; i += 1) {
            let j = 0;
            while (reader.bit()) {
                j += 1;
                if (j >= nGroups) throw new Error('The bzip2 selector is wrong.');
            }
            const value = selectorMtf[j];
            selectorMtf.splice(j, 1);
            selectorMtf.unshift(value);
            selectors.push(value);
        }
        const lengths = Array.from({ length: nGroups }, () => new Array(alphaSize).fill(0));
        for (let group = 0; group < nGroups; group += 1) {
            let current = reader.bits(5);
            for (let symbol = 0; symbol < alphaSize; symbol += 1) {
                while (reader.bit()) {
                    if (reader.bit()) current -= 1;
                    else current += 1;
                    if (current < 1 || current > 20) throw new Error('The bzip2 code length is wrong.');
                }
                lengths[group][symbol] = current;
            }
        }
        const tables = lengths.map(huffmanTable);
        let selectorIndex = 0;
        let groupLeft = 0;
        let table = tables[selectors[0]];
        const nextSymbol = () => {
            if (groupLeft === 0) {
                table = tables[selectors[Math.min(selectorIndex, selectors.length - 1)]];
                selectorIndex += 1;
                groupLeft = 50;
            }
            groupLeft -= 1;
            let code = 0;
            for (let length = 1; length <= 20; length += 1) {
                code = code * 2 + reader.bit();
                const count = table.count[length];
                if (count && code >= table.firstCode[length] && code < table.firstCode[length] + count) {
                    return table.symbols[table.firstIndex[length] + (code - table.firstCode[length])];
                }
            }
            throw new Error('The bzip2 Huffman code is wrong.');
        };
        const EOB = nInUse + 1;
        const mtf = [...symbols];
        const decoded = [];
        let es = -1;
        let weight = 1;
        const flushZeroRun = () => {
            if (es < 0) return;
            const run = es + 1;
            if (decoded.length + run > level * 100000 * 2) throw new Error('The bzip2 block is too big.');
            const symbol = mtf[0];
            for (let i = 0; i < run; i += 1) decoded.push(symbol);
            es = -1;
            weight = 1;
        };
        for (;;) {
            const symbol = nextSymbol();
            if (symbol === EOB) break;
            if (symbol === 0 || symbol === 1) {
                es += symbol === 0 ? weight : 2 * weight;
                weight *= 2;
                continue;
            }
            flushZeroRun();
            const index = symbol - 1;
            if (index < 1 || index >= mtf.length) throw new Error('The bzip2 MTF index is wrong.');
            const value = mtf.splice(index, 1)[0];
            mtf.unshift(value);
            decoded.push(value);
        }
        flushZeroRun();
        if (!decoded.length) continue;
        if (origPtr >= decoded.length) throw new Error('The bzip2 origin pointer is wrong.');
        // Inverse BWT.
        const n = decoded.length;
        const counts = new Uint32Array(256);
        for (let i = 0; i < n; i += 1) counts[decoded[i]] += 1;
        const positions = new Uint32Array(256);
        let sum = 0;
        for (let i = 0; i < 256; i += 1) {
            positions[i] = sum;
            sum += counts[i];
        }
        const transform = new Uint32Array(n);
        for (let i = 0; i < n; i += 1) transform[positions[decoded[i]]++] = i;
        const bwt = Buffer.alloc(n);
        let pointer = origPtr;
        for (let i = 0; i < n; i += 1) {
            pointer = transform[pointer];
            bwt[i] = decoded[pointer];
        }
        // Inverse RLE1: four equal bytes and a count byte.
        const out = [];
        for (let i = 0; i < bwt.length; i += 1) {
            const value = bwt[i];
            let run = 1;
            while (i + 1 < bwt.length && bwt[i + 1] === value && run < 4) {
                run += 1;
                i += 1;
            }
            if (run === 4) {
                i += 1;
                if (i >= bwt.length) throw new Error('The bzip2 RLE stream is cut.');
                const extra = bwt[i];
                for (let k = 0; k < 4 + extra; k += 1) out.push(value);
            } else {
                for (let k = 0; k < run; k += 1) out.push(value);
            }
        }
        total += out.length;
        if (total > maxBytes) throw new Error(`The unpacked file is bigger than the limit (${maxBytes} bytes).`);
        chunks.push(Buffer.from(out));
    }
    return Buffer.concat(chunks, total);
}

/**
 * Compress bytes into bzip2 with the program of the machine.
 *
 * Node.js has no bzip2 in `node:zlib`; the format is rare enough that the system program
 * is the tool for the write side. The read side is pure JavaScript and always works.
 * @param {Uint8Array|Buffer} input
 * @returns {Buffer}
 * @exports
 * @ai.hint io
 */
export function bzip2Compress(input) {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
    const result = spawnSync('bzip2', ['-c'], {
        input: bytes,
        maxBuffer: Math.max(64 * 1024 * 1024, bytes.length * 4 + 1024 * 1024),
        windowsHide: true,
    });
    if (result.error) {
        if (result.error.code === 'ENOENT') {
            throw new Error('Writing a .bz/.bz2 file needs the `bzip2` program on the PATH; Node.js has no bzip2 in node:zlib.');
        }
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(`bzip2 exited with code ${result.status}: ${String(result.stderr ?? '').trim()}`);
    }
    return result.stdout;
}

// ---------------------------------------------------------------------------
// zip: a small reader and writer for the single-disk archives
// ---------------------------------------------------------------------------

/**
 * Parse the central directory of a zip archive.
 * @param {Uint8Array|Buffer} input
 * @returns {{ entries: object[], comment: Buffer }}
 * @ai.hint pure
 */
function parseZip(input) {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
    if (bytes.length < 22) throw new Error('The zip archive is too short.');
    let eocd = -1;
    const start = Math.max(0, bytes.length - 22 - 0xffff);
    for (let offset = bytes.length - 22; offset >= start; offset -= 1) {
        if (bytes.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
    }
    if (eocd < 0) throw new Error('The end of the zip central directory is not found.');
    const disk = bytes.readUInt16LE(eocd + 4);
    const cdDisk = bytes.readUInt16LE(eocd + 6);
    const diskEntries = bytes.readUInt16LE(eocd + 8);
    const totalEntries = bytes.readUInt16LE(eocd + 10);
    const cdSize = bytes.readUInt32LE(eocd + 12);
    const cdOffset = bytes.readUInt32LE(eocd + 16);
    const commentLength = bytes.readUInt16LE(eocd + 20);
    if (disk !== 0 || cdDisk !== 0) throw new Error('A multi-disk zip archive is not supported.');
    if (diskEntries === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        throw new Error('A zip64 archive is not supported.');
    }
    if (cdOffset + cdSize > bytes.length) throw new Error('The zip central directory is cut.');
    const entries = [];
    let cursor = cdOffset;
    for (let index = 0; index < totalEntries; index += 1) {
        if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50) {
            throw new Error('The zip central directory is broken.');
        }
        const flags = bytes.readUInt16LE(cursor + 8);
        const method = bytes.readUInt16LE(cursor + 10);
        const time = bytes.readUInt16LE(cursor + 12);
        const date = bytes.readUInt16LE(cursor + 14);
        const crc = bytes.readUInt32LE(cursor + 16);
        const compressedSize = bytes.readUInt32LE(cursor + 20);
        const size = bytes.readUInt32LE(cursor + 24);
        const nameLength = bytes.readUInt16LE(cursor + 28);
        const extraLength = bytes.readUInt16LE(cursor + 30);
        const commentLength = bytes.readUInt16LE(cursor + 32);
        const localOffset = bytes.readUInt32LE(cursor + 42);
        if (cursor + 46 + nameLength + extraLength + commentLength > bytes.length) {
            throw new Error('The zip central directory entry is cut.');
        }
        const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
        const name = nameBytes.toString('utf8');
        entries.push({
            name,
            flags,
            method,
            time,
            date,
            crc,
            compressedSize,
            size,
            localOffset,
            directory: name.endsWith('/'),
        });
        cursor += 46 + nameLength + extraLength + commentLength;
    }
    return { entries, comment: bytes.subarray(eocd + 22, eocd + 22 + commentLength) };
}

/**
 * Read the bytes of one entry of a zip archive.
 * @param {Uint8Array|Buffer} input
 * @param {object} entry
 * @param {{ maxBytes?: number }} [options]
 * @returns {Buffer}
 * @ai.hint pure
 */
function readZipEntry(input, entry, { maxBytes = ARCHIVE_MAX_BYTES } = {}) {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
    if (entry.directory) return Buffer.alloc(0);
    const offset = entry.localOffset;
    if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== 0x04034b50) {
        throw new Error(`The local header of the zip entry ${entry.name} is broken.`);
    }
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLength + extraLength;
    const end = start + entry.compressedSize;
    if (end > bytes.length) throw new Error(`The data of the zip entry ${entry.name} is cut.`);
    const compressed = bytes.subarray(start, end);
    if (entry.method === 0) {
        if (compressed.length > maxBytes) throw new Error(`The entry ${entry.name} is bigger than the limit.`);
        return Buffer.from(compressed);
    }
    if (entry.method === 8) {
        try {
            return inflateRawSync(compressed, { maxOutputLength: maxBytes });
        } catch (error) {
            throw new Error(`The zip entry ${entry.name} cannot be unpacked: ${error?.message ?? error}`);
        }
    }
    throw new Error(`The zip entry ${entry.name} uses a compression method ${entry.method} that is not supported.`);
}

/**
 * List the entries of a zip archive.
 * @param {Uint8Array|Buffer} input
 * @returns {Array<{ name: string, size: number, compressedSize: number, directory: boolean, method: number }>}
 * @exports
 * @ai.hint pure
 */
export function readZipEntries(input) {
    const { entries } = parseZip(input);
    return entries.map((entry) => ({
        name: entry.name,
        size: entry.size,
        compressedSize: entry.compressedSize,
        directory: entry.directory,
        method: entry.method,
    }));
}

/**
 * The DOS time and date of now.
 * @returns {{ time: number, date: number }}
 * @ai.hint pure
 */
function dosNow() {
    const now = new Date();
    const year = Math.max(1980, now.getFullYear());
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
    const date = ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    return { time, date };
}

/**
 * Build a zip archive from entries.
 *
 * Every file is stored with deflate (method 8) or stored (method 0) when that is smaller;
 * the names are UTF-8. Directories keep their trailing slash.
 * @param {Array<{ name: string, data?: Uint8Array|Buffer, directory?: boolean, method?: number,
 *                 time?: number, date?: number }>} list
 * @returns {Buffer}
 * @exports
 * @ai.hint pure
 */
export function writeZipEntries(list = []) {
    const entries = Array.isArray(list) ? list : [];
    if (entries.length > 0xffff) throw new Error('A zip archive of more than 65535 entries is not supported.');
    const parts = [];
    const central = [];
    let offset = 0;
    const now = dosNow();
    for (const entry of entries) {
        const name = String(entry?.name ?? '').replace(/\\/g, '/');
        if (!name) throw new Error('A zip entry needs a name.');
        const directory = entry.directory === true || name.endsWith('/');
        const nameBytes = Buffer.from(name, 'utf8');
        const data = directory ? Buffer.alloc(0) : Buffer.from(entry.data ?? []);
        if (data.length > 0xfffffffe || nameBytes.length > 0xffff) throw new Error(`The zip entry ${name} is too big.`);
        const checksum = crc32(data) >>> 0;
        let method = 0;
        let payload = data;
        if (!directory && data.length) {
            const deflated = deflateRawSync(data);
            if (deflated.length < data.length) {
                method = 8;
                payload = deflated;
            }
        }
        const time = Number.isInteger(entry.time) ? entry.time : now.time;
        const date = Number.isInteger(entry.date) ? entry.date : now.date;
        const flags = /[^\x00-\x7f]/.test(name) ? 0x0800 : 0;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(checksum, 14);
        local.writeUInt32LE(payload.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        local.writeUInt16LE(0, 28);
        parts.push(local, nameBytes, payload);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(flags, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt16LE(time, 12);
        cd.writeUInt16LE(date, 14);
        cd.writeUInt32LE(checksum, 16);
        cd.writeUInt32LE(payload.length, 20);
        cd.writeUInt32LE(data.length, 24);
        cd.writeUInt16LE(nameBytes.length, 28);
        cd.writeUInt16LE(0, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt16LE(0, 34);
        cd.writeUInt16LE(0, 36);
        cd.writeUInt32LE(0, 38);
        cd.writeUInt32LE(offset, 42);
        central.push(cd, nameBytes);
        offset += 30 + nameBytes.length + payload.length;
    }
    const centralSize = central.reduce((sum, item) => sum + item.length, 0);
    if (centralSize > 0xfffffffe || offset > 0xfffffffe) throw new Error('The zip archive is too big.');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...parts, ...central, eocd]);
}

// ---------------------------------------------------------------------------
// The unified door of the archives
// ---------------------------------------------------------------------------

/**
 * The single-stream formats: unpack and pack.
 * @param {Buffer} bytes
 * @param {string} format
 * @param {{ maxBytes?: number }} options
 * @returns {Buffer}
 * @ai.hint pure
 */
function decompressStream(bytes, format, { maxBytes = ARCHIVE_MAX_BYTES } = {}) {
    try {
        if (format === 'gzip') return gunzipSync(bytes, { maxOutputLength: maxBytes });
        if (format === 'brotli') return brotliDecompressSync(bytes, { maxOutputLength: maxBytes });
        if (format === 'bzip2') return bzip2Decompress(bytes, { maxBytes });
    } catch (error) {
        if (String(error?.message ?? '').includes('limit')) throw error;
        throw new Error(`The ${format} stream cannot be unpacked: ${error?.message ?? error}`);
    }
    throw new Error(`The format ${format} is not a single stream.`);
}

/**
 * Pack one buffer into a single-stream format.
 * @param {Buffer} bytes
 * @param {string} format
 * @returns {Buffer}
 * @ai.hint pure
 */
function compressStream(bytes, format) {
    if (format === 'gzip') return gzipSync(bytes);
    if (format === 'brotli') {
        return brotliCompressSync(bytes, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
        });
    }
    if (format === 'bzip2') return bzip2Compress(bytes);
    throw new Error(`The format ${format} is not a single stream.`);
}

/**
 * The list of the entries of an archive: one inner file for a stream, every entry for a zip.
 * @param {Uint8Array|Buffer} input
 * @param {{ name?: string }} [options]
 * @returns {{ format: string, entries: Array<{ name: string, size: number, compressedSize: number, directory: boolean }> }}
 * @exports
 * @ai.hint pure
 */
export function listArchive(input, { name = '' } = {}) {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
    const format = archiveFormatOf(name, bytes);
    if (!format) throw new Error(`The file ${name || 'the file'} is not a compressed file the house knows.`);
    if (format === 'zip') {
        return {
            format,
            entries: readZipEntries(bytes),
        };
    }
    // A stream has one inner file; the size is known only after unpacking, so the listing
    // unpacks it within the limit.
    const inner = decompressStream(bytes, format);
    return {
        format,
        entries: [{ name: innerNameOf(name) || 'content', size: inner.length, compressedSize: bytes.length, directory: false }],
    };
}

/**
 * Pick one entry of a zip archive by its name.
 * @param {object[]} entries
 * @param {string} name
 * @returns {object|null}
 * @ai.hint pure
 */
function pickZipEntry(entries, name) {
    const wanted = String(name ?? '').replace(/\\/g, '/').trim();
    if (!wanted) return null;
    const exact = entries.find((entry) => entry.name === wanted);
    if (exact) return exact;
    const lower = wanted.toLowerCase();
    const folded = entries.find((entry) => entry.name.toLowerCase() === lower);
    if (folded) return folded;
    const byBase = entries.filter((entry) => path.posix.basename(entry.name).toLowerCase() === lower || entry.name.toLowerCase() === `${lower}/`);
    if (byBase.length === 1) return byBase[0];
    return null;
}

/**
 * Unpack an archive in memory and give the bytes of one entry.
 *
 * A single-stream archive always has one inner file. A zip with one file entry is read
 * without naming it; a zip with several file entries needs `entry` — the error lists the
 * names so the model knows what to ask for.
 * @param {Uint8Array|Buffer} input
 * @param {{ name?: string, entry?: string|null, maxBytes?: number }} [options]
 * @returns {{ format: string, entry: string, innerName: string, bytes: Buffer,
 *             entries: Array<{ name: string, size: number, compressedSize: number, directory: boolean }> }}
 * @exports
 * @ai.hint pure
 */
export function readArchive(input, { name = '', entry = null, maxBytes = ARCHIVE_MAX_BYTES } = {}) {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
    const format = archiveFormatOf(name, bytes);
    if (!format) throw new Error(`The file ${name || 'the file'} is not a compressed file the house knows.`);
    if (format === 'zip') {
        const parsed = parseZip(bytes);
        const listed = parsed.entries.map((item) => ({
            name: item.name,
            size: item.size,
            compressedSize: item.compressedSize,
            directory: item.directory,
            method: item.method,
        }));
        const files = parsed.entries.filter((item) => !item.directory);
        const names = files.map((item) => item.name);
        let chosen = null;
        if (entry) {
            chosen = pickZipEntry(parsed.entries, entry);
            if (!chosen) {
                throw new Error(`The zip archive ${name} has no entry ${entry}. Its entries: ${names.join(', ') || '(empty)'}.`);
            }
            if (chosen.directory) throw new Error(`The zip entry ${chosen.name} is a directory, not a file.`);
        } else if (files.length === 1) {
            chosen = files[0];
        } else if (!files.length) {
            throw new Error(`The zip archive ${name} has no files (${listed.length} entries).`);
        } else {
            throw new Error(`The zip archive ${name} has ${files.length} files: ${names.slice(0, 20).join(', ')}${names.length > 20 ? '…' : ''}. Name the entry to read with \`entry\`.`);
        }
        return {
            format,
            entry: chosen.name,
            innerName: chosen.name,
            bytes: readZipEntry(bytes, chosen, { maxBytes }),
            entries: listed,
        };
    }
    const inner = decompressStream(bytes, format, { maxBytes });
    const innerName = innerNameOf(name) || 'content';
    if (entry && entry !== innerName && entry !== path.posix.basename(entry)) {
        throw new Error(`The ${format} archive ${name} has one stream; its inner name is ${innerName}, not ${entry}.`);
    }
    return {
        format,
        entry: innerName,
        innerName,
        bytes: inner,
        entries: [{ name: innerName, size: inner.length, compressedSize: bytes.length, directory: false }],
    };
}

/**
 * Pack the content into an archive, keeping the format and the other entries of a zip.
 *
 * @param {Uint8Array|Buffer} content the new inner bytes
 * @param {{ name?: string, format?: string|null, entry?: string|null, original?: Uint8Array|Buffer|null,
 *           maxBytes?: number }} [options]
 *   `original` is the current compressed file: its format wins, and for a zip its other
 *   entries are kept as they are.
 * @returns {{ format: string, entry: string, innerName: string, bytes: Buffer,
 *             entries: Array<{ name: string, size: number, compressedSize: number, directory: boolean }> }}
 * @exports
 * @ai.hint pure
 */
export function writeArchive(content, {
    name = '',
    format = null,
    entry = null,
    original = null,
    maxBytes = ARCHIVE_MAX_BYTES,
} = {}) {
    const inner = Buffer.isBuffer(content) ? content : Buffer.from(content ?? []);
    if (inner.length > maxBytes) throw new Error(`The content is bigger than the limit (${maxBytes} bytes).`);
    const originalBytes = original ? (Buffer.isBuffer(original) ? original : Buffer.from(original)) : null;
    const kind = format || (originalBytes ? archiveFormatOf(name, originalBytes) : null) || archiveFormatOf(name, null);
    if (!kind) throw new Error(`The file ${name || 'the file'} has no compressed format the house knows.`);
    if (kind !== 'zip') {
        const innerName = innerNameOf(name) || 'content';
        if (entry && entry !== innerName && entry !== path.posix.basename(entry)) {
            throw new Error(`The ${kind} archive ${name} has one stream; its inner name is ${innerName}, not ${entry}.`);
        }
        return {
            format: kind,
            entry: innerName,
            innerName,
            bytes: compressStream(inner, kind),
            entries: [{ name: innerName, size: inner.length, compressedSize: 0, directory: false }],
        };
    }
    const previous = originalBytes ? parseZip(originalBytes) : { entries: [] };
    const files = previous.entries.filter((item) => !item.directory);
    let targetName = String(entry ?? '').trim();
    if (!targetName) {
        if (files.length === 1) targetName = files[0].name;
        else if (!files.length) targetName = innerNameOf(name) || 'content';
        else {
            const names = files.map((item) => item.name);
            throw new Error(`The zip archive ${name} has ${files.length} files: ${names.slice(0, 20).join(', ')}${names.length > 20 ? '…' : ''}. Name the entry to write with \`entry\`.`);
        }
    }
    const next = [];
    let found = false;
    for (const item of previous.entries) {
        if (!item.directory && (item.name === targetName || item.name.toLowerCase() === targetName.toLowerCase())) {
            found = true;
            next.push({
                name: item.name,
                data: inner,
                directory: false,
                method: item.method,
                time: item.time,
                date: item.date,
            });
            continue;
        }
        if (item.directory) {
            next.push({ name: item.name, directory: true, time: item.time, date: item.date });
            continue;
        }
        next.push({
            name: item.name,
            data: readZipEntry(originalBytes, item, { maxBytes }),
            directory: false,
            method: item.method,
            time: item.time,
            date: item.date,
        });
    }
    if (!found) {
        next.push({ name: targetName.replace(/\\/g, '/'), data: inner, directory: false });
    }
    const packed = writeZipEntries(next);
    return {
        format: 'zip',
        entry: targetName,
        innerName: targetName,
        bytes: packed,
        entries: readZipEntries(packed),
    };
}
