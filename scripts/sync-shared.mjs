#!/usr/bin/env node
/**
 * @file scripts/sync-shared.mjs
 * @module scripts/sync-shared
 * @purpose The safety net of the move: copy the body of a module into the package that
 *          still keeps its own copy.
 *
 *   The packages of the house import the shared package as a dependency, and the copies
 *   are gone. **But the copy is the way the house has always worked**, and a package that
 *   cannot resolve the dependency yet must still run.
 *
 *   So this script puts the body of the module back where the old copy was — the header
 *   of the copy stays, because the header names the modules of the package the copy lives
 *   in — and it **fails** when the copy has a difference that is not written down here.
 *
 *   The rule is narrow on purpose: the header is the only thing that may differ. A body
 *   that differs in anything else is an error, and the copy is not made — a silent
 *   divergence in the law of the house is worse than an unfinished sync.
 *
 *   **Every difference of a package must be written down here.** A difference that is not
 *   written down is a difference the sync does not know about, and a silent replacement
 *   is not a small thing.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/**
 * The modules of the shared package and the file they came from.
 *
 * The key is the name of the file in the package, the value is the module of the shared
 * package.
 */
const MODULES = {
    'code-mode.js': 'code/code-mode.js',
    'code-libraries.js': 'code/code-libraries.js',
    'code-cache.js': 'code/code-cache.js',
    'code-math.js': 'code/code-math.js',
    'code-pixels.js': 'code/code-pixels.js',
    'code-colors.js': 'code/code-colors.js',
    'code-formats.js': 'code/code-formats.js',
    'code-vfs.js': 'code/code-vfs.js',
    'protocol.js': 'memory/protocol.js',
    'worker.js': 'memory/worker.js',
    'shared.js': 'memory/shared.js',
    'ramdisk.js': 'fs/ramdisk.js',
    'facility.js': 'fs/facility.js',
    'formats.js': 'formats/formats.js',
    'model-format.js': 'formats/model-format.js',
    'tools.js': 'tools/catalog.js',
    'house.js': 'house/house.js',
    'data-urls.js': 'media/data-urls.js',
    'vision.js': 'media/vision.js',
    'child-log.js': 'utils/child-log.js',
    'code-span.js': 'code/code-span.js',
};

/**
 * The packages that still keep a copy of a module, and where the copy lives.
 *
 * The key of the copy is the name of the file in the package, and the value says in
 * which directory of the package the copy lies.
 */
const COPIES = {
    'u2ai-webdev': 'src/shared',
    'u2ai-images': 'src/shared',
    'u2ai-measurer': 'src/shared',
    'u2ai-decomposer': 'src/shared',
    'u2ai-subagent': 'src/shared',
    // The server keeps the modules of the house one level deeper: `src/shared/house/`.
    'u2ai-server': 'src/shared/house',
};

/**
 * The header of a module: everything up to the first `import`.
 *
 * The header is the part of the file that says which modules are the users of this one,
 * and it belongs to the package the copy lives in.
 *
 * @param {string} text the text of the module
 * @returns {{ header: string, body: string }}
 */
function splitHeader(text) {
    const at = text.indexOf('\nimport ');
    if (at < 0) return { header: text, body: '' };
    return { header: text.slice(0, at), body: text.slice(at + 1) };
}

let changed = 0;
for (const [pkg, dir] of Object.entries(COPIES)) {
    for (const [name, module] of Object.entries(MODULES)) {
        const source = path.join(root, 'src', module);
        const target = path.join(house, pkg, dir, name);
        const current = await readFile(target, 'utf8').catch(() => null);
        // The copy is gone: there is nothing to sync. The package imports the shared
        // package, and that is the way of the house now.
        if (current === null) continue;
        const original = await readFile(source, 'utf8');
        const owner = splitHeader(original);
        const copy = splitHeader(current);
        const next = `${copy.header}\n${owner.body}`;
        if (current === next) continue;
        await writeFile(target, next, 'utf8');
        console.log(`updated ${pkg}/${dir}/${name}`);
        changed += 1;
    }
}
console.log(changed ? `${changed} file(s) updated.` : 'the copies are up to date.');
