/**
 * @file src/index.js
 * @module index
 * @purpose Barrel re-export: everything the packages of the house take from the shared package.
 *
 *   The shared package is the **common base of the house**. It holds what every package
 *   of the house needs and nobody owns alone:
 *
 *   - **Code Mode** — the sandbox where a program of the model runs (`code/`): the spec,
 *     the bridge of the tools, the libraries, the cache of the programs, the repair of a
 *     failed program, the virtual file system.
 *   - **The memory of the house** — the shared block between a parent and a worker, the
 *     frames of the protocol, the transport of the worker (`memory/`).
 *   - **The file systems** — the RAM-FS, the shared byte cache, the block of memory
 *     (`fs/`).
 *   - **The formats** — the parser of the house: JSON, JSON5, JSON6, JSOX, TOON, YAML
 *     (`formats/`).
 *   - **The catalogue of the tools** — the tools that mean the same in every package
 *     (`tools/`).
 *   - **The law of the house** — where a run puts what it makes (`house/`).
 *   - **The rule of the data URLs** — how a picture or a document reaches the model
 *     (`media/`).
 *
 *   The packages of the house import it as a dependency — `@u2ai/shared/code-mode`,
 *   `@u2ai/shared/protocol`, — and the barrel here is for the code that wants the whole
 *   house at once.
 *
 * @depends none
 * @usedBy external
 * @exports see below
 * @ai.tags shared, house, barrel
 * @ai.hint keep
 */

export * from './code/code-mode.js';
export * from './code/code-libraries.js';
export * from './code/code-cache.js';
export * from './code/code-repair.js';
export * from './code/code-span.js';
export * from './code/code-math.js';
export * from './code/code-pixels.js';
export * from './code/code-colors.js';
export * from './code/code-formats.js';
export * from './code/code-vfs.js';

export * from './memory/shared.js';
export * from './memory/protocol.js';
export * from './memory/worker.js';

export * from './fs/ramdisk.js';
export * from './fs/facility.js';

export * from './formats/formats.js';
export * from './formats/model-format.js';

export * from './tools/catalog.js';
export * from './house/house.js';
export * from './media/data-urls.js';
export * from './media/vision.js';
export * from './utils/child-log.js';
export * from './model/profiles.js';
