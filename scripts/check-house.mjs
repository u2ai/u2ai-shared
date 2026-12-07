#!/usr/bin/env node
/**
 * @file scripts/check-house.mjs
 * @module scripts/check-house
 * @purpose Run the tests of every package of the house and count what passed.
 *
 *   The house is many packages, and the change of one of them touches the others. So the
 *   check runs the tests of every package and says how many passed in each.
 *
 * @depends node:child_process, node:path, node:url
 */

import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house. */
const PACKAGES = ['u2ai-webdev', 'u2ai-server', 'u2ai-images', 'u2ai-subagent', 'u2ai-measurer', 'u2ai-decomposer'];

/**
 * Run the tests of one package and read the counters of the report.
 * @param {string} pkg
 * @returns {Promise<{ tests: number, pass: number, fail: number, skipped: number }>}
 */
async function testsOf(pkg) {
    const dir = path.join(house, pkg);
    const args = ['--test', '--test-timeout=60000'];
    // The guard of the webdev keeps the tests offline; the other packages have none.
    const guard = path.join(dir, 'test', 'offline-guard.js');
    const { existsSync } = await import('node:fs');
    if (existsSync(guard)) args.push('--import', './test/offline-guard.js');
    args.push('test/*.test.js');
    const out = await new Promise((resolve) => {
        execFile(process.execPath, args, { cwd: dir, env: { ...process.env, NODE_OPTIONS: '' } }, (error, stdout, stderr) => {
            resolve(`${stdout}\n${stderr}`);
        });
    });
    const count = (key) => {
        const match = out.match(new RegExp(`^ℹ ${key} (\\d+)`, 'm'));
        return match ? Number(match[1]) : 0;
    };
    return { tests: count('tests'), pass: count('pass'), fail: count('fail'), skipped: count('skipped') };
}

let total = 0;
let failed = 0;
for (const pkg of PACKAGES) {
    const result = await testsOf(pkg);
    total += result.tests;
    failed += result.fail;
    const mark = result.fail ? 'FAIL' : ' ok ';
    console.log(`${mark} ${pkg.padEnd(16)} ${result.pass}/${result.tests} passed${result.skipped ? `, ${result.skipped} skipped` : ''}`);
}
console.log(failed ? `\n${failed} test(s) failed of ${total}.` : `\nall ${total} tests of the house pass.`);
process.exit(failed ? 1 : 0);
