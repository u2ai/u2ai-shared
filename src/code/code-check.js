/**
 * @file src/code/code-check.js
 * @module code/code-check
 * @purpose The check of a code file **before** it is written: the mistakes a compiler finds
 *          first — a broken JSON, an unclosed bracket, a string without an end, an `@use`
 *          of an ordinary CSS file.
 *
 *   The model writes files through tools, and a tool that writes anything is a tool that
 *   lets a broken file into the project: the mistake lives until the build, the build
 *   fails, and a turn is spent on it. This module is the check at the door: the same
 *   mistakes are found **before** the bytes are written, and the answer of the tool says
 *   where they are.
 *
 *   It is deliberately small and without dependencies. It is not a compiler and does not
 *   pretend to be one:
 *
 *   - **JSON** — `JSON.parse`, with the line of the mistake;
 *   - **JS / TS / MJS / CJS / JSX / TSX** — brackets, strings, template literals, comments
 *     and regular expressions are scanned, and what is not closed is named with its line;
 *   - **CSS / SCSS** — the same scan (without regular expressions), plus the mistakes of
 *     Sass that cost a build: `@use`/`@forward` of an ordinary `.css` file (a CSS file is
 *     not a module of Sass — it goes through the native CSS `@import`, in bypass of the
 *     compiler) and a name of a mixin, a function or a keyframe that begins with a digit;
 *   - **Svelte / Astro / Vue** — the blocks `<script>` and `<style>` are taken out and
 *     checked as JS and as CSS, with the lines of the file.
 *
 *   A file of another kind is not checked, and a check that found nothing says nothing.
 *
 * @depends none
 * @usedBy tools/filesystem, agent/code-check
 * @exports checkCode, checkJson, scanBrackets, problemsText
 * @ai.tags code, check, syntax, validation
 * @ai.hint pure
 */

/** The kinds of a file by its name. */
function kindOf(rel) {
    const name = String(rel ?? '').toLowerCase();
    if (name.endsWith('.json')) return 'json';
    if (/\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts)$/.test(name)) return 'js';
    if (name.endsWith('.scss') || name.endsWith('.sass')) return 'scss';
    if (name.endsWith('.css')) return 'css';
    if (name.endsWith('.svelte') || name.endsWith('.astro') || name.endsWith('.vue')) return 'markup';
    return null;
}

/** The word before a `/` that makes it a regular expression and not a division. */
const REGEX_KEYWORDS = new Set([
    'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case', 'do', 'else', 'yield', 'await', 'throw',
]);

/** The characters after which a `/` opens a regular expression. */
const REGEX_AFTER = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

/**
 * Scan the brackets, the strings and the comments of a text.
 *
 * @param {string} text
 * @param {{ regex?: boolean, lineOffset?: number }} [options] `regex` — the language has
 *   regular expressions (JS); `lineOffset` — the number of the first line in the file
 * @returns {{ line: number, message: string }[]} the problems, with the lines of the file
 * @exports
 * @ai.hint pure
 */
export function scanBrackets(text, { regex = false, jsx = false, lineOffset = 0 } = {}) {
    const source = String(text ?? '');
    const problems = [];
    const stack = [];
    let line = 1 + lineOffset;
    let last = '';
    let lastWord = '';
    let index = 0;

    /** The next character, or an empty string at the end. */
    const at = (position) => (position < source.length ? source[position] : '');

    while (index < source.length) {
        const char = source[index];
        const next = at(index + 1);

        // The comments.
        if (char === '/' && next === '/') {
            while (index < source.length && source[index] !== '\n') index += 1;
            continue;
        }
        if (char === '/' && next === '*') {
            const start = line;
            index += 2;
            let closed = false;
            while (index < source.length) {
                if (source[index] === '\n') line += 1;
                if (source[index] === '*' && at(index + 1) === '/') {
                    index += 2;
                    closed = true;
                    break;
                }
                index += 1;
            }
            if (!closed) problems.push({ line: start, message: 'The comment /* is not closed.' });
            continue;
        }

        // The strings.
        if (char === "'" || char === '"') {
            const start = line;
            index += 1;
            let closed = false;
            while (index < source.length) {
                const item = source[index];
                if (item === '\n') break;
                if (item === '\\') { index += 2; continue; }
                if (item === char) { index += 1; closed = true; break; }
                index += 1;
            }
            // The text of JSX may hold an apostrophe (`don't`): a quote that is not
            // closed on its line is not a mistake there.
            if (!closed && !jsx) problems.push({ line: start, message: `The string ${char}…${char} is not closed.` });
            last = char;
            lastWord = '';
            continue;
        }

        // The template literals: the text is skipped, `${ … }` is code.
        if (char === '`') {
            const start = line;
            index += 1;
            let closed = false;
            while (index < source.length) {
                const item = source[index];
                if (item === '\n') line += 1;
                if (item === '\\') { index += 2; continue; }
                if (item === '`') { index += 1; closed = true; break; }
                if (item === '$' && at(index + 1) === '{') {
                    // The code inside goes through the scan of the brackets.
                    stack.push({ char: '{', line, template: true });
                    index += 2;
                    break;
                }
                index += 1;
            }
            if (!closed && !stack.some((item) => item.template)) {
                problems.push({ line: start, message: 'The template literal `…` is not closed.' });
            }
            last = '`';
            lastWord = '';
            continue;
        }

        // The regular expressions.
        if (regex && char === '/') {
            const opensRegex = REGEX_AFTER.has(last) || REGEX_KEYWORDS.has(lastWord);
            if (opensRegex) {
                const after = index + 1;
                let cursor = after;
                let inClass = false;
                let closed = false;
                let broke = false;
                while (cursor < source.length) {
                    const item = source[cursor];
                    if (item === '\n') { broke = true; break; }
                    if (item === '\\') { cursor += 2; continue; }
                    if (item === '[') inClass = true;
                    else if (item === ']') inClass = false;
                    else if (item === '/' && !inClass) { cursor += 1; closed = true; break; }
                    cursor += 1;
                }
                if (!broke && closed) {
                    index = cursor;
                    last = '/';
                    lastWord = '';
                    continue;
                }
                // It was not a regular expression: a division. The scan goes on from the
                // character after the slash, and nothing is reported.
                index = after;
            }
        }

        if (char === '\n') {
            line += 1;
            index += 1;
            continue;
        }

        if (char === '(' || char === '[' || char === '{') {
            stack.push({ char, line });
            last = char;
            lastWord = '';
            index += 1;
            continue;
        }
        if (char === ')' || char === ']' || char === '}') {
            const opened = stack.pop();
            const pair = char === ')' ? '(' : char === ']' ? '[' : '{';
            if (!opened) {
                problems.push({ line, message: `The closing ${char} has nothing to close.` });
            } else if (opened.char !== pair) {
                problems.push({ line, message: `The closing ${char} closes ${opened.char} of the line ${opened.line}.` });
            }
            if (opened?.template && char === '}') {
                // The template literal goes on. The index is already past the closing
                // backtick when the loop is over, so the scan goes on from there.
                let closed = false;
                while (index + 1 < source.length) {
                    index += 1;
                    const item = source[index];
                    if (item === '\n') line += 1;
                    if (item === '\\') { index += 1; continue; }
                    if (item === '`') { index += 1; closed = true; break; }
                    if (item === '$' && at(index + 1) === '{') {
                        stack.push({ char: '{', line, template: true });
                        index += 2;
                        break;
                    }
                }
                if (!closed && !stack.some((item) => item.template)) {
                    problems.push({ line, message: 'The template literal `…` is not closed.' });
                }
                last = '`';
                lastWord = '';
                continue;
            }
            last = char;
            lastWord = '';
            index += 1;
            continue;
        }

        if (/[A-Za-z_$]/.test(char)) {
            let end = index + 1;
            while (end < source.length && /[\w$]/.test(source[end])) end += 1;
            lastWord = source.slice(index, end);
            last = source[end - 1];
            index = end;
            continue;
        }
        if (/\s/.test(char)) {
            index += 1;
            continue;
        }
        last = char;
        lastWord = '';
        index += 1;
    }

    for (const opened of stack) {
        problems.push({ line: opened.line, message: `The ${opened.char} is not closed.` });
    }
    return problems;
}

/**
 * Where a JSON text breaks: the position and the word of the mistake.
 *
 * `JSON.parse` of Node.js says what is wrong but not where (the message carries a snippet
 * of the text), and a tool of the agent has to name the line. So the text is walked here.
 *
 * @param {string} source
 * @returns {{ index: number, message: string }|null}
 */
function jsonBreak(source) {
    let index = 0;
    const fail = (message) => ({ index: Math.min(index, source.length), message });
    const shown = () => JSON.stringify(source[index] ?? 'the end');
    const space = () => { while (index < source.length && /\s/.test(source[index])) index += 1; };
    const string = () => {
        index += 1;
        while (index < source.length) {
            const char = source[index];
            if (char === '\\') { index += 2; continue; }
            if (char === '"') { index += 1; return null; }
            if (char === '\n') return fail('The string is not closed.');
            index += 1;
        }
        return fail('The string is not closed.');
    };
    const value = () => {
        space();
        const char = source[index];
        if (char === '{') {
            index += 1;
            space();
            if (source[index] === '}') { index += 1; return null; }
            for (;;) {
                space();
                if (source[index] !== '"') return fail(`The name of a property is expected, got ${shown()}.`);
                const name = string();
                if (name) return name;
                space();
                if (source[index] !== ':') return fail(`A colon is expected, got ${shown()}.`);
                index += 1;
                const inner = value();
                if (inner) return inner;
                space();
                if (source[index] === ',') { index += 1; continue; }
                if (source[index] === '}') { index += 1; return null; }
                return fail(`A comma or a closing brace is expected, got ${shown()}.`);
            }
        }
        if (char === '[') {
            index += 1;
            space();
            if (source[index] === ']') { index += 1; return null; }
            for (;;) {
                const inner = value();
                if (inner) return inner;
                space();
                if (source[index] === ',') { index += 1; continue; }
                if (source[index] === ']') { index += 1; return null; }
                return fail(`A comma or a closing bracket is expected, got ${shown()}.`);
            }
        }
        if (char === '"') return string();
        const number = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(index));
        if (number && number[0].length) { index += number[0].length; return null; }
        for (const word of ['true', 'false', 'null']) {
            if (source.startsWith(word, index)) { index += word.length; return null; }
        }
        return fail(`A value is expected, got ${shown()}.`);
    };
    const broken = value();
    if (broken) return broken;
    space();
    if (index < source.length) return fail(`Something is after the value: ${shown()}.`);
    return null;
}

/**
 * Check a JSON text.
 * @param {string} text
 * @returns {{ line: number, message: string }[]}
 * @exports
 * @ai.hint pure
 */
export function checkJson(text) {
    const source = String(text ?? '');
    try {
        JSON.parse(source);
        return [];
    } catch {
        const broken = jsonBreak(source);
        if (!broken) return [{ line: 1, message: 'JSON: the text is not valid JSON.' }];
        const line = source.slice(0, broken.index).split('\n').length;
        return [{ line, message: `JSON: ${broken.message}` }];
    }
}

/** The problems of Sass that a scan of the brackets does not see. */
function scssProblems(text, lineOffset = 0) {
    const problems = [];
    const lines = String(text ?? '').split('\n');
    lines.forEach((row, index) => {
        const line = index + 1 + lineOffset;
        // An ordinary CSS file is not a module of Sass: `@use 'x.css'` fails at the build.
        const load = /@(use|forward)\s+['"]([^'"]+)['"]/.exec(row);
        if (load && /\.css(?:['"]|$|\?)/.test(load[2])) {
            problems.push({
                line,
                message: `@${load[1]} cannot load the ordinary CSS file '${load[2]}': a CSS file is not a module of Sass. Load it with the native CSS @import (in bypass of the compiler), and keep @use for the modules of SCSS.`,
            });
        }
        // An identifier of Sass may not begin with a digit.
        const named = /@(mixin|function|keyframes|include)\s+(\d[\w-]*)/.exec(row);
        if (named) {
            problems.push({ line, message: `The name of the @${named[1]} may not begin with a digit: ${named[2]}.` });
        }
    });
    return problems;
}

/** The blocks `<script>` and `<style>` of a file of markup, with the line they begin at. */
function blocksOf(text) {
    const out = [];
    const source = String(text ?? '');
    const pattern = /<(script|style)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
    let match = pattern.exec(source);
    while (match) {
        const line = source.slice(0, match.index).split('\n').length;
        out.push({ kind: match[1].toLowerCase(), text: match[2], line });
        match = pattern.exec(source);
    }
    return out;
}

/**
 * Check a code file before it is written.
 *
 * @param {string} rel the path of the file (the kind is taken from the name)
 * @param {string} text the text that is about to be written
 * @returns {{ checked: boolean, kind: string|null, problems: { line: number, message: string }[] }}
 *   `checked` is false for a file this module does not know; `problems` is empty when the
 *   text may be written.
 * @exports
 * @ai.hint pure
 */
export function checkCode(rel, text) {
    const kind = kindOf(rel);
    if (!kind) {
        return { checked: false, kind: null, problems: [] };
    }
    if (kind === 'json') {
        return { checked: true, kind, problems: checkJson(text) };
    }
    if (kind === 'js') {
        const jsx = /\.(?:jsx|tsx)$/i.test(String(rel ?? ''));
        return { checked: true, kind, problems: scanBrackets(text, { regex: true, jsx }) };
    }
    if (kind === 'scss' || kind === 'css') {
        const problems = scanBrackets(text, { regex: false });
        if (kind === 'scss') problems.push(...scssProblems(text));
        return { checked: true, kind, problems };
    }
    // A file of markup: the blocks are checked as the code they are.
    const problems = [];
    for (const block of blocksOf(text)) {
        if (block.kind === 'script') {
            problems.push(...scanBrackets(block.text, { regex: true, jsx: true, lineOffset: block.line - 1 }));
        } else {
            problems.push(...scanBrackets(block.text, { regex: false, lineOffset: block.line - 1 }));
            problems.push(...scssProblems(block.text, block.line - 1));
        }
    }
    return { checked: true, kind, problems };
}

/**
 * The problems as the text of an answer of a tool.
 * @param {{ line: number, message: string }[]} problems
 * @returns {string}
 */
export function problemsText(problems) {
    return (Array.isArray(problems) ? problems : [])
        .map((problem) => `строка ${problem.line}: ${problem.message}`)
        .join('\n');
}
