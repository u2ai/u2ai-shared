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
 *          hunksOf, applyHunks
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
    const pattern = /^@@\s*(\d+)\s*-\s*(\d+)\s*@@\s*$/gm;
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
        const text = raw.slice(start, end).replace(/^\n/, '').replace(/\s+$/, '');
        hunks.push({
            from: Number(match[1]),
            to: Number(match[2]),
            text,
        });
    }
    return hunks;
}

/**
 * The file after the hunks are applied.
 *
 * The edits go from the bottom of the file up — so the numbers of the lines that were not
 * touched stay the numbers they had.
 *
 * @param {string} text the whole text of the file
 * @param {Array<{ from: number, to: number, text: string }>} hunks the hunks of the answer
 * @returns {string} the text of the file after the change
 * @exports
 * @ai.hint pure
 */
export function applyHunks(text, hunks = []) {
    const list = Array.isArray(hunks) ? hunks : [];
    if (!list.length) {
        return String(text ?? '');
    }
    const lines = String(text ?? '').split(/\r?\n/);
    const ordered = [...list].sort((left, right) => right.from - left.from);
    for (const hunk of ordered) {
        const from = Math.max(1, Math.min(Number(hunk.from) || 1, lines.length));
        const to = Math.max(from, Math.min(Number(hunk.to) || from, lines.length));
        const replacement = hunk.text === '' ? [] : String(hunk.text).split(/\r?\n/);
        lines.splice(from - 1, to - from + 1, ...replacement);
    }
    return lines.join('\n');
}
