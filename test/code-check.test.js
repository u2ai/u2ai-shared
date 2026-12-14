/**
 * @file test/code-check.test.js
 * @module test/code-check
 * @purpose Tests of the check of a code file before it is written: the broken JSON, the
 *          brackets, the strings, the comments, the mistakes of Sass — and the code that is
 *          right and must not be reported.
 *
 *   The second half matters more than the first: a check that cries wolf on a right file
 *   stops the work of the agent.
 *
 * @depends node:test, node:assert, src/code/code-check
 * @ai.tags test, code, check, syntax
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCode, checkJson, scanBrackets, problemsText } from '../src/code/code-check.js';

const messages = (rel, text) => problemsText(checkCode(rel, text).problems);

test('a broken JSON is found with its line', () => {
    assert.deepEqual(checkJson('{"a": 1}'), []);
    const problems = checkJson('{\n  "a": 1,\n  "b": \n}');
    assert.equal(problems.length, 1);
    assert.match(problems[0].message, /JSON/);
    assert.ok(problems[0].line >= 2 && problems[0].line <= 4, `the line is ${problems[0].line}`);
});

test('a right JS file has no problems', () => {
    const code = [
        "import path from 'node:path';",
        '',
        'const re = /a\\/b["\']/g;',
        'const half = 10 / 2;',
        'const text = `a ${1 + 2} b ${ { x: 1 }.x } c`;',
        '/* a comment with ( and { */',
        '// a line comment with "',
        'export function f(a = { b: [1, 2] }) {',
        "    return a.b.map((x) => `${x}`).join('');",
        '}',
        '',
    ].join('\n');
    assert.deepEqual(scanBrackets(code, { regex: true }), []);
    assert.deepEqual(messages('a.js', code), '');
});

test('an unclosed bracket, a string and a comment are found with their lines', () => {
    assert.match(messages('a.js', 'function f() {\n  return 1;\n'), /строка 1: The \{ is not closed\./);
    assert.match(messages('a.js', "const a = 'text;\nconst b = 1;\n"), /строка 1: The string '…' is not closed\./);
    assert.match(messages('a.js', 'const a = 1; /* open\nconst b = 2;\n'), /строка 1: The comment \/\* is not closed\./);
    assert.match(messages('a.js', 'const a = 1;\n}\n'), /строка 2: The closing \} has nothing to close\./);
    assert.match(messages('a.js', 'const a = [1, 2);\n'), /The closing \) closes \[ of the line 1\./);
    assert.match(messages('a.js', 'const a = `text;\n'), /The template literal/);
});

test('a quote in the text of JSX is not a broken string', () => {
    const jsx = [
        'export function Card() {',
        '    return (',
        "        <p className='lead'>Don't worry</p>",
        '    );',
        '}',
    ].join('\n');
    assert.deepEqual(scanBrackets(jsx, { regex: true, jsx: true }), []);
    // The same text without the JSX mode is a broken string — and that is why the mode exists.
    assert.equal(scanBrackets(jsx, { regex: true }).length, 1);
});

test('the mistakes of Sass that cost a build are found', () => {
    assert.match(messages('a.scss', "@use '@fontsource/unbounded/700.css' as f;\n"), /cannot load the ordinary CSS file/);
    assert.match(messages('a.scss', "@forward 'theme.css';\n"), /cannot load the ordinary CSS file/);
    assert.match(messages('a.scss', '@mixin 2columns { color: red; }\n'), /may not begin with a digit: 2columns/);
    assert.match(messages('a.scss', '@keyframes 3d-spin { from { opacity: 0; } }\n'), /may not begin with a digit/);
    // A module of SCSS through @use is right.
    assert.deepEqual(messages('a.scss', "@use 'tokens';\n@use 'sass:map';\n.a { color: red; }\n"), '');
});

test('a right CSS file has no problems, and an unclosed block is found', () => {
    assert.deepEqual(messages('a.css', '.a { color: red; }\n@media (min-width: 10px) { .b { color: blue; } }\n'), '');
    assert.match(messages('a.css', '.a { color: red;\n'), /The \{ is not closed\./);
});

test('the blocks of a file of markup are checked with the lines of the file', () => {
    const svelte = [
        '<script>',
        '    let count = 0;',
        '    function inc() { count += 1; ',
        '</script>',
        '',
        '<style>',
        '    .a { color: red; }',
        '</style>',
        '',
        '<p>{count}</p>',
    ].join('\n');
    const problems = checkCode('A.svelte', svelte).problems;
    assert.equal(problems.length, 1);
    assert.equal(problems[0].line, 3, 'the line is the line of the file');
    assert.match(problems[0].message, /The \{ is not closed\./);
    const astro = [
        '---',
        "import Base from '../layouts/Base.astro';",
        '---',
        '<Base>',
        "  <p>Don't</p>",
        '</Base>',
    ].join('\n');
    assert.deepEqual(checkCode('index.astro', astro).problems, []);
});

test('a file of another kind is not checked', () => {
    assert.deepEqual(checkCode('notes.md', '# { unbalanced'), { checked: false, kind: null, problems: [] });
    assert.deepEqual(checkCode('a.txt', '{'), { checked: false, kind: null, problems: [] });
    assert.equal(checkCode('a.js', 'const a = 1;').checked, true);
});
