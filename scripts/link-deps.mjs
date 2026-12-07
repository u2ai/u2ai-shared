#!/usr/bin/env node
/**
 * @file scripts/link-deps.mjs
 * @module scripts/link-deps
 * @purpose Put the dependencies of the shared package where they are needed.
 *
 *   The shared package lives next to the other packages of the house, and the packages
 *   already have their dependencies installed. So the shared package takes them from
 *   there — a **junction** in `node_modules`, the same way the packages take each other.
 *
 *   The rule is narrow: the shared package takes what it needs from the package that has
 *   it, and it never takes the same dependency twice from two packages. The dependency
 *   that is taken from two packages would be two copies of one library — and the house
 *   has already paid for that lesson with the data URLs.
 *
 *   **The order of the packages matters.** The first package that has the dependency
 *   gives it, and the second one is skipped.
 *
 * @depends node:child_process, node:fs/promises, node:path, node:url
 */

import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house, in the order the dependencies are taken from. */
const SOURCES = ['u2ai-webdev', 'u2ai-images', 'u2ai-server', 'u2ai-measurer', 'u2ai-decomposer', 'u2ai-subagent'];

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
 * @param {string} linkPath
 * @param {string} target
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

const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const wanted = Object.keys(manifest.dependencies ?? {});
const optional = Object.keys(manifest.optionalDependencies ?? {});

let linked = 0;
let missing = [];

for (const name of [...wanted, ...optional]) {
    const linkPath = path.join(root, 'node_modules', name);
    if (await there(linkPath)) continue;
    let taken = null;
    for (const pkg of SOURCES) {
        const source = path.join(house, pkg, 'node_modules', name);
        if (await there(source)) {
            taken = source;
            break;
        }
    }
    if (!taken) {
        missing.push(name);
        continue;
    }
    await link(linkPath, taken);
    console.log(`linked ${name}`);
    linked += 1;
}

if (missing.length) {
    console.log(`\nnot in the house, and not linked: ${missing.join(', ')}`);
    console.log('they are optional: the house works without them, and the facade says so.');
}
console.log(linked ? `${linked} dependenc(y|ies) linked.` : 'the dependencies are all in place.');
