/**
 * @file test/formats-bigint.test.js
 * @module test/formats-bigint
 * @purpose Lossless JSON: the house keeps large integers as BigInt, numbers that no float
 *          can hold as LosslessNumber, and refuses the formats that cannot keep them.
 * @depends node:test, node:assert, lossless-json5, formats/formats, formats/model-format
 * @ai.tags test, formats, json, bigint, lossless
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { isLosslessNumber } from 'lossless-json5';

import {
    parseData,
    parseJson5,
    stringifyJson,
    encodeData,
    bestFormat,
    holdsBigInt,
    holdsLosslessNumber,
    formatOf,
} from '../src/formats/formats.js';
import { encodeForModel, parseFromModel, formatHint } from '../src/formats/model-format.js';
import { formatParse, formatEncode } from '../src/code/code-formats.js';
import { deepMerge, isRecord, cloneConfig } from '../src/config/merge.js';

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

test('JSON and JSON5 keep BigInt; the other writers refuse it', () => {
    const data = { id: 9007199254740993n };
    assert.equal(holdsBigInt(data), true);
    assert.equal(holdsBigInt({ id: 42 }), false);
    for (const format of ['json6', 'yaml', 'toon']) {
        const encoded = encodeData(data, format);
        assert.equal(encoded.ok, false, `the format ${format} must not silently lose BigInt`);
        assert.match(encoded.error, /BigInt/);
    }
    for (const format of ['json', 'json5', 'jsox']) {
        const encoded = encodeData(data, format);
        assert.equal(encoded.ok, true, encoded.error ?? '');
        assert.equal(parseData(encoded.text).value.id, data.id);
    }
});

test('JSON5 parses losslessly: comments, hex, loose numbers and big values', () => {
    const parsed = parseData(`{
        // a comment
        hex: 0xdecaf,
        leading: .5,
        trailing: 5.,
        positive: +1,
        big: 9123372036854000123,
        precise: 0.1234567890123456789,
        special: [Infinity, -Infinity, NaN],
        single: 'x',
        comma: [1, 2,],
    }`);
    assert.equal(parsed.ok, true, parsed.error ?? '');
    assert.equal(parsed.format, 'json5');
    assert.equal(parsed.value.hex, 0xdecaf);
    assert.equal(parsed.value.leading, 0.5);
    assert.equal(parsed.value.trailing, 5);
    assert.equal(parsed.value.positive, 1);
    assert.equal(parsed.value.big, 9123372036854000123n);
    assert.equal(isLosslessNumber(parsed.value.precise), true);
    assert.equal(parsed.value.precise.toString(), '0.1234567890123456789');
    assert.deepEqual(parsed.value.special, [Infinity, -Infinity, NaN]);
    assert.equal(parsed.value.single, 'x');
    assert.deepEqual(parsed.value.comma, [1, 2]);
    const encoded = encodeData(parsed.value, 'json5');
    assert.equal(encoded.ok, true, encoded.error ?? '');
    const back = parseData(encoded.text);
    assert.equal(back.ok, true, back.error ?? '');
    assert.equal(back.value.big, parsed.value.big);
    assert.equal(back.value.precise.toString(), parsed.value.precise.toString());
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

test('JSON keeps numbers that no float can hold as LosslessNumber', () => {
    const parsed = parseData('{"small":2.3,"precise":0.1234567890123456789,"huge":2.3e+500}');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.value.small, 2.3);
    assert.equal(isLosslessNumber(parsed.value.precise), true);
    assert.equal(parsed.value.precise.toString(), '0.1234567890123456789');
    assert.equal(isLosslessNumber(parsed.value.huge), true);
    assert.equal(holdsLosslessNumber(parsed.value), true);
    assert.equal(holdsBigInt(parsed.value), false);
    const encoded = encodeData(parsed.value, 'json');
    assert.equal(encoded.ok, true, encoded.error ?? '');
    assert.match(encoded.text, /0\.1234567890123456789/);
    assert.match(encoded.text, /2\.3e\+500/);
    const back = parseData(encoded.text);
    assert.equal(back.value.precise.toString(), '0.1234567890123456789');
    assert.equal(back.value.huge.toString(), '2.3e+500');
});

test('only JSON and JSON5 keep a LosslessNumber; the other writers refuse it', () => {
    const data = parseData('{"precise":0.1234567890123456789}').value;
    for (const format of ['json6', 'jsox', 'yaml', 'toon']) {
        const encoded = encodeData(data, format);
        assert.equal(encoded.ok, false, `the format ${format} must not silently lose a LosslessNumber`);
        assert.match(encoded.error, /lossless/i);
    }
    const json5 = encodeData(data, 'json5');
    assert.equal(json5.ok, true, json5.error ?? '');
    const back = parseData(json5.text);
    assert.equal(back.ok, true);
    assert.equal(back.value.precise.toString(), '0.1234567890123456789');
    const best = bestFormat(data);
    assert.equal(best.format, 'json');
    assert.match(best.reason, /lossless/i);
});

test('a lossless number survives the merge of config sources and config write', () => {
    const parsed = parseJson5(`{ limits: { big: 9007199254740993, precise: 0.1234567890123456789 } }`);
    assert.equal(isRecord(parsed.limits.precise), false);
    const merged = deepMerge({ limits: { small: 1 } }, parsed);
    assert.equal(merged.limits.small, 1);
    assert.equal(merged.limits.big, 9007199254740993n);
    assert.equal(isLosslessNumber(merged.limits.precise), true);
    assert.equal(merged.limits.precise.toString(), '0.1234567890123456789');
    const text = stringifyJson(merged, { space: 2 });
    assert.match(text, /9007199254740993/);
    assert.match(text, /0\.1234567890123456789/);
    const back = parseJson5(text);
    assert.equal(back.limits.big, 9007199254740993n);
    assert.equal(back.limits.precise.toString(), '0.1234567890123456789');
    const copy = cloneConfig(merged);
    assert.equal(isLosslessNumber(copy.limits.precise), true);
    assert.equal(copy.limits.precise.toString(), '0.1234567890123456789');
});
