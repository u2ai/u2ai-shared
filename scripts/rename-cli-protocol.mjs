#!/usr/bin/env node
/**
 * @file scripts/rename-cli-protocol.mjs
 * @module scripts/rename-cli-protocol
 * @purpose Rename the exports of the protocol of the worker.
 *
 *   The house has **two** protocols, and they had the same names:
 *
 *   - the protocol of the house (`memory/protocol.js`) — the frames between a parent and
 *     a worker of the agent;
 *   - the protocol of the CLI (`cli/protocol.js`) — the frames between the worker of the
 *     package and the shell that watches it.
 *
 *   Both had `PROTOCOL_VERSION`, `FRAME`, `createFrame` and `isFrame`, and the barrel of
 *   the shared package could not hold both. So the protocol of the worker got its own
 *   names: `WORKER_PROTOCOL_VERSION`, `WORKER_FRAME`, `createWorkerFrame`,
 *   `isWorkerFrame`.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house. */
const PACKAGES = ['u2ai-webdev', 'u2ai-server', 'u2ai-images', 'u2ai-subagent', 'u2ai-measurer', 'u2ai-decomposer'];

/** The names of the protocol of the worker, and их прежние имена. */
const RENAMES = {
    PROTOCOL_VERSION: 'WORKER_PROTOCOL_VERSION',
    FRAME: 'WORKER_FRAME',
    createFrame: 'createWorkerFrame',
    isFrame: 'isWorkerFrame',
};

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
            // Только тот импорт, что берёт **протокол воркера**: остальное — протокол
            // дома, и его имена не трогаются.
            if (!text.includes('@u2ai/shared/cli-protocol')) continue;
            let next = text;
            for (const [from, to] of Object.entries(RENAMES)) {
                // Имя в списке импорта и в теле файла: `FRAME.question` — то же имя.
                next = next.replace(
                    new RegExp(`\\b${from}\\b`, 'g'),
                    to,
                );
            }
            if (next === text) continue;
            await writeFile(file, next, 'utf8');
            console.log(`updated ${pkg}/${path.relative(dir, file).replace(/\\/g, '/')}`);
            changed += 1;
        }
    }
}
console.log(changed ? `${changed} file(s) updated.` : 'the names are up to date.');
