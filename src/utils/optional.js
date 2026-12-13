/**
 * @file src/utils/optional.js
 * @module utils/optional
 * @purpose Load an optional library that lives in the package which uses the shared one.
 *
 *   The packages of the house take the shared package as a **junction** in their
 *   `node_modules`, and Node.js resolves a module to its real path. So a bare specifier
 *   imported by the shared package is looked up from the directory of the shared package
 *   and upwards — and the `node_modules` of the package that asked is never seen.
 *
 *   For the libraries the shared package declares this is right: one copy for the whole
 *   house. For a library that only one package needs (`upng-js` for the APNG of the
 *   images, `@napi-rs/webcodecs` for the decoder of the frames) it is a hole: the library
 *   is installed, the package that needs it sees it, and the shared module answers
 *   «it is not installed».
 *
 *   This loader closes the hole: the library is looked up next to the shared package
 *   first, then in the working directory of the process and next to its entry — the two
 *   places a package of the house runs from.
 *
 * @depends node:module, node:path, node:url
 * @usedBy media/apng, media/code-media
 * @exports loadOptional, optionalBases
 * @ai.tags optional, dependency, resolve, house
 * @ai.hint io
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The directories a library of the calling package may lie in.
 * @returns {string[]}
 * @exports
 * @ai.hint pure
 */
export function optionalBases() {
    const out = [];
    const cwd = process.cwd();
    if (cwd) out.push(cwd);
    const entry = process.argv?.[1];
    if (typeof entry === 'string' && entry) out.push(path.dirname(path.resolve(entry)));
    return [...new Set(out)];
}

/**
 * Load an optional library, or `null` when it is not there.
 *
 * @param {string} name the bare name of the library (`upng-js`, `@napi-rs/webcodecs`)
 * @returns {Promise<object|null>} the module namespace, or `null`
 * @exports
 * @ai.hint io
 */
export async function loadOptional(name) {
    try {
        return await import(name);
    } catch {
        // It is not next to the shared package: the package that asked may have it.
    }
    for (const base of optionalBases()) {
        const parent = pathToFileURL(path.join(base, 'package.json')).href;
        // The resolution of CommonJS walks up the `node_modules` of the base and honours
        // the `exports` of the package.
        try {
            const require = createRequire(path.join(base, 'package.json'));
            return await import(pathToFileURL(require.resolve(name)).href);
        } catch {
            // The next way.
        }
        // The resolution of ESM, for a package that CommonJS does not see.
        try {
            return await import(import.meta.resolve(name, parent));
        } catch {
            // The next base.
        }
    }
    return null;
}
