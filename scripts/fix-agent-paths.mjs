#!/usr/bin/env node
/**
 * @file scripts/fix-agent-paths.mjs
 * @module scripts/fix-agent-paths
 * @purpose Point the packages at the words of the refusal of the paths.
 *
 *   The rules of the paths are the rules of the house, and the words of the refusal are
 *   the words of the package. The two Russian packages of the house said the same words,
 *   so the words live in the shared package too.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages whose words of the refusal are the same. */
const PACKAGES = ['u2ai-measurer', 'u2ai-decomposer'];

/** The name of the entry of the shared package. */
const TARGET = '@u2ai/shared/agent-paths-words';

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

let changed = 0;
for (const pkg of PACKAGES) {
    const dir = path.join(house, pkg);
    for (const sub of ['src', 'test', 'bin']) {
        for (const file of await filesOf(path.join(dir, sub))) {
            const text = await readFile(file, 'utf8');
            // The words of the refusal живут в `agent/paths.js` пакета — и больше нигде.
            const next = text.replace(/from '\.\.\/agent\/paths\.js'/g, `from '${TARGET}'`);
            if (next === text) continue;
            await writeFile(file, next, 'utf8');
            console.log(`updated ${pkg}/${path.relative(dir, file).replace(/\\/g, '/')}`);
            changed += 1;
        }
    }
    // Слова больше не в пакете.
    await rm(path.join(dir, 'src', 'agent', 'paths.js'), { force: true });
    console.log(`removed the words of the refusal of ${pkg}`);
    changed += 1;
}
console.log(`${changed} change(s).`);
