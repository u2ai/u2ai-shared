/**
 * @file src/memory/shared.js
 * @module memory/shared
 * @purpose Shared memory between the parent and the thread of a worker.
 *
 *   The instructions of a role are the biggest text of a hand-over: the brief of the
 *   architect, the packs of the skills, the contracts — tens of kilobytes that the parent
 *   built and the worker has to read. A structured clone copies them into the thread a
 *   second time. Shared memory does not: the parent writes the text into one buffer, the
 *   thread reads it from there, and there is exactly one copy in the memory.
 *
 *   The text travels as UTF-8: `TextEncoder` writes it into the buffer, `TextDecoder`
 *   reads it back. Strings never cross the border as strings.
 *
 *   The buffer also holds the flag of cancellation: the parent sets it with an atomic
 *   store, and the thread sees it without a message round trip — a worker that was
 *   stopped winds down and still reports what it did.
 *
 *   Shared memory crosses threads, not processes: the transport `process` carries the
 *   strings inside the spec, and this module is not used there.
 *
 * @depends none
 * @usedBy client/interface, server/interface
 * @exports SHARED_MAGIC, SHARED_VERSION, SHARED_REGIONS, FLAG_CANCEL, sharedAvailable,
 *          createSharedBlock, readSharedBlock
 * @ai.tags house, shared-memory, threads
 * @ai.hint io
 */

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/** The mark of a shared block of the worker. */
export const SHARED_MAGIC = 0x53484231; // 'SHB1'

/** The version of the layout of a shared block. */
export const SHARED_VERSION = 1;

/**
 * The named regions of a shared block, in the order they lie in it.
 *
 * `instructions` — the instructions of the role the worker inherits. `notes` — the
 * notes of the context the parent shares. Both are the big texts of a hand-over.
 *
 * These two are the base of the house, and they are always there. A block may carry
 * **more** regions than that: the spaces of the house bring their own texts, and the
 * names of the regions travel with the block — so a system that brings a third region
 * does not need a change in the code of the reader.
 */
export const SHARED_REGIONS = Object.freeze(['instructions', 'notes']);

/** The parent asks the worker to stop after the current turn. */
export const FLAG_CANCEL = 1;

/** The index of the flag word inside the header. */
const FLAG_WORD = 2;

/** The words of the header before the table of the regions. */
const HEADER_WORDS = 4;
const BYTES_PER_WORD = 4;

/**
 * Is shared memory available in this runtime?
 *
 * In Node with worker threads it always is; the check keeps the fallback honest for a
 * runtime where it is not.
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function sharedAvailable() {
    try {
        new SharedArrayBuffer(8);
        return true;
    } catch {
        return false;
    }
}

/**
 * Create a shared block out of the texts of a hand-over.
 *
 * Every named region holds the UTF-8 bytes of its text. An absent text is an empty
 * region: the layout does not change with what the parent wrote.
 *
 * The block may carry **more** regions than the base of the house: the names of the
 * regions travel with the block, and the reader reads them by their names. So a system of
 * the house that brings its own text does not need a change in the code of the reader —
 * it only names its region.
 *
 * The **order** of the regions is the order of the names: the base regions come first,
 * and the extra ones follow in the order they were named. The reader of the block does
 * not need to know the order — it reads the names out of the header.
 *
 * @param {object} [strings] the texts by region
 * @param {string[]} [regions] the names of the regions; the base ones come first
 * @returns {{ buffer: SharedArrayBuffer, regions: string[] }}
 * @exports
 * @ai.hint io
 */
export function createSharedBlock(strings = {}, regions = SHARED_REGIONS) {
    if (!sharedAvailable()) {
        throw new Error('SharedArrayBuffer is not available in this runtime.');
    }
    // The names of the regions: the base of the house first, then the extra ones, and
    // every name only once.
    const names = [];
    for (const name of [...SHARED_REGIONS, ...(Array.isArray(regions) ? regions : [])]) {
        const key = typeof name === 'string' ? name.trim() : '';
        if (!key || names.includes(key)) continue;
        names.push(key);
    }
    const texts = names.map((name) => (typeof strings?.[name] === 'string' ? strings[name] : ''));
    const encoded = texts.map((text) => (text ? ENCODER.encode(text) : null));

    const headerWords = HEADER_WORDS + names.length * 2;
    const headerBytes = headerWords * BYTES_PER_WORD;
    let cursor = headerBytes;
    const offsets = encoded.map((bytes) => {
        const offset = cursor;
        cursor += bytes ? bytes.length : 0;
        return offset;
    });

    // The words of the header are read as Int32: the buffer must be a multiple of 4 bytes.
    const total = Math.ceil(cursor / BYTES_PER_WORD) * BYTES_PER_WORD;
    const buffer = new SharedArrayBuffer(total);
    const words = new Int32Array(buffer);
    words[0] = SHARED_MAGIC;
    words[1] = SHARED_VERSION;
    words[FLAG_WORD] = 0;
    words[3] = names.length;
    names.forEach((name, index) => {
        words[HEADER_WORDS + index * 2] = offsets[index];
        words[HEADER_WORDS + index * 2 + 1] = encoded[index]?.length ?? 0;
    });
    encoded.forEach((bytes, index) => {
        if (!bytes?.length) return;
        new Uint8Array(buffer, offsets[index], bytes.length).set(bytes);
    });
    return { buffer, regions: names };
}

/**
 * Read a shared block that the parent wrote.
 *
 * The names of the regions travel with the **spec**, not with the buffer: the buffer is
 * the bytes, and the spec is the contract. So the reader is told the names in the order
 * they lie in the block, and it reads them by their names.
 *
 * The names of the base of the house are the default: a reader that names none reads the
 * two regions every block has carried so far.
 *
 * @param {SharedArrayBuffer} buffer the buffer the parent gave the thread
 * @param {string[]} [regions] the names of the regions, in the order they lie in the block
 * @returns {{ text: Function, cancelled: Function, cancel: Function, regions: string[] }}
 * @exports
 * @ai.hint pure
 */
export function readSharedBlock(buffer, regions = SHARED_REGIONS) {
    if (!(buffer instanceof SharedArrayBuffer)) {
        throw new Error('The shared block of a worker is not a SharedArrayBuffer.');
    }
    const words = new Int32Array(buffer);
    if (words[0] !== SHARED_MAGIC) throw new Error('The shared block of a worker has a wrong mark.');
    if (words[1] !== SHARED_VERSION) throw new Error('The shared block of a worker has a wrong version.');
    const count = words[3];
    if (!Number.isInteger(count) || count < 1) throw new Error('The shared block of a worker has a wrong layout.');

    // The names of the regions: the base of the house first, then the extra ones. The
    // order of the table is the order of the names — the reader does not need to know it.
    const names = [...SHARED_REGIONS];
    for (let index = SHARED_REGIONS.length; index < count; index += 1) {
        names.push(`region-${index}`);
    }
    const asked = Array.isArray(regions) && regions.length ? regions : names.slice(0, count);
    const table = asked.slice(0, count).map((name, index) => ({
        name,
        offset: words[HEADER_WORDS + index * 2],
        length: words[HEADER_WORDS + index * 2 + 1],
    }));

    return {
        regions: table.map((item) => item.name),
        /**
         * The text of one region.
         * @param {string} name the name of the region
         * @returns {string}
         */
        text(name) {
            const region = table.find((item) => item.name === String(name ?? '').trim());
            if (!region || !region.length) return '';
            return DECODER.decode(new Uint8Array(buffer, region.offset, region.length));
        },
        /**
         * Did the parent ask the worker to stop?
         * @returns {boolean}
         */
        cancelled() {
            return Atomics.load(words, FLAG_WORD) === FLAG_CANCEL;
        },
        /**
         * Ask the worker to stop after the current turn.
         * @returns {void}
         */
        cancel() {
            Atomics.store(words, FLAG_WORD, FLAG_CANCEL);
        },
    };
}
