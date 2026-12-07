#!/usr/bin/env node
/**
 * @file scripts/retag-layers.mjs
 * @module scripts/retag-layers
 * @purpose Rewrite the `@file` and the `@module` of the layers that moved.
 *
 *   The header of a module names its own place, and the place changed: the layers of the
 *   house now live in the shared package, under their own names.
 *
 * @depends node:fs/promises, node:path, node:url
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The new place of every layer that moved. */
const PLACES = {
    'src/fs/paths.js': 'src/fs/paths.js',
    'src/fs/fs.js': 'src/fs/fs.js',
    'src/fs/exec.js': 'src/fs/exec.js',
    'src/fs/native.js': 'src/fs/native.js',
    'src/fs/memory.js': 'src/fs/memory.js',
    'src/fs/index.js': 'src/fs/index.js',
    'src/assets/blobs.js': 'src/assets/blobs.js',
    'src/assets/db.js': 'src/assets/db.js',
    'src/assets/paths.js': 'src/assets/paths.js',
    'src/assets/tags.js': 'src/assets/tags.js',
    'src/assets/autotags.js': 'src/assets/autotags.js',
    'src/assets/store.js': 'src/assets/store.js',
    'src/assets/tools.js': 'src/assets/tools.js',
    'src/media/image-size.js': 'src/media/image-size.js',
    'src/media/apng.js': 'src/media/apng.js',
    'src/media/animation.js': 'src/media/animation.js',
    'src/media/code-media.js': 'src/media/code-media.js',
    'src/acp/house.js': 'src/acp/house.js',
    'src/acp/paths.js': 'src/acp/paths.js',
    'src/acp/session.js': 'src/acp/session.js',
    'src/acp/protocol.js': 'src/acp/protocol.js',
    'src/acp/profile.js': 'src/acp/profile.js',
    'src/acp/permissions.js': 'src/acp/permissions.js',
    'src/acp/proxy.js': 'src/acp/proxy.js',
    'src/acp/server.js': 'src/acp/server.js',
    'src/acp/stdio.js': 'src/acp/stdio.js',
    'src/acp/subagent.js': 'src/acp/subagent.js',
    'src/acp/terminal.js': 'src/acp/terminal.js',
    'src/acp/tools.js': 'src/acp/tools.js',
    'src/acp/turn.js': 'src/acp/turn.js',
    'src/cli/protocol.js': 'src/cli/protocol.js',
    'src/model/refs.js': 'src/model/refs.js',
    'src/openai/log.js': 'src/openai/log.js',
    'src/openai/journal.js': 'src/openai/journal.js',
    'src/code/agent-code-mode.js': 'src/code/agent-code-mode.js',
};

let changed = 0;
for (const [rel, place] of Object.entries(PLACES)) {
    const file = path.join(root, rel);
    let text = await readFile(file, 'utf8');
    const before = text;
    text = text.replace(/^ \* @file .*$/m, ` * @file ${place}`);
    const module = place.replace(/^src\//, '').replace(/\.js$/, '');
    text = text.replace(/^ \* @module .*$/m, ` * @module ${module}`);
    if (text === before) continue;
    await writeFile(file, text, 'utf8');
    console.log(`retagged ${rel}`);
    changed += 1;
}
console.log(changed ? `${changed} file(s) retagged.` : 'the headers are up to date.');
