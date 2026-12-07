#!/usr/bin/env node
/**
 * @file scripts/fix-imports.mjs
 * @module scripts/fix-imports
 * @purpose Rewrite the imports of the layers of the shared package — and only that.
 *
 *   The layers of the house moved into the shared package, and the packages import them
 *   from there. The imports live in **four forms**, and all four have to move:
 *
 *   - the path of the layer: `../access/paths.js`, `../src/access/paths.js` and
 *     `./model/refs.js` (the last one is from the root of `src/`);
 *   - the name of the file next to the importer: `./log.js` in `openai/`;
 *   - the **dynamic** import: `await import('./tools.js')` — it names the file just as
 *     the static import does, and it fails at the moment the code runs, not at the moment
 *     it is read;
 *   - the import of the shell of the house: `./app.js`, `./render.js` and `./state.js` in
 *     `tui/`.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house. */
const PACKAGES = ['u2ai-webdev', 'u2ai-server', 'u2ai-images', 'u2ai-subagent', 'u2ai-measurer', 'u2ai-decomposer'];

/** The layers that moved, and the name they are known by in the shared package. */
const LAYERS = {
    'access/paths.js': '@u2ai/shared/access-paths',
    'access/memory.js': '@u2ai/shared/access-memory',
    'access/native.js': '@u2ai/shared/access-native',
    'access/fs.js': '@u2ai/shared/access-fs',
    'access/exec.js': '@u2ai/shared/access-exec',
    'access/index.js': '@u2ai/shared/access',
    'assets/blobs.js': '@u2ai/shared/assets-blobs',
    'assets/db.js': '@u2ai/shared/assets-db',
    'assets/paths.js': '@u2ai/shared/assets-paths',
    'assets/tags.js': '@u2ai/shared/assets-tags',
    'assets/autotags.js': '@u2ai/shared/assets-autotags',
    'assets/store.js': '@u2ai/shared/assets-store',
    'assets/tools.js': '@u2ai/shared/assets-tools',
    'media/image-size.js': '@u2ai/shared/media-image-size',
    'media/apng.js': '@u2ai/shared/media-apng',
    'media/animation.js': '@u2ai/shared/media-animation',
    'media/code-media.js': '@u2ai/shared/media-code',
    'acp/house.js': '@u2ai/shared/acp-house',
    'acp/paths.js': '@u2ai/shared/acp-paths',
    'acp/session.js': '@u2ai/shared/acp-session',
    'acp/protocol.js': '@u2ai/shared/acp-protocol',
    'acp/profile.js': '@u2ai/shared/acp-profile',
    'acp/permissions.js': '@u2ai/shared/acp-permissions',
    'acp/proxy.js': '@u2ai/shared/acp-proxy',
    'acp/server.js': '@u2ai/shared/acp-server',
    'acp/stdio.js': '@u2ai/shared/acp-stdio',
    'acp/subagent.js': '@u2ai/shared/acp-subagent',
    'acp/terminal.js': '@u2ai/shared/acp-terminal',
    'acp/tools.js': '@u2ai/shared/acp-tools',
    'acp/turn.js': '@u2ai/shared/acp-turn',
    'model/refs.js': '@u2ai/shared/model-refs',
    'cli/protocol.js': '@u2ai/shared/cli-protocol',
    'cli/stdio.js': '@u2ai/shared/cli-stdio',
    'cli/input-state.js': '@u2ai/shared/cli-input-state',
    'config/merge.js': '@u2ai/shared/config-merge',
    'openai/log.js': '@u2ai/shared/openai-log',
    'openai/journal.js': '@u2ai/shared/openai-journal',
    'openai/chat.js': '@u2ai/shared/openai-chat',
    'openai/completions.js': '@u2ai/shared/openai-completions',
    'openai/http.js': '@u2ai/shared/openai-http',
    'openai/sse.js': '@u2ai/shared/openai-sse',
    'agent/code-mode.js': '@u2ai/shared/agent-code-mode',
    'agent/code-repair.js': '@u2ai/shared/code-repair',
    'tui/app.js': '@u2ai/shared/tui-app',
    'tui/render.js': '@u2ai/shared/tui-render',
    'tui/state.js': '@u2ai/shared/tui-state',
};

/**
 * The layers the package keeps for itself.
 *
 * The sub-agent does not open the files of the project by itself: it works on the
 * primitives of its own `access/fs.js`, and the API of that module is not the API of the
 * access of the house. So the layer `access/fs.js` is not its own — everything else is.
 *
 * The **server** keeps its own layer of the API: its `openai/http.js` knows more than the
 * transport of the house — the normalization of the base URL, the headers, the delay of
 * the retry, the error of the API — and its `openai/chat.js` knows the fields the gateway
 * refuses. So the layer `openai/` is not the server's — everything else is.
 */
const KEEPS = new Map([
    ['u2ai-subagent', new Set(['access/fs.js'])],
    ['u2ai-server', new Set([
        'openai/chat.js',
        'openai/completions.js',
        'openai/http.js',
        'openai/sse.js',
    ])],
]);

const LAYER_NAMES = [...new Set(Object.keys(LAYERS).map((key) => key.split('/')[0]))].join('|');
const FILE_NAMES = [...new Set(Object.keys(LAYERS).map((key) => key.split('/')[1]))].join('|');

/**
 * The pattern of an import of a layer of the house, by the path.
 *
 * The path is `./layer/file.js` or `../layer/file.js` — with `src/` in the middle for the
 * tests. The layer and the name of the file are captured apart: the layer says what the
 * module is, and the name says which one.
 */
const pattern = new RegExp(
    `(from\\s+')((?:\\.\\./)*(?:src/)?|(?:\\.\\/))(${LAYER_NAMES})/(${FILE_NAMES})(')`,
    'g',
);

/** The pattern of a dynamic import of a layer of the house, by the path. */
const dynamic = new RegExp(
    `(import\\(\\s*')((?:\\.\\./)*(?:src/)?|(?:\\.\\/))(${LAYER_NAMES})/(${FILE_NAMES})(')`,
    'g',
);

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

let changed = 0;
for (const pkg of PACKAGES) {
    const dir = path.join(house, pkg);
    for (const sub of ['src', 'test', 'bin']) {
        for (const file of await filesOf(path.join(dir, sub))) {
            const text = await readFile(file, 'utf8');
            // The layer of the importer: the directory it lives in, without `src/`. A
            // module in the root of `src/` has no layer of its own — its neighbours are
            // one step down.
            const rel = path.relative(dir, file).replace(/\\/g, '/');
            const segments = rel.split('/');
            const layer = segments.length > 2 ? segments[segments.length - 2] : '';
            // The layers the package keeps for itself do not move.
            const keeps = KEEPS.get(pkg) ?? new Set();
            const moves = (key) => !keeps.has(key);
            let next = text.replace(pattern, (whole, before, wholePath, layerName, name) => {
                const key = `${layerName}/${name}`;
                const target = LAYERS[key];
                if (!target || !moves(key)) return whole;
                return `${before}${target}${whole.slice(whole.length - 1)}`;
            });
            // The name of the file next to the importer: `./log.js` in `openai/`.
            for (const [key, target] of Object.entries(LAYERS)) {
                if (!key.startsWith(`${layer}/`) || !moves(key)) continue;
                const name = key.split('/')[1];
                next = next.replace(
                    new RegExp(`(from\\s+')(\\./${name.replace(/\./g, '\\.')})(')`, 'g'),
                    `$1${target}$3`,
                );
                next = next.replace(
                    new RegExp(`(import\\(\\s*')(\\./${name.replace(/\./g, '\\.')})(')`, 'g'),
                    `$1${target}$3`,
                );
            }
            // The dynamic imports of the layer by the path.
            next = next.replace(dynamic, (whole, before, wholePath, layerName, name) => {
                const key = `${layerName}/${name}`;
                const target = LAYERS[key];
                if (!target || !moves(key)) return whole;
                return `${before}${target}${whole.slice(whole.length - 1)}`;
            });
            if (next === text) continue;
            await writeFile(file, next, 'utf8');
            console.log(`updated ${pkg}/${rel}`);
            changed += 1;
        }
    }
}
console.log(changed ? `${changed} file(s) updated.` : 'the imports are up to date.');
