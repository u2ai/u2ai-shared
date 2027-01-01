/**
 * @file test/formats-bigint.test.js
 * @module test/formats-bigint
 * @purpose JSON with BigInt: the house keeps large integers as BigInt instead of losing
 *          them, and refuses the formats that cannot keep them.
 * @depends node:test, node:assert, formats/formats, formats/model-format
 * @ai.tags test, formats, json, bigint
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    parseData,
    encodeData,
    bestFormat,
    holdsBigInt,
    formatOf,
} from '../src/formats/formats.js';
import { encodeForModel, parseFromModel, formatHint } from '../src/formats/model-format.js';
import { formatParse, formatEncode } from '../src/code/code-formats.js';

test('JSON keeps a big integer as BigInt', () => {
    const parsed = parseData('{"id":9007199254740993,"small":42}');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.format, 'json');
    assert.equal(typeof parsed.value.id, 'bigint');
    assert.equal(parsed.value.id, 9007199254740993n);
    assert.equal(parsed.value.small, 42);
    assert.equal(formatOf('{"id":9007199254740993}'), 'json');
});

test('JSON writes BigInt as a plain JSON integer and reads it back as BigInt', () => {
    const data = { id: 9007199254740993n, nested: { negative: -12345678901234567890n }, list: [1, 2, 3] };
    const encoded = encodeData(data, 'json');
    assert.equal(encoded.ok, true, encoded.error ?? '');
    assert.doesNotMatch(encoded.text, /\d+n\b/);
    const back = parseData(encoded.text);
    assert.equal(back.ok, true);
    assert.equal(back.format, 'json');
    assert.equal(back.value.id, data.id);
    assert.equal(back.value.nested.negative, data.nested.negative);
});

test('only JSON and JSOX keep BigInt; the other writers refuse it', () => {
    const data = { id: 9007199254740993n };
    assert.equal(holdsBigInt(data), true);
    assert.equal(holdsBigInt({ id: 42 }), false);
    for (const format of ['json5', 'json6', 'yaml', 'toon']) {
        const encoded = encodeData(data, format);
        assert.equal(encoded.ok, false, `the format ${format} must not silently lose BigInt`);
        assert.match(encoded.error, /BigInt/);
    }
    const jsox = encodeData(data, 'jsox');
    assert.equal(jsox.ok, true);
    assert.equal(parseData(jsox.text).value.id, data.id);
});

test('the model format chooses JSON with BigInt and round-trips the value', () => {
    const data = { id: 9007199254740993n, users: [{ name: 'Ada', count: 2 }] };
    const best = bestFormat(data);
    assert.equal(best.format, 'json');
    assert.match(best.reason, /BigInt/);
    const encoded = encodeForModel(data);
    assert.equal(encoded.format, 'json');
    const parsed = parseFromModel(encoded.text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.value.id, data.id);
    assert.match(formatHint('json'), /BigInt/);
});

test('the Code Mode formats library uses JSON with BigInt too', () => {
    const encoded = formatEncode({ id: 9007199254740993n }, 'json');
    assert.equal(encoded.error, null);
    const parsed = formatParse(encoded.text);
    assert.equal(parsed.error, null);
    assert.equal(parsed.format, 'json');
    assert.equal(parsed.value.id, 9007199254740993n);
});
