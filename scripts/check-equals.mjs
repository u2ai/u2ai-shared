#!/usr/bin/env node
/**
 * @file scripts/check-equals.mjs
 * @module scripts/check-equals
 * @purpose Warn when two modules of the house export the same name with a **different**
 *          behaviour.
 *
 *   The barrel of the shared package holds every module, and two of them may export the
 *   same name. When the names are the same and the behaviour is the same, one name is
 *   enough — and the duplicate is removed. When the behaviour is **different**, the
 *   second name is a trap: the caller takes the wrong one, and nothing says so.
 *
 *   The house already paid for such a trap: `hashBytes` of the journal takes a string and
 *   hashes it as UTF-8, and `hashBytes` of the blobs takes bytes and hashes them as they
 *   are. The names are the same, the words are the same, and the answers are not.
 *
 *   So the script compares the bodies of the modules with the same name and says what
 *   differs. It does not fail the build: two modules may legitimately export the same
 *   name — but the difference must be **written down**.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Every file of a directory, recursively.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function filesOf(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const files = [];
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...await filesOf(full));
        else if (entry.name.endsWith('.js')) files.push(full);
    }
    return files;
}

/**
 * The body of a module: everything from the first import or export.
 * @param {string} text
 * @returns {string}
 */
function bodyOf(text) {
    const at = text.search(/\n(import|export) /);
    return at < 0 ? text : text.slice(at + 1);
}

const files = await filesOf(path.join(root, 'src'));

/** The exports of every модуль: имя → [модуль, тело]. */
const byName = new Map();

for (const file of files) {
    const text = await readFile(file, 'utf8');
    const rel = path.relative(path.join(root, 'src'), file).replace(/\\/g, '/');
    for (const match of text.matchAll(/^export\s+(?:async\s+)?(function|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)) {
        const kind = match[1];
        const name = match[2];
        const at = match.index;
        // The тело: от объявления до следующего export на верхнем уровне.
        const next = text.slice(at + 1).search(/^export\s+/m);
        const body = bodyOf(text.slice(at, next < 0 ? undefined : at + 1 + next));
        const list = byName.get(name) ?? [];
        list.push({ module: rel, kind, body });
        byName.set(name, list);
    }
}

let same = 0;
let different = 0;

for (const [name, list] of [...byName].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (list.length < 2) continue;
    // **Константа сравнивается по значению, а не по тексту вокруг.** Два модуля, которые
    // называют одно и то же (`CODE_MODE_TOOL = 'code_mode'`), совпадают — даже если
    // вокруг них разный текст.
    const valueOf = (item) => {
        if (item.kind !== 'const' && item.kind !== 'let') return null;
        const match = item.body.match(/=\s*([^;]+);/);
        return match ? match[1].replace(/\s+/g, ' ').trim() : null;
    };
    const values = list.map(valueOf);
    const allConstants = values.every((value) => value !== null);
    const allTheSame = allConstants
        ? values.every((value) => value === values[0])
        : list.slice(1).every((item) => item.body.replace(/\s+/g, ' ').trim() === list[0].body.replace(/\s+/g, ' ').trim());
    if (allTheSame) {
        same += 1;
        continue;
    }
    different += 1;
    console.log(`\nDIFFERENT: ${name}`);
    for (const item of list) console.log(`    ${item.module}`);
}

console.log(`\n${same} name(s) with the same body, ${different} with a different one.`);
if (different) {
    console.log('\nИмена с разным поведением — ловушка: тот, кто берёт имя, берёт не то.');
    console.log('Разница должна быть записана в шапке модуля.');
}
