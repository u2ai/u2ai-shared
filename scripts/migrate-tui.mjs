#!/usr/bin/env node
/**
 * @file scripts/migrate-tui.mjs
 * @module scripts/migrate-tui
 * @purpose Switch the packages of the house to the shell of the shared package.
 *
 *   The shell of the house — the dashboard of a run — is the same everywhere: the
 *   **best** version of it is the one of the webdev, and it lives in the shared package now.
 *
 *   Two files stay in the package, because they are the business of the package:
 *
 *   - `tui/cli.js` — the entry of the CLI: it knows the help of the package and how the
 *     arguments of the package are parsed;
 *   - `tui/worker-client.js` — the path of the worker of the package.
 *
 *   The rest — the state, the render and the application — moves.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house that have a shell. */
const PACKAGES = ['u2ai-webdev', 'u2ai-server', 'u2ai-images', 'u2ai-measurer', 'u2ai-decomposer'];

/** The files of the shell that move. */
const MOVES = {
    'app.js': '@u2ai/shared/tui-app',
    'render.js': '@u2ai/shared/tui-render',
    'state.js': '@u2ai/shared/tui-state',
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
            let next = text;
            for (const [name, target] of Object.entries(MOVES)) {
                // The path of the shell: `./app.js`, `../tui/app.js`.
                next = next.replace(
                    new RegExp(`(from\\s+')(\\./|\\.\\./tui/)${name.replace(/\./g, '\\.')}(')`, 'g'),
                    `$1${target}$3`,
                );
                // The dynamic import of the shell.
                next = next.replace(
                    new RegExp(`(import\\(\\s*')(\\./|\\.\\./tui/)${name.replace(/\./g, '\\.')}(')`, 'g'),
                    `$1${target}$3`,
                );
            }
            if (next === text) continue;
            await writeFile(file, next, 'utf8');
            console.log(`updated ${pkg}/${path.relative(dir, file).replace(/\\/g, '/')}`);
            changed += 1;
        }
    }
    // The copies of the shell are gone: the shared package owns them.
    for (const name of Object.keys(MOVES)) {
        await rm(path.join(dir, 'src', 'tui', name), { force: true });
    }
    console.log(`removed the copies of the shell of ${pkg}`);
    changed += 1;
}
console.log(`${changed} change(s).`);
