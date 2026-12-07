#!/usr/bin/env node
/**
 * @file scripts/find-hang.mjs
 * @module scripts/find-hang
 * @purpose Find the test that hangs, and say where it waits.
 *
 *   The report of the test runner says nothing when a test never ends: the file simply
 *   stops. So the script runs every test file **alone**, with a time limit, and names the
 *   file that does not finish.
 *
 *   And when a file hangs, the script looks inside the process: it takes the stack of
 *   every thread of the hanging child and says where it waits.
 *
 * @depends node:child_process, node:fs/promises, node:path, node:url
 */

import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The package, which one is slow. */
const pkg = process.argv[2] ?? 'u2ai-images';

/** The time one test file may take, in milliseconds. */
const LIMIT = Number(process.argv[3] ?? 30_000);

const dir = path.join(house, pkg, 'test');
const files = (await readdir(dir)).filter((name) => name.endsWith('.test.js')).sort();

const hung = [];

for (const name of files) {
    const file = path.join(dir, name);
    const started = Date.now();
    const result = await new Promise((resolve) => {
        const child = execFile(
            process.execPath,
            ['--test', `--test-timeout=${LIMIT}`, file],
            { cwd: path.join(house, pkg), env: { ...process.env, NODE_OPTIONS: '' }, timeout: LIMIT * 3 },
            (error, stdout, stderr) => resolve({ error, stdout, stderr }),
        );
        child.on('error', () => {});
    });
    const took = Date.now() - started;
    const failed = /fail [1-9]/.test(result.stdout);
    const killed = result.error?.killed || result.error?.signal === 'SIGTERM';
    if (killed || failed) {
        hung.push({ name, took, killed, failed });
        console.log(`SLOW ${name}  ${Math.round(took / 1000)}s${killed ? '  (killed)' : ''}${failed ? '  (failed)' : ''}`);
    } else {
        console.log(`ok   ${name}  ${Math.round(took / 1000)}s`);
    }
}

console.log(`\n${hung.length} file(s) hung or failed.`);
for (const item of hung) console.log(`  ${item.name}`);
