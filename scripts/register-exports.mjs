#!/usr/bin/env node
/**
 * @file scripts/register-exports.mjs
 * @module scripts/register-exports
 * @purpose Register every module of the shared package in its manifest.
 *
 *   The manifest is the face of the package: it says what the package exports and where.
 *   A module that is not named there cannot be imported by name — and a package that
 *   imports it by the path under the package root breaks.
 *
 *   The script walks the tree of `src/` and names every module, so the manifest and the
 *   tree never come apart. The name of the entry is the path of the module without the
 *   `src/` and without the `.js`, and the dots of the path become dashes.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
 * The names the packages of the house already use.
 *
 * The name of an entry is derived from the path of its module, but the house has been
 * calling some of them by another name for a long time — and the name a package uses is
 * the name the house knows. So the old names are kept as aliases, and both work.
 */
const ALIASES = {
    './code-mode': './src/code/code-mode.js',
    './code-libraries': './src/code/code-libraries.js',
    './code-cache': './src/code/code-cache.js',
    './code-repair': './src/code/code-repair.js',
    './code-span': './src/code/code-span.js',
    './code-math': './src/code/code-math.js',
    './code-pixels': './src/code/code-pixels.js',
    './code-colors': './src/code/code-colors.js',
    './code-formats': './src/code/code-formats.js',
    './code-vfs': './src/code/code-vfs.js',
    './code-check': './src/code/code-check.js',
    './agent-code-mode': './src/code/agent-code-mode.js',
    './agent-paths': './src/fs/agent-paths.js',
    './agent-paths-words': './src/fs/agent-paths-words.js',
    './shared': './src/memory/shared.js',
    './protocol': './src/memory/protocol.js',
    './worker': './src/memory/worker.js',
    './ramdisk': './src/fs/ramdisk.js',
    './facility': './src/fs/facility.js',
    './formats': './src/formats/formats.js',
    './model-format': './src/formats/model-format.js',
    './tools': './src/tools/catalog.js',
    './house': './src/house/house.js',
    './data-urls': './src/media/data-urls.js',
    './vision': './src/media/vision.js',
    './child-log': './src/utils/child-log.js',
    './model': './src/model/profiles.js',
    './access': './src/fs/index.js',
    './access-paths': './src/fs/paths.js',
    './access-fs': './src/fs/fs.js',
    './access-exec': './src/fs/exec.js',
    './access-native': './src/fs/native.js',
    './access-memory': './src/fs/memory.js',
    './access-remote': './src/remote/index.js',
    './remote': './src/remote/index.js',
    './access-realpath': './src/fs/realpath.js',
    // The names the packages of the house import: the entry of the manifest and the name
    // of the file are not the same for them.
    './mcp': './src/mcp/client.js',
    './openai-decisions': './src/openai/decision.js',
    './assets-tools': './src/assets/tools.js',
    './assets-store': './src/assets/store.js',
    './assets-blobs': './src/assets/blobs.js',
    './assets-db': './src/assets/db.js',
    './assets-paths': './src/assets/paths.js',
    './assets-tags': './src/assets/tags.js',
    './assets-autotags': './src/assets/autotags.js',
    './media-image-size': './src/media/image-size.js',
    './media-apng': './src/media/apng.js',
    './media-animation': './src/media/animation.js',
    './media-code': './src/media/code-media.js',
    './media-tools': './src/media/tools.js',
    './acp-house': './src/acp/house.js',
    './acp-paths': './src/acp/paths.js',
    './acp-session': './src/acp/session.js',
    './acp-protocol': './src/acp/protocol.js',
    './acp-profile': './src/acp/profile.js',
    './acp-permissions': './src/acp/permissions.js',
    './acp-proxy': './src/acp/proxy.js',
    './acp-server': './src/acp/server.js',
    './acp-stdio': './src/acp/stdio.js',
    './acp-subagent': './src/acp/subagent.js',
    './acp-terminal': './src/acp/terminal.js',
    './acp-tools': './src/acp/tools.js',
    './acp-turn': './src/acp/turn.js',
    './cli-protocol': './src/cli/protocol.js',
    './cli-stdio': './src/cli/stdio.js',
    './cli-input-state': './src/cli/input-state.js',
    './config-merge': './src/config/merge.js',
    './model-refs': './src/model/refs.js',
    './openai-log': './src/openai/log.js',
    './openai-journal': './src/openai/journal.js',
    './openai-chat': './src/openai/chat.js',
    './openai-completions': './src/openai/completions.js',
    './openai-http': './src/openai/http.js',
    './openai-sse': './src/openai/sse.js',
    './tui-app': './src/tui/app.js',
    './tui-render': './src/tui/render.js',
    './tui-state': './src/tui/state.js',
    './tui-worker': './src/tui/worker-client.js',
};

const manifestPath = path.join(root, 'package.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

const exports = {
    '.': './src/index.js',
    './package.json': './package.json',
    ...ALIASES,
};

for (const file of await filesOf(path.join(root, 'src'))) {
    const rel = path.relative(path.join(root, 'src'), file).replace(/\\/g, '/');
    // The barrel is the entry of the package, and it is already named.
    if (rel === 'index.js') continue;
    // The name of the entry is the path of the module without the `src/` and without the
    // `.js`, and the dots of the path become dashes.
    let name = rel.replace(/\.js$/, '').split('/').join('-');
    // The last part of the name often repeats the layer: `media/code-media.js` is the
    // code of the media, and `media/code.js` says it better.
    const parts = name.split('-');
    const layer = parts[0];
    const last = parts[parts.length - 1];
    if (parts.length > 1 && (last === layer || last === `${layer}client`)) {
        name = parts.slice(0, -1).join('-');
    }
    exports[`./${name}`] = `./src/${rel}`;
}

// The order of the names is the order of the layers, and it is stable.
const ordered = {};
for (const key of Object.keys(exports).sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b)))) {
    ordered[key] = exports[key];
}
manifest.exports = ordered;

await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`${Object.keys(ordered).length} entries registered.`);
