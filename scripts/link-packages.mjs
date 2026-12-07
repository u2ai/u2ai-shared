#!/usr/bin/env node
/**
 * @file scripts/link-packages.mjs
 * @module scripts/link-packages
 * @purpose Add the shared package to the packages of the house and link it into them.
 *
 *   The packages of the house live next to each other in `submodules/`, and a package
 *   that needs another one says so in its `package.json` and gets a **junction** in its
 *   `node_modules` — the way `@u2ai/subagent` is already linked into `u2ai-webdev`,
 *   `u2ai-server` and `u2ai-images`.
 *
 *   The script does both: it adds the dependency to the `package.json` and it makes the
 *   junction. It is idempotent.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house that take the shared package. */
const PACKAGES = ['u2ai-webdev', 'u2ai-server', 'u2ai-images', 'u2ai-subagent', 'u2ai-measurer', 'u2ai-decomposer'];

/** The name of the dependency and the version that points at the sibling. */
const DEPENDENCY = '@u2ai/shared';
const VERSION = 'file:../u2ai-shared';

/**
 * Is there such a path?
 * @param {string} target
 * @returns {Promise<boolean>}
 */
async function there(target) {
    return await access(target).then(() => true).catch(() => false);
}

/**
 * Make a junction on Windows, a symlink elsewhere.
 * @param {string} link the path of the link
 * @param {string} target the path it points at
 * @returns {Promise<void>}
 */
async function link(linkPath, target) {
    await mkdir(path.dirname(linkPath), { recursive: true });
    if (process.platform === 'win32') {
        await new Promise((resolve, reject) => {
            execFile('cmd', ['/c', 'mklink', '/J', linkPath, target], (error) => {
                if (error) reject(error); else resolve();
            });
        });
        return;
    }
    await execFile('ln', ['-sfn', target, linkPath]);
}

for (const pkg of PACKAGES) {
    const dir = path.join(house, pkg);
    const manifestPath = path.join(dir, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const dependencies = manifest.dependencies ?? {};
    if (dependencies[DEPENDENCY] !== VERSION) {
        dependencies[DEPENDENCY] = VERSION;
        // The dependencies keep their order: the house writes them by hand, and the
        // order is the order they were added in.
        manifest.dependencies = Object.fromEntries(Object.entries(dependencies));
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        console.log(`added the dependency to ${pkg}`);
    }
    const linkPath = path.join(dir, 'node_modules', '@u2ai', 'shared');
    if (await there(linkPath)) {
        console.log(`${pkg} already has the link`);
        continue;
    }
    await link(linkPath, root);
    console.log(`linked ${pkg}`);
}
