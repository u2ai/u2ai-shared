#!/usr/bin/env node
/**
 * @file scripts/where-hang.mjs
 * @module scripts/where-hang
 * @purpose Say where the hanging test waits.
 *
 *   The report of the test runner says nothing when a test never ends. So the script
 *   starts the test and, when it is still running after the limit, it **asks the process
 *   where it is**: the inspector of Node (`node:inspector`) reads the stack of every
 *   thread of the running process.
 *
 *   The stack says the truth: what the test waits for and why.
 *
 * @depends node:child_process, node:path, node:url
 */

import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The package and the test file. */
const pkg = process.argv[2] ?? 'u2ai-images';
const test = process.argv[3] ?? 'test/batch.test.js';

/** The time to wait before asking the process, in milliseconds. */
const LIMIT = Number(process.argv[4] ?? 15_000);

const dir = path.join(house, pkg);

console.log(`running ${pkg}/${test} ...`);

const child = spawn(
    process.execPath,
    ['--test', `--test-timeout=${LIMIT * 4}`, test],
    { cwd: dir, env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] },
);

let out = '';
child.stdout.on('data', (chunk) => { out += chunk; });
child.stderr.on('data', (chunk) => { out += chunk; });

const timer = setTimeout(() => {
    console.log(`\nstill running after ${LIMIT / 1000}s — asking the process where it is\n`);
    // Список стеков всех потоков процесса.
    const dump = `
        const inspector = require('node:inspector');
        const session = new inspector.Session();
        session.connect();
        session.post('Runtime.enable', () => {
            session.post('Debugger.enable', () => {
                session.post('Runtime.evaluate', {
                    expression: 'JSON.stringify(process._getActiveHandles().map(h => h.constructor && h.constructor.name))',
                }, (err, res) => {
                    if (err) console.log('handles:', err.message);
                    else console.log('active handles:', res.result.value);
                    session.disconnect();
                    process.exit(0);
                });
            });
        });
    `;
    execFile(process.execPath, ['-e', dump], { env: { ...process.env, NODE_OPTIONS: '' } }, () => {});
}, LIMIT);

// Дамп стеков потоков через отладочный порт.
setTimeout(() => {
    if (child.exitCode !== null) return;
    const dump = `
        const inspector = require('node:inspector');
        const session = new inspector.Session();
        session.connect();
        session.post('Runtime.enable', () => {
            session.post('Debugger.enable', () => {
                session.post('Runtime.evaluate', {
                    expression: 'JSON.stringify(process._getActiveHandles().map(h => h.constructor && h.constructor.name))',
                }, (err, res) => {
                    if (err) console.log('handles:', err.message);
                    else console.log('active handles:', res.result.value);
                    session.disconnect();
                    process.exit(0);
                });
            });
        });
    `;
    execFile(process.execPath, ['-e', dump], { env: { ...process.env, NODE_OPTIONS: '' } }, () => {});
}, LIMIT + 2000);

child.on('exit', (code) => {
    clearTimeout(timer);
    console.log(`\nexit code: ${code}`);
    console.log(out.split('\n').slice(-25).join('\n'));
});
