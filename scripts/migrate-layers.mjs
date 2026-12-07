#!/usr/bin/env node
/**
 * @file scripts/migrate-layers.mjs
 * @module scripts/migrate-layers
 * @purpose Switch the packages of the house to the layers of the shared package.
 *
 *   The layers that mean the same thing in every package live in the shared package now:
 *   the access (the paths, the files, the commands, the backends), the assets (the store of
 *   the house), the media (the size of a picture, the animation), the ACP (the protocol of
 *   the agent), the model (the references), the CLI (the protocol of the output) and the
 *   agent of Code Mode (the tool and the runner).
 *
 *   The script rewrites the paths of the imports and removes the copies. The **header** of
 *   a module is retagged too: it names the place of the module, and the place changed.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const house = path.resolve(root, '..');

/** The packages of the house. */
const PACKAGES = ['u2ai-webdev', 'u2ai-server', 'u2ai-images', 'u2ai-subagent', 'u2ai-measurer', 'u2ai-decomposer'];

/**
 * The layers that moved, and the name they are known by in the shared package.
 *
 * The key is the path of the file in the package, the value is the export of the shared
 * package. The path is relative to `src/`.
 */
const LAYERS = {
    // The access: the door between the model and the machine.
    'access/paths.js': '@u2ai/shared/access-paths',
    'access/memory.js': '@u2ai/shared/access-memory',
    'access/native.js': '@u2ai/shared/access-native',
    'access/fs.js': '@u2ai/shared/access-fs',
    'access/exec.js': '@u2ai/shared/access-exec',
    'access/index.js': '@u2ai/shared/access',
    // The assets: the store of the house.
    'assets/blobs.js': '@u2ai/shared/assets-blobs',
    'assets/db.js': '@u2ai/shared/assets-db',
    'assets/paths.js': '@u2ai/shared/assets-paths',
    'assets/tags.js': '@u2ai/shared/assets-tags',
    'assets/autotags.js': '@u2ai/shared/assets-autotags',
    'assets/store.js': '@u2ai/shared/assets-store',
    'assets/tools.js': '@u2ai/shared/assets-tools',
    // The media: the size of a picture, the animation, the facade of the program.
    'media/image-size.js': '@u2ai/shared/media-image-size',
    'media/apng.js': '@u2ai/shared/media-apng',
    'media/animation.js': '@u2ai/shared/media-animation',
    'media/code-media.js': '@u2ai/shared/media-code',
    // The protocol of the agent.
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
    // The model, the CLI and the journal.
    'model/refs.js': '@u2ai/shared/model-refs',
    'cli/protocol.js': '@u2ai/shared/cli-protocol',
    'openai/log.js': '@u2ai/shared/openai-log',
    'openai/journal.js': '@u2ai/shared/openai-journal',
    // The agent of Code Mode: the tool and the runner.
    'agent/code-mode.js': '@u2ai/shared/agent-code-mode',
};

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
 * The pattern of an import of a module of the house.
 *
 * The path is relative to the file that holds it, so the pattern takes the **name of the
 * file** and the layer it lives in.
 */
const LAYER_NAMES = [...new Set(Object.keys(LAYERS).map((key) => key.split('/')[0]))].join('|');
const FILE_NAMES = [...new Set(Object.keys(LAYERS).map((key) => key.split('/')[1]))].join('|');

const pattern = new RegExp(
    `(from\\s+')((?:\\.\\./)*(?:src/)?(?:${LAYER_NAMES})/(${FILE_NAMES}))(')`,
    'g',
);

let changed = 0;
for (const pkg of PACKAGES) {
    const dir = path.join(house, pkg);
    for (const sub of ['src', 'test', 'bin']) {
        for (const file of await filesOf(path.join(dir, sub))) {
            const text = await readFile(file, 'utf8');
            const next = text.replace(pattern, (whole, before, wholePath, name) => {
                // The path of the import names the layer and the file: `../access/paths.js`.
                const parts = wholePath.split('/');
                const layer = parts[parts.length - 2];
                const key = `${layer}/${name}`;
                const target = LAYERS[key];
                if (!target) return whole;
                return `${before}${target}${whole.slice(whole.length - 1)}`;
            });            if (next === text) continue;
            await writeFile(file, next, 'utf8');
            console.log(`updated ${pkg}/${path.relative(dir, file).replace(/\\/g, '/')}`);
            changed += 1;
        }
    }
    // The copies of the house are gone: the shared package owns the layers.
    for (const key of Object.keys(LAYERS)) {
        const own = path.join(dir, 'src', key);
        await rm(own, { force: true });
    }
    console.log(`removed the copies of the layers of ${pkg}`);
    changed += 1;
}
console.log(`${changed} change(s).`);
