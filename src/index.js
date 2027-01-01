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
 *     (`fs/`), and the remote machines over SSH (`remote/`).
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
export * from './code/code-check.js';
export * from './code/agent-code-mode.js';

export * from './memory/shared.js';
export * from './memory/protocol.js';
export * from './memory/worker.js';

export * from './fs/ramdisk.js';
export * from './fs/flatfs.js';
export * from './fs/file-state.js';
export * from './fs/facility.js';
export * from './fs/paths.js';
export * from './fs/realpath.js';
export * from './fs/fs.js';
export * from './fs/exec.js';
export * from './fs/native.js';
export * from './fs/memory.js';
export * from './fs/index.js';

export * from './remote/index.js';

export * from './formats/formats.js';
export * from './formats/model-format.js';

export * from './tools/catalog.js';
export * from './house/house.js';
export * from './media/jxl.js';
export * from './media/data-urls.js';
export * from './media/vision.js';
export * from './media/image-size.js';
export * from './media/apng.js';
export * from './media/animation.js';
export * from './media/browser-recording.js';
export * from './media/code-media.js';
export * from './media/media-review.js';
export * from './media/tools.js';
export * from './utils/child-log.js';
export * from './utils/optional.js';
export * from './utils/smartcrop.js';
export * from './model/profiles.js';
export * from './model/refs.js';

export * from './assets/tools.js';
export * from './assets/store.js';
export * from './assets/blobs.js';
export * from './assets/db.js';
export * from './assets/paths.js';
export * from './assets/tags.js';
export * from './assets/autotags.js';

export * from './acp/house.js';
export * from './acp/paths.js';
export * from './acp/session.js';
export * from './acp/protocol.js';
export * from './acp/profile.js';
export * from './acp/permissions.js';
export * from './acp/proxy.js';
export * from './acp/server.js';
export * from './acp/stdio.js';
export * from './acp/subagent.js';
export * from './acp/terminal.js';
export * from './acp/tools.js';
export * from './acp/turn.js';

export * from './cli/protocol.js';
export * from './cli/stdio.js';
export * from './cli/input-state.js';
export * from './config/merge.js';
export * from './openai/chat.js';
export * from './openai/http.js';
export * from './openai/sse.js';
export * from './openai/log.js';
export * from './openai/journal.js';
export * from './openai/errors.js';
export * from './openai/responses.js';
export * from './openai/fallback.js';
export * from './openai/decision.js';
export * from './tui/app.js';
export * from './tui/render.js';
export * from './tui/state.js';
export * from './tui/worker-client.js';
