/**
 * @file test/archive.test.js
 * @module test/archive
 * @purpose The compressed files, the text codec, the inline base64 assets and the
 *          sanitizing of a request the provider refused by its format.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    archiveFormatOf,
    innerNameOf,
    listArchive,
    readArchive,
    readZipEntries,
    writeArchive,
    bzip2Compress,
} from '../src/fs/archive.js';
import { decodeText, encodeText } from '../src/formats/text-codec.js';
import {
    findBase64Payloads,
    readBase64Payload,
    replaceBase64Payload,
} from '../src/media/inline-base64.js';
import { looksLikeFormatRefusal, sanitizeRequestInput } from '../src/media/data-urls.js';

// A bzip2 stream of the text "bzip2 inner text", made by the reference program.
const BZIP2_FIXTURE = 'QlpoOTFBWSZTWWvwfyMAAAGZgEAAEAASIVRQIAAxANNNBADTJAHdGKixWSvF3JFOFCQa/B/IwA==';

test('the format is read from the magic bytes and from the name', () => {
    assert.equal(archiveFormatOf('index.html.gz', null), 'gzip');
    assert.equal(archiveFormatOf('icon.svgz', null), 'gzip');
    assert.equal(innerNameOf('icon.svgz'), 'icon.svg');
    assert.equal(archiveFormatOf('app.js.br', null), 'brotli');
    assert.equal(archiveFormatOf('data.bz2', null), 'bzip2');
    assert.equal(archiveFormatOf('data.bz', null), 'bzip2');
    assert.equal(archiveFormatOf('bundle.zip', null), 'zip');
    assert.equal(archiveFormatOf('notes.md', null), null);
    assert.equal(archiveFormatOf('misnamed.gz', Buffer.from([0x50, 0x4b, 0x03, 0x04])), 'zip');
    assert.equal(innerNameOf('dir/index.html.gz'), 'index.html');
    assert.equal(innerNameOf('archive.zip'), 'archive');
});

test('gzip, brotli and zip stream round-trip and keep the changed text', () => {
    const original = Buffer.from('<h1>Hello мир</h1>\n');
    const changed = Buffer.from('<h1>Bye мир</h1>\n');
    for (const name of ['index.html.gz', 'icon.svgz', 'index.html.br', 'index.html.zip']) {
        const format = archiveFormatOf(name, null);
        const packed = writeArchive(original, { name, format });
        assert.equal(packed.format, format);
        const unpacked = readArchive(packed.bytes, { name });
        assert.equal(unpacked.bytes.toString('utf8'), original.toString('utf8'));
        assert.equal(listArchive(packed.bytes, { name }).entries.length, 1);
        const repacked = writeArchive(changed, { name, original: packed.bytes });
        assert.equal(readArchive(repacked.bytes, { name }).bytes.toString('utf8'), changed.toString('utf8'));
    }
});

test('a zip keeps its other entries and reads the named one', () => {
    const first = writeArchive(Buffer.from('one'), { name: 'a.zip', entry: 'a.txt' });
    const second = writeArchive(Buffer.from('two'), { name: 'a.zip', entry: 'b.txt', original: first.bytes });
    assert.deepEqual(readZipEntries(second.bytes).map((entry) => entry.name), ['a.txt', 'b.txt']);
    assert.equal(readArchive(second.bytes, { name: 'a.zip', entry: 'a.txt' }).bytes.toString('utf8'), 'one');
    assert.equal(readArchive(second.bytes, { name: 'a.zip', entry: 'b.txt' }).bytes.toString('utf8'), 'two');
    assert.throws(() => readArchive(second.bytes, { name: 'a.zip' }), /has 2 files/);
    const third = writeArchive(Buffer.from('ONE'), { name: 'a.zip', entry: 'a.txt', original: second.bytes });
    assert.equal(readArchive(third.bytes, { name: 'a.zip', entry: 'a.txt' }).bytes.toString('utf8'), 'ONE');
    assert.equal(readArchive(third.bytes, { name: 'a.zip', entry: 'b.txt' }).bytes.toString('utf8'), 'two');
});

test('bzip2 is decoded without external tools and compressed when the program is there', () => {
    const fixture = Buffer.from(BZIP2_FIXTURE, 'base64');
    assert.equal(archiveFormatOf('a.bz2', fixture), 'bzip2');
    const unpacked = readArchive(fixture, { name: 'a.bz2' });
    assert.equal(unpacked.bytes.toString('utf8'), 'bzip2 inner text');
    try {
        const packed = bzip2Compress(Buffer.from('bzip2 inner text'));
        assert.equal(readArchive(packed, { name: 'a.bz2' }).bytes.toString('utf8'), 'bzip2 inner text');
    } catch (error) {
        if (!/bzip2.*PATH/i.test(String(error?.message))) throw error;
    }
});

test('the text codec decodes and encodes URI, base64, hex and HTML entities', () => {
    assert.equal(decodeText('%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82').text, 'привет');
    assert.equal(decodeText('a%20b%2Fc').encoding, 'uri_component');
    assert.equal(decodeText('aGVsbG8=').text, 'hello');
    assert.equal(decodeText('aGVsbG8=', { encoding: 'base64' }).text, 'hello');
    assert.equal(decodeText('&#x41;&amp;&lt;').text, 'A&<');
    assert.equal(decodeText('68656c6c6f', { encoding: 'hex' }).text, 'hello');
    assert.equal(encodeText('привет', { encoding: 'uri_component' }).text, '%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82');
    assert.equal(encodeText('hello', { encoding: 'base64' }).text, 'aGVsbG8=');
    assert.equal(encodeText('<a>', { encoding: 'html' }).text, '&lt;a&gt;');
    const binary = decodeText(Buffer.from([0, 1, 2, 0xff]).toString('base64'), { encoding: 'base64' });
    assert.equal(binary.binary, true);
    assert.match(binary.hex, /^000102ff/);
});

test('inline base64 payloads are found, decoded and replaced in place', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>';
    const encoded = Buffer.from(svg).toString('base64');
    const file = `export const icon = 'data:image/svg+xml;base64,${encoded}';\nexport const other = 1;\n`;
    const payloads = findBase64Payloads(file);
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].source, 'data-url');
    assert.equal(payloads[0].kind, 'text');
    assert.equal(payloads[0].mime, 'image/svg+xml');
    assert.match(readBase64Payload(payloads[0], { detail: true }), /<svg/);
    const changed = replaceBase64Payload(file, { content: '<svg xmlns="http://www.w3.org/2000/svg"><circle/></svg>' });
    assert.match(changed.text, /export const other = 1/);
    const newPayload = findBase64Payloads(changed.text)[0];
    assert.match(newPayload.text, /<circle/);
    assert.equal(newPayload.mime, 'image/svg+xml');

    const literal = Buffer.from(svg).toString('base64');
    const quoted = `const svg = "${literal}";\n`;
    const found = findBase64Payloads(quoted);
    assert.equal(found.length, 1);
    assert.equal(found[0].source, 'literal');
    const replaced = replaceBase64Payload(quoted, { content: '<svg xmlns="http://www.w3.org/2000/svg"><path/></svg>' });
    assert.match(findBase64Payloads(replaced.text)[0].text, /<path/);
});

test('a request refused by its format is sanitized without the attachments', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]).toString('base64');
    const input = [
        {
            role: 'user',
            content: [
                { type: 'input_text', text: 'look' },
                { type: 'input_image', image_url: `data:image/png;base64,${png}` },
            ],
        },
        {
            type: 'function_call_output',
            call_id: 'c1',
            output: `the picture: data:image/png;base64,${png}`,
        },
    ];
    const cleaned = sanitizeRequestInput(input);
    assert.equal(JSON.stringify(cleaned).includes('input_image'), false);
    assert.equal(JSON.stringify(cleaned).includes('data:image/png'), false);
    assert.match(JSON.stringify(cleaned), /attachment omitted/);

    const refused = new Error('Invalid image: unsupported image format');
    refused.status = 400;
    assert.equal(looksLikeFormatRefusal(refused), true);
    const noMoney = new Error('Insufficient balance');
    noMoney.status = 402;
    assert.equal(looksLikeFormatRefusal(noMoney), false);
    const badModel = new Error('Invalid model');
    badModel.status = 400;
    assert.equal(looksLikeFormatRefusal(badModel), false);
});
