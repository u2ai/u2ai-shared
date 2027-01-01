/**
 * @file src/agent/code-repair.js
 * @module agent/code-repair
 * @purpose The law of three attempts: the model repairs the program that failed.
 *
 *   A program of Code Mode may fail. It may have a typo, it may call a tool that does not
 *   exist, it may read a file that is not there. A failure is not a disaster — it is a
 *   mistake with a readable cause, and the model that wrote the program is the one who
 *   can fix it.
 *
 *   So the house gives it **three attempts**. The first run fails, the house asks the
 *   model to repair the program, and the repaired program runs. Three failures and the
 *   house stops: the cause is then not a mistake of the code but a mistake of the task,
 *   and no fourth attempt will find it.
 *
 *   The request to the model is **narrow**: the text of the program, the reason of the
 *   failure and the output of the run. Nothing else — the history of the role does not
 *   travel with it, so the repair costs little and does not pollute the context of the
 *   role. The answer is **only code**: the model answers with the program and nothing
 *   else, and the house takes the code out of it.
 *
 * @depends none
 * @usedBy agent/code-mode
 * @exports CODE_REPAIR_ATTEMPTS, codeRepairInstructions, codeRepairInput, extractCode,
 *          responseText, repairProgram
 * @ai.tags house, code-mode, repair, attempts
 * @ai.hint io
 * @changed 2026-12-02 Закон трёх попыток: программу чинит модель, внутри одного вызова.
 */

/**
 * How many attempts a program gets.
 *
 * Three: the first run, the repair after the first failure, and the repair after the
 * second. A fourth attempt has never fixed anything that the third one did not.
 */
export const CODE_REPAIR_ATTEMPTS = 3;

/**
 * The text of the answer of the model.
 *
 * The module is **self-contained on purpose**: it is vendored into every package of the
 * house, and the packages read the answer of the API by different helpers. The wire shape
 * of the answer is the same everywhere, so the text is taken here — and the module needs
 * no import from the package it lives in.
 *
 * @param {object|null} raw the answer of the API
 * @returns {string} the text of the answer, or an empty string
 * @exports
 * @ai.hint pure
 */
export function responseText(raw) {
    if (raw === null || raw === undefined) return '';
    if (typeof raw === 'string') return raw;
    const direct = raw.output_text;
    if (typeof direct === 'string' && direct.trim()) return direct;
    const output = Array.isArray(raw.output) ? raw.output : [];
    for (const item of output) {
        if (item?.type !== 'message') continue;
        const content = Array.isArray(item.content) ? item.content : [];
        for (const part of content) {
            const text = part?.text;
            if (typeof text === 'string' && text.trim()) return text;
        }
    }
    return '';
}

/**
 * The instructions of the narrow request to the model.
 *
 * The model is told exactly one thing: fix the program. It is told not to explain, not
 * to apologize and not to ask — the house needs the code, and the code is all it takes.
 *
 * @param {{ attempt?: number, maxAttempts?: number, reason?: string }} request
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function codeRepairInstructions({ attempt = 2, maxAttempts = CODE_REPAIR_ATTEMPTS, reason = '', language = 'js' } = {}) {
    const name = String(language ?? '').trim().toLowerCase();
    const typescript = name === 'typescript' || name === 'ts' || name === 'mts' || name === 'cts';
    const coffee = name === 'coffee' || name === 'coffeescript';
    const civet = name === 'civet' || name === 'civetlang';
    const moonbit = name === 'moonbit' || name === 'moon' || name === 'mbt';
    const assemblyscript = name === 'assemblyscript' || name === 'assembly-script' || name === 'assembly' || name === 'as';
    const blood = name === 'blood' || name === 'bloodlang' || name === 'blood-lang';
    const jsox = name === 'jsox' || name === 'js0n';
    let programName = 'JavaScript';
    if (moonbit) programName = 'MoonBit';
    else if (assemblyscript) programName = 'AssemblyScript';
    else if (blood) programName = 'Blood';
    else if (typescript) programName = 'TypeScript';
    else if (coffee) programName = 'CoffeeScript 2';
    else if (civet) programName = 'Civet';
    else if (jsox) programName = 'JSOX';
    const rules = moonbit
        ? [
            '- The program is the body of `async fn __program() -> String`: the last expression',
            '  is the answer as a `String`, tools are called as `call_tool("name", "{json}")`',
            '  (it awaits), and `@json.parse` / `@json.Json::stringify` read and write JSON.',
        ]
        : assemblyscript
            ? [
                '- The program is a full AssemblyScript module compiled to WebAssembly on the host',
                '  side. It must export `main()` returning a number or string; `console.log` writes',
                '  to the output. It is pure computation: it has no tools and no await.',
            ]
            : blood
                ? [
                    '- The program is a full Blood module compiled to WebAssembly on the host side.',
                    '  It must contain `namespace codemode` and an exported',
                    '  `@export("main") pub fn main() -> i64` returning a number. It has no host',
                    '  imports, no tools and no await.',
                ]
                : typescript
                    ? [
                        '- The program is the body of an async function in TypeScript: types, interfaces,',
                        '  generics, enums and namespaces are allowed; native type stripping of Node.js',
                        '  handles erasable syntax and TypeScript 7.1+ compiles the rest. It may `await`',
                        '  and `return` the answer of the step, and calls tools as `await tools.name({...})`.',
                    ]
                    : jsox
                        ? [
                            '- The program is a JSOX data document (JavaScript Object eXchange): it is parsed',
                            '  and returned as the answer. It has no statements, no tools and no await; keep it',
                            '  a single valid JSOX value.',
                        ]
                        : civet
                            ? [
                                '- The program is the body of an async function in Civet (compiled to JavaScript',
                                '  on the host side). It may `await`, and its last expression or explicit `return`',
                                '  is the answer of the step.',
                            ]
                            : [
                                '- The program is the body of an async function. It may `await`, and it may',
                                '  `return` the answer of the step.',
                            ];
    const lines = [
        `You are repairing a ${programName} program that failed to run in a sandbox.`,
        '',
        '- Answer with **the fixed program and nothing else**: no explanation, no apology,',
        '  no markdown fence, no words before or after the code.',
        ...rules,
        '- Keep the tools it already uses: they are the tools of this turn, and they are',
        '  the only ones it may call.',
        '- The cause of the failure is below. Fix that cause; do not rewrite the whole',
        '  program unless the cause demands it.',
        '- If the program is already right and the failure came from the outside, return',
        '  it unchanged.',
    ];
    if (reason) {
        lines.push('', '## The cause of the failure', reason);
    }
    lines.push(
        '',
        `This is attempt ${attempt} of ${maxAttempts}.`,
        'If you cannot see how to fix it, return the program with the smallest change that',
        'gets it past the failure — a program that runs and reports the problem beats a',
        'program that does not run at all.',
    );
    return lines.join('\n');
}

/**
 * The input of the narrow request: the program, the cause and the output of the run.
 *
 * @param {{ code?: string, reason?: string, output?: string, error?: string,
 *   attempt?: number }} request
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function codeRepairInput({ code = '', reason = '', output = '', error = '', attempt = 2, language = 'js' } = {}) {
    const name = String(language ?? '').trim().toLowerCase();
    const fence = name === 'coffee' || name === 'coffeescript'
        ? 'coffee'
        : (name === 'civet' || name === 'civetlang'
            ? 'civet'
            : (name === 'moonbit' || name === 'moon' || name === 'mbt'
                ? 'moonbit'
                : (name === 'assemblyscript' || name === 'assembly-script' || name === 'assembly' || name === 'as'
                    ? 'assemblyscript'
                    : (name === 'blood' || name === 'bloodlang' || name === 'blood-lang'
                        ? 'blood'
                        : (name === 'jsox' || name === 'js0n'
                            ? 'jsox'
                            : (name === 'typescript' || name === 'ts' || name === 'mts' || name === 'cts'
                                ? 'ts'
                                : 'js'))))));
    const lines = [
        `## The program (attempt ${attempt})`,
        `\`\`\`${fence}`,
        String(code ?? ''),
        '```',
    ];
    if (reason) lines.push('', '## The cause of the failure', String(reason));
    if (output) lines.push('', '## The output before the failure', '```', String(output), '```');
    if (error) lines.push('', '## The errors of the program', '```', String(error), '```');
    return lines.join('\n');
}

/**
 * A text part of the input of the API.
 *
 * @param {string} text
 * @returns {object}
 * @ai.hint pure
 */
function textPart(text) {
    return { type: 'input_text', text: String(text ?? '') };
}

/**
 * The code out of the answer of the model.
 *
 * The model was told to answer with the code alone, and it usually does. But it may wrap
 * the code in a markdown fence, and it may say a word before it. Both are handled here:
 * the fence is taken off, and the text before the first fence is dropped.
 *
 * @param {string} text the answer of the model
 * @returns {string} the code, or an empty string when there is none
 * @exports
 * @ai.hint pure
 */
export function extractCode(text) {
    const raw = String(text ?? '').trim();
    if (!raw) return '';
    // The fence: the model put the code between ```js and ```.
    const fence = raw.match(/```[a-zA-Z]*\r?\n([\s\S]*?)```/);
    if (fence) return fence[1].trim();
    // The text before the first fence is prose: it is dropped, and the fence is taken.
    const first = raw.indexOf('```');
    if (first >= 0) {
        const rest = raw.slice(first);
        const inner = rest.match(/```[a-zA-Z]*\r?\n([\s\S]*?)```/);
        if (inner) return inner[1].trim();
        // The fence is not closed: the code is what follows it.
        const after = rest.replace(/^```[a-zA-Z]*\r?\n?/, '');
        return after.trim();
    }
    return raw;
}

/**
 * Ask the model to repair the program, and answer with the repaired text.
 *
 * The request is narrow and the answer is only code. A model that answers with nothing
 * is not a repair — the house keeps the old program and tries again with it, or stops.
 *
 * @param {{ client?: object|null, model?: string|null, effort?: string|null,
 *   code?: string, reason?: string, output?: string, error?: string,
 *   attempt?: number, maxAttempts?: number, budget?: number|null,
 *   signal?: AbortSignal|null, notify?: Function|null }} request
 * @returns {Promise<{ ok: boolean, code: string, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function repairProgram({
    client = null,
    model = null,
    effort = null,
    code = '',
    language = 'js',
    reason = '',
    output = '',
    error = '',
    attempt = 2,
    maxAttempts = CODE_REPAIR_ATTEMPTS,
    budget = null,
    signal = null,
    notify = null,
    contract = null,
} = {}) {
    if (!client?.responses?.create) {
        return { ok: false, code: '', error: 'This run has no client for the model.' };
    }
    const program = String(code ?? '');
    if (!program.trim()) {
        return { ok: false, code: '', error: 'There is no program to repair.' };
    }
    let raw;
    try {
        raw = await client.responses.create({
            model: model ?? null,
            instructions: codeRepairInstructions({ attempt, maxAttempts, reason, language }),
            input: [{
                role: 'user',
                content: [textPart(codeRepairInput({ code: program, reason, output, error, attempt, language }))],
            }],
            // The narrow request: no tools and no schema — the model needs the code and
            // nothing else.
            tools: null,
            schema: null,
            effort: effort ?? null,
            summary: null,
            maxOutputTokens: Number.isSafeInteger(budget) && budget > 0 ? budget : null,
            verbosity: null,
            stream: false,
            signal,
            onEvent: notify ?? null,
            // The contract of the role: a system of the house may hand the repair of the
            // program to its own sub-agent. The contract names the role, and the answer of
            // the sub-agent comes back as the text of the answer.
            ...(contract ? { contract } : {}),
        });
    } catch (cause) {
        return {
            ok: false,
            code: '',
            error: String(cause?.message ?? cause ?? 'The host did not answer.'),
        };
    }
    const text = String(responseText(raw) ?? '').trim();
    if (!text) {
        return { ok: false, code: '', error: 'The model answered with nothing.' };
    }
    const fixed = extractCode(text);
    if (!fixed.trim()) {
        return { ok: false, code: '', error: 'The model answered with no code.' };
    }
    return { ok: true, code: fixed, error: null };
}
