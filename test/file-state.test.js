/**
 * @file test/file-state.test.js
 * @module test/file-state
 * @purpose The state of a file for the context of the model: the piece of the file that
 *          goes into the answer of a write, and the state of the file after it.
 *
 *          The write is the expensive part of the work, and the most annoying one: after
 *          it the model does **not know** what is in the file. The old answer was one
 *          line — «wrote X (N bytes)» — and the next patch began with a read the model
 *          had already paid for.
 *
 *          So the write carries the **place** of the file: the changed place after a
 *          patch, the head after a rewrite, and what is there after a failure.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fragmentOf, numberedLines, stateBlock, FRAGMENT_LIMIT } from '../src/fs/file-state.js';

const file = [
    'const a = 1;',
    'const b = 2;',
    'const c = 3;',
    'const d = 4;',
    'const e = 5;',
].join('\n');

test('the piece of a file without an anchor is its head', () => {
    const piece = fragmentOf(file);
    assert.equal(piece.total, 5);
    assert.equal(piece.from, 1);
    assert.ok(piece.lines.length <= 5);
    assert.equal(piece.lines[0], 'const a = 1;');
});

test('the piece of a file with an anchor is the place of it, with the lines around', () => {
    const piece = fragmentOf(file, { anchor: 'const c = 3;', around: 1 });
    assert.equal(piece.lines.includes('const c = 3;'), true);
    // The lines around: одна до и одна после.
    assert.equal(piece.lines.includes('const b = 2;'), true);
    assert.equal(piece.lines.includes('const d = 4;'), true);
    assert.equal(piece.lines.includes('const a = 1;'), false);
});

test('the piece of a file with a range is that range', () => {
    const piece = fragmentOf(file, { from: 2, to: 3 });
    assert.deepEqual(piece.lines, ['const b = 2;', 'const c = 3;']);
    assert.equal(piece.from, 2);
    assert.equal(piece.to, 3);
});

test('the piece never exceeds the budget, and the cut is said out loud', () => {
    const big = Array.from({ length: 4000 }, (_, index) => `the line ${index} of the file`).join('\n');
    const piece = fragmentOf(big, { budget: 1024 });
    assert.equal(piece.cut, true);
    assert.ok(Buffer.byteLength(piece.lines.join('\n'), 'utf8') <= 1024);
    assert.ok(piece.total > piece.lines.length);
});

test('the lines of a piece are numbered as the lines of the file', () => {
    assert.equal(numberedLines(['const b = 2;', 'const c = 3;'], 2), '2| const b = 2;\n3| const c = 3;');
});

test('the state of a file says where it is, how big it is and what is in the piece', () => {
    const block = stateBlock({ path: 'src/index.js', text: file, title: 'The file as it is now' });
    assert.match(block, /The file as it is now — src\/index\.js \(5 lines, \d+ bytes\)/);
    assert.match(block, /1\| const a = 1;/);
});

test('the state of a file that was cut says which lines are shown', () => {
    const big = Array.from({ length: 4000 }, (_, index) => `the line ${index} of the file`).join('\n');
    const block = stateBlock({ path: 'src/index.js', text: big, title: 'The file as it is' });
    assert.match(block, /only the lines \d+-\d+ of 4000 are shown/);
});

test('the default budget of a piece is the budget of the house', () => {
    assert.ok(FRAGMENT_LIMIT > 0);
    assert.ok(FRAGMENT_LIMIT <= 64 * 1024);
});
