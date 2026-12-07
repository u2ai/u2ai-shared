#!/usr/bin/env node
/**
 * @file scripts/fix-barrels.mjs
 * @module scripts/fix-barrels
 * @purpose Make the barrels of the packages export the shared package.
 *
 *   The barrel is the face of a package: it names the modules of the package one by one.
 *   The layers that moved are not the modules of the package any more — they are the
 *   modules of the shared package — so the barrel names the shared package instead.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house. */
const PACKAGES = ['u2ai-webdev', 'u2ai-server', 'u2ai-images', 'u2ai-subagent', 'u2ai-measurer', 'u2ai-decomposer'];

/** The barrels of a package: the public entry and the entry of the sources. */
const BARRELS = ['index.js', 'src/index.js'];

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
 * The name of the entry of the shared package for a module of the package.
 *
 * The name is the path of the module без `src/` и без `.js`, с точками пути вместо
 * дефисов, — и последнее слово, которое повторяет слой, убирается.
 *
 * @param {string} rel the path of the module, relative to `src/`
 * @returns {string} the name of the entry
 */
function entryName(rel) {
    let name = rel.replace(/\.js$/, '').split('/').join('-');
    const parts = name.split('-');
    const layer = parts[0];
    const last = parts[parts.length - 1];
    if (parts.length > 1 && (last === layer || last === `${layer}client`)) {
        name = parts.slice(0, -1).join('-');
    }
    return name;
}

/**
 * The entries of the shared package: the name and the file behind it.
 *
 * @returns {Promise<Record<string, string>>}
 */
async function entriesOfShared() {
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    return manifest.exports ?? {};
}

/**
 * The layers whose place in the package and whose name in the shared package differ.
 *
 * The access of the house lives in `src/fs/` of the shared package, and the agent of Code
 * Mode lives in `src/code/`. The barrel of a package names them by the old path, and the
 * script must know the new name.
 */
const RENAMED = {
    'access/index.js': './access',
    'access/paths.js': './access-paths',
    'access/fs.js': './access-fs',
    'access/exec.js': './access-exec',
    'access/native.js': './access-native',
    'access/memory.js': './access-memory',
    'agent/code-mode.js': './agent-code-mode',
    'agent/code-repair.js': './code-repair',
    'agent/code-span.js': './code-span',
    'model/profiles.js': './model',
    'model/refs.js': './model-refs',
    'tools/catalog.js': './tools',
    'house/house.js': './house',
    'media/data-urls.js': './data-urls',
    'media/vision.js': './vision',
    'utils/child-log.js': './child-log',
    'formats/formats.js': './formats',
    'formats/model-format.js': './model-format',
    'memory/shared.js': './shared',
    'memory/protocol.js': './protocol',
    'memory/worker.js': './worker',
    'fs/ramdisk.js': './ramdisk',
    'fs/facility.js': './facility',
};

let changed = 0;
for (const pkg of PACKAGES) {
    const dir = path.join(house, pkg);
    for (const barrel of BARRELS) {
        const file = path.join(dir, barrel);
        const text = await readFile(file, 'utf8').catch(() => null);
        if (text === null) continue;
        let next = text;
        // The layers that moved and their new name.
        for (const [module, name] of Object.entries(RENAMED)) {
            const pattern = new RegExp(
                `from '(\\./)?(src/)?${module.replace(/[/.]/g, '\\$&')}'`,
                'g',
            );
            if (!pattern.test(text)) continue;
            // The file is still in the package: the barrel keeps its path.
            const stillHere = await stat(path.join(dir, 'src', module)).then((info) => info.isFile()).catch(() => false);
            if (stillHere) continue;
            next = next.replace(pattern, `from '@u2ai/shared/${name.replace('./', '')}'`);
        }
        // The barrel names the file of the module: `./src/access/paths.js` in the public
        // entry and `./access/paths.js` in the entry of the sources. **Only the files
        // that are gone move** — a module that is still in the package stays where it is,
        // and the barrel keeps naming it by its path.
        //
        // The names are taken from the **modules of the shared package**: a module that
        // was deleted from the package is not in its tree any more, and the barrel has to
        // be told what to name instead.
        for (const [name, target] of Object.entries(await entriesOfShared())) {
            // The path of the module in the package: the layer and the file.
            const module = target.replace(/^\.\/src\//, '');
            const parts = module.split('/');
            const file = parts.pop();
            const layer = parts.join('/');
            if (!layer) continue;
            const pattern = new RegExp(
                `from '(\\./)?(src/)?${layer.replace(/[/.]/g, '\\$&')}/${file.replace(/\./g, '\\.')}'`,
                'g',
            );
            if (!pattern.test(text)) continue;
            // The file is still in the package: the barrel keeps its path.
            const stillHere = await stat(path.join(dir, 'src', module)).then((info) => info.isFile()).catch(() => false);
            if (stillHere) continue;
            next = next.replace(pattern, `from '@u2ai/shared/${name.replace('./', '')}'`);
        }
        if (next === text) continue;
        await writeFile(file, next, 'utf8');
        console.log(`updated ${pkg}/${barrel}`);
        changed += 1;
    }
}
console.log(changed ? `${changed} barrel(s) updated.` : 'the barrels are up to date.');
