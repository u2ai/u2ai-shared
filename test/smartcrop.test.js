/**
 * @file test/smartcrop.test.js
 * @module test/smartcrop
 * @purpose Tests of the smartcrop geometry: a focus box and a crop box round their start edges
 *          down and their sizes and end edges up.
 * @depends node:test, node:assert, utils/smartcrop
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSmartcropFocus, smartCropBox } from '../src/utils/smartcrop.js';

const frame = (width = 100, height = 60) => ({
    width,
    height,
    data: Buffer.alloc(width * height * 4, 255),
});

test('a fractional focus box rounds x/y down and width/height up', () => {
    const box = parseSmartcropFocus({ x: 10.7, y: 5.2, width: 20.1, height: 30.9 }, frame());
    assert.deepEqual(box, { x: 10, y: 5, width: 21, height: 31 });
    assert.deepEqual(parseSmartcropFocus('10.7,5.2', frame()), { x: 10, y: 5, width: 1, height: 1 });
    assert.deepEqual(parseSmartcropFocus({ x: 90.8, y: 50.2, width: 20.4, height: 15.5 }, frame()),
        { x: 90, y: 50, width: 10, height: 10 });
});

test('the best crop box has whole start edges and outward sizes', () => {
    const box = smartCropBox(frame(101, 61), { aspect: 1.7 });
    assert.ok(Number.isInteger(box.x) && Number.isInteger(box.y));
    assert.ok(Number.isInteger(box.width) && Number.isInteger(box.height));
    assert.ok(box.width >= 1 && box.height >= 1);
    assert.ok(box.x >= 0 && box.y >= 0);
    assert.ok(box.x + box.width <= 101 && box.y + box.height <= 61);
});
