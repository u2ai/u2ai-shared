#!/usr/bin/env node
/**
 * @file bin/ai-code-mode-worker.js
 * @module bin/ai-code-mode-worker
 * @purpose The sandbox of Code Mode: the worker that runs the program of the model.
 *
 *   The program runs in a realm of `node:vm` inside this thread. The thread is a crash
 *   domain of its own: a program that hangs in an endless loop is stopped by the parent
 *   with `terminate()`, and the parent lives.
 *
 *   The calls of the tools travel back to the parent: the sandbox never runs a tool
 *   itself, and it never touches a file by itself.
 *
 *   **This is the sandbox of the shared package.** Every package of the house may use
 *   it as it is — and a package that wants its own sandbox (its own name for the file,
 *   its own rights) says so explicitly: the `entry` option of `runCodeModeWorker()`.
 *
 * @depends code/code-mode
 * @usedBy code/code-mode, package bin
 * @ai.tags house, code-mode, sandbox, worker
 * @ai.hint io
 */
import { parentPort } from 'node:worker_threads';
import { codeModeMain } from '../src/code/code-mode.js';

await codeModeMain({ port: parentPort });
