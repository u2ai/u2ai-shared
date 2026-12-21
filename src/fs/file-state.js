/**
 * @file src/fs/file-state.js
 * @module fs/file-state
 * @purpose The state of a file for the context of the model.
 *
 *   Запись файла — самая дорогая часть работы агента. И самая обидная: после неё
 *   модель **не знает**, что в файле. Старая строка «Перезаписан X (N байт)» говорит
 *   только, что запись случилась, — и следующая правка начинается с чтения, которое
 *   модель уже платила.
 *
 *   Здесь — кусок файла, который идёт в контекст модели вместе с записью:
 *
 *   - **после патча** — само изменённое место и несколько строк вокруг него: модель
 *     видит, что стало, и правит дальше без чтения;
 *   - **после перезаписи** — начало файла: столько, чтобы модель узнала свой файл;
 *   - **после провала** — то, что **там**: модель повторяет правку с точным текстом.
 *
 *   Кусок всегда **нумерован**: модель ссылается на строки, и номера должны быть
 *   те же, что и в файле.
 *
 * @exports FRAGMENT_LIMIT, CONTEXT_LINES, fragmentOf, numberedLines, stateBlock,
 *          hunksOf, hasHunkHeaders, applyHunks
 * @ai.tags fs, context, tokens
 * @ai.hint pure
 */

/**
 * Потолок куска файла, который идёт в контекст.
 *
 * Кусок — это не файл: это **место**. Файл в двадцать тысяч строк в контекст не
 * влезает и не нужен: модели хватает того места, которое она меняет.
 */
export const FRAGMENT_LIMIT = 8 * 1024;

/**
 * Сколько строк вокруг изменённого места идут в кусок.
 *
 * Места хватает, чтобы понять контекст; десятка строк — обычная практика.
 */
export const CONTEXT_LINES = 12;

/**
 * The lines of a file, without the line ends.
 *
 * @param {string} text the text of the file
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
function linesOf(text) {
    return String(text ?? '').split(/\r?\n/);
}

/**
 * The piece of a file that goes into the context of the model.
 *
 * Three ways to pick it:
 *
 *   - **the range** (`from`/`to`) — the lines of that range, and nothing больше;
 *   - **the anchor** (`anchor`) — the lines around the place of that text: строки
 *     вокруг изменённого места;
 *   - **the head** — the beginning of the file: так узнают, что стало, после
 *     перезаписи.
 *
 * The piece never exceeds the budget: a file that does not fit is cut, and the cut is
 * said out loud — молчаливый обрыв хуже явного.
 *
 * @param {string} text the whole text of the file
 * @param {{ anchor?: string, from?: number, to?: number, budget?: number, around?: number }} [options]
 * @returns {{ lines: string[], from: number, to: number, total: number, whole: boolean, cut: boolean }}
 * @exports
 * @ai.hint pure
 */
export function fragmentOf(text, { anchor = '', from = 0, to = 0, budget = FRAGMENT_LIMIT, around = CONTEXT_LINES } = {}) {
    const all = linesOf(text);
    const total = all.length;
    const limit = Math.max(256, Number(budget) || FRAGMENT_LIMIT);
    const pad = Math.max(0, Number(around) || 0);

    // **The range.** The caller knows the lines — the house sent them.
    const askedFrom = Number.isSafeInteger(from) && from > 0 ? from : 0;
    const askedTo = Number.isSafeInteger(to) && to >= askedFrom ? to : 0;
    if (askedFrom > 0) {
        const first = Math.min(askedFrom, total);
        const last = Math.min(Math.max(askedTo, askedFrom), total);
        return cut(all.slice(first - 1, last), first, last, total, limit);
    }

    // **The anchor.** The place of the text — и вокруг него строки.
    const needle = String(anchor ?? '');
    if (needle) {
        const at = all.findIndex((line) => line.includes(needle));
        if (at >= 0) {
            const first = Math.max(1, at + 1 - pad);
            const last = Math.min(total, at + needle.split(/\r?\n/).length + pad);
            return cut(all.slice(first - 1, last), first, last, total, limit);
        }
    }

    // **The head.** The file is big — и модели хватает его начала.
    return cut(all, 1, Math.min(total, 1 + pad * 4), total, limit);
}

/**
 * Cut the piece to the budget, and say that it was cut.
 *
 * @param {string[]} lines the lines of the piece
 * @param {number} from the first line of the piece, in the file
 * @param {number} to the last line of the piece, in the file
 * @param {number} total the count of the lines of the file
 * @param {number} limit the budget of the piece, in bytes
 * @returns {{ lines: string[], from: number, to: number, total: number, whole: boolean, cut: boolean }}
 * @ai.hint pure
 */
function cut(lines, from, to, total, limit) {
    let kept = lines;
    let bytes = Buffer.byteLength(kept.join('\n'), 'utf8');
    let cut_ = false;
    while (bytes > limit && kept.length > 1) {
        // The head of the piece is the important part: the place of the change is
        // always in it.
        kept = kept.slice(0, Math.max(1, Math.floor(kept.length * (limit / bytes) * 0.9)));
        bytes = Buffer.byteLength(kept.join('\n'), 'utf8');
        cut_ = true;
    }
    return {
        lines: kept,
        from,
        to: cut_ ? from + kept.length - 1 : to,
        total,
        whole: !cut_ && kept.length === total,
        cut: cut_,
    };
}

/**
 * The lines of a piece with their numbers.
 *
 * The numbers are the numbers of the **file**, not of the piece: the model says
 * «строка 42», и дом знает, какая это строка.
 *
 * @param {string[]} lines the lines of the piece
 * @param {number} from the first line of the piece, in the file
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function numberedLines(lines, from = 1) {
    const list = Array.isArray(lines) ? lines : [];
    const width = String(from + list.length - 1).length;
    return list.map((line, index) => `${String(from + index).padStart(width)}| ${line}`).join('\n');
}

/**
 * The block of the state of a file for the context of the model.
 *
 * The block says three things: **where** the file is, **how big** it is, and **what**
 * is in the piece of it that matters.
 *
 * @param {{ path: string, text?: string, fragment?: object, title?: string, note?: string }} state
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function stateBlock({ path = '', text = '', fragment = null, title = '', note = '' } = {}) {
    const piece = fragment ?? fragmentOf(text);
    const bytes = Buffer.byteLength(String(text ?? ''), 'utf8');
    const header = title || `The file as it is — ${path}`;
    const lines = [
        `## ${header} — ${path} (${piece.total} lines, ${bytes} bytes)`,
    ];
    if (note) {
        lines.push('', note);
    }
    if (piece.cut) {
        lines.push('', `(only the lines ${piece.from}-${piece.to} of ${piece.total} are shown)`);
    }
    if (piece.lines.length) {
        lines.push('', numberedLines(piece.lines, piece.from));
    }
    return lines.join('\n');
}

/**
 * The header of one hunk of a patch.
 *
 * Three forms are accepted: the format the server asks for (`@@ 12-18 @@`, and the
 * single-line `@@ 12 @@`), and the header of a unified diff (`@@ -12,7 +12,7 @@`).
 */
const HUNK_HEADER_SOURCE = '^@@[ \\t]*(?:-(\\d+)(?:,(\\d+))?[ \\t]+\\+(\\d+)(?:,(\\d+))?[ \\t]*@@(?:[ \\t].*)?|(\\d+)[ \\t]*-[ \\t]*(\\d+)[ \\t]*@@|(\\d+)[ \\t]*@@)[ \\t]*$';

/**
 * Whether the answer carries at least one hunk header.
 *
 * @param {string} answer the answer of the model
 * @returns {boolean}
 * @exports
 * @ai.hint pure
 */
export function hasHunkHeaders(answer) {
    return new RegExp(HUNK_HEADER_SOURCE, 'm').test(String(answer ?? ''));
}

/**
 * The hunks of the answer of the model.
 *
 * The model answers with a piece and says which lines it replaces:
 *
 *     @@ 12-18 @@
 *     the new text of those lines
 *
 * There may be several pieces — one `@@` header each, in the order of the file. An answer
 * without headers replaces **the whole piece the house sent**.
 *
 * @param {string} answer the answer of the model
 * @param {{ from?: number, to?: number }} [fallback] the piece the house sent
 * @returns {Array<{ from: number, to: number, text: string }>}
 * @exports
 * @ai.hint pure
 */
export function hunksOf(answer, fallback = {}) {
    const raw = String(answer ?? '');
    const pattern = new RegExp(HUNK_HEADER_SOURCE, 'gm');
    const found = [...raw.matchAll(pattern)];
    if (!found.length) {
        const from = Number.isSafeInteger(fallback.from) && fallback.from > 0 ? fallback.from : 1;
        const to = Number.isSafeInteger(fallback.to) && fallback.to >= from ? fallback.to : from;
        return [{ from, to, text: raw.replace(/\s+$/, '') }];
    }
    const hunks = [];
    for (const [index, match] of found.entries()) {
        const start = match.index + match[0].length;
        const end = index + 1 < found.length ? found[index + 1].index : raw.length;
        let from;
        let to;
        let insert = false;
        const unified = match[1] !== undefined;
        if (unified) {
            const oldStart = Number(match[1]);
            const oldCount = match[2] === undefined ? 1 : Number(match[2]);
            if (oldCount === 0) {
                // An insertion after `oldStart`: the empty range `oldStart + 1 .. oldStart`.
                from = oldStart + 1;
                to = oldStart;
                insert = true;
            } else {
                from = oldStart;
                to = oldStart + oldCount - 1;
            }
        } else if (match[5] !== undefined) {
            from = Number(match[5]);
            to = Number(match[6]);
        } else {
            from = Number(match[7]);
            to = from;
        }
        let text = raw.slice(start, end).replace(/^\r?\n/, '').replace(/(?:\r?\n)+$/, '');
        let old = null;
        if (unified) {
            // A unified diff marks context with a space, additions with `+` and removals
            // with `-`: the new text of the range is the context and the additions, and
            // the removed lines are kept to check that the patch still fits the file.
            const body = text.split(/\r?\n/);
            const marked = body.filter((line) => line.length > 0).every((line) => /^[ +\-]/.test(line));
            if (marked) {
                old = body.filter((line) => line[0] !== '+').map((line) => line.slice(1));
                text = body
                    .filter((line) => line[0] !== '-')
                    .map((line) => line.slice(1))
                    .join('\n')
                    .replace(/(?:\r?\n)+$/, '');
            }
        }
        hunks.push({ from, to, text, ...(insert ? { insert: true } : {}), ...(old ? { old } : {}) });
    }
    return hunks;
}

/**
 * The file after the hunks are applied.
 *
 * The edits go from the bottom of the file up — so the numbers of the lines that were not
 * touched stay the numbers they had. The line endings of the file and its final newline
 * are kept as they were: a patch never turns a CRLF file into LF.
 *
 * @param {string} text the whole text of the file
 * @param {Array<{ from: number, to: number, text: string }>} hunks the hunks of the answer
 * @returns {string} the text of the file after the change
 * @exports
 * @ai.hint pure
 */
export function applyHunks(text, hunks = []) {
    const list = Array.isArray(hunks) ? hunks : [];
    const raw = String(text ?? '');
    if (!list.length) {
        return raw;
    }
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const finalNewline = /\r?\n$/.test(raw);
    const lines = raw.split(/\r?\n/);
    if (finalNewline) {
        lines.pop();
    }
    const ordered = [...list].sort((left, right) => (Number(right.from) || 1) - (Number(left.from) || 1));
    for (const hunk of ordered) {
        const fromRaw = Number(hunk.from);
        const toRaw = Number(hunk.to);
        const from = Number.isFinite(fromRaw) ? Math.max(1, Math.min(Math.trunc(fromRaw), lines.length + 1)) : 1;
        const to = Number.isFinite(toRaw) ? Math.trunc(toRaw) : from;
        // `to < from` is an insertion of the new text before `from` (no old lines removed).
        const remove = Math.max(0, Math.min(to, lines.length) - from + 1);
        const replacement = hunk.text === '' || hunk.text === null || hunk.text === undefined
            ? []
            : String(hunk.text).split(/\r?\n/);
        lines.splice(from - 1, remove, ...replacement);
    }
    const joined = lines.join(eol);
    return finalNewline && joined.length ? `${joined}${eol}` : joined;
}
