/**
 * @file src/media/tools.js
 * @module media/tools
 * @purpose The tools of the media layer: the size of a picture and the animation of it.
 *
 *   Модуль `media/image-size.js` читает файлы и отвечает числами. Этот модуль — то, что
 *   видит агент: он проверяет пути по правилам доступа и отвечает так, как отвечает
 *   любой другой инструмент дома.
 *
 *   Правило одно: **путь модели никогда не берётся на веру**. Он разрешается внутри
 *   рабочей директории, и путь, который уходит наружу, отклоняется.
 *
 * @depends node:path, media/image-size, access/paths
 * @usedBy agent/tools, commands/info
 * @exports mediaTools, mediaSize
 * @ai.tags media, tools, size
 * @ai.hint io
 */

import path from 'node:path';
import { resolveInside } from '../fs/paths.js';
import { formatSize, pictureSizes } from './image-size.js';

/**
 * The size of the pictures of the project, by their paths.
 *
 * @param {{ root?: string, paths?: string[] }} request
 * @returns {Promise<{ ok: boolean, sizes: object[], text: string, error: string|null }>}
 * @exports
 * @ai.hint io
 */
export async function mediaSize({ root = process.cwd(), paths = [] } = {}) {
    const wanted = (Array.isArray(paths) ? paths : [])
        .map((item) => String(item ?? '').trim())
        .filter(Boolean);
    if (!wanted.length) {
        return { ok: false, sizes: [], text: '', error: 'The paths of the pictures are needed.' };
    }
    // Каждый путь проверяется отдельно: один путь наружу не должен ронять остальные.
    const inside = [];
    const refused = [];
    for (const item of wanted) {
        try {
            const { rel } = await resolveInside(root, item, { allowRoot: false });
            inside.push(rel);
        } catch (error) {
            refused.push(`${item}: ${error?.message ?? error}`);
        }
    }
    const sizes = inside.length ? await pictureSizes(root, inside) : [];
    const lines = sizes.map((size) => formatSize(size));
    for (const note of refused) lines.push(note);
    return {
        ok: sizes.length > 0,
        sizes: [...sizes, ...refused.map((note) => ({
            path: note.split(':')[0] ?? '', mime: null, width: null, height: null, viewBox: null,
            ratio: null, bytes: null, frames: 0, delays: [], loop: null, duration: 0,
            error: note.split(':').slice(1).join(':').trim(),
        }))],
        text: lines.join('\n'),
        error: inside.length ? null : 'Every path was refused.',
    };
}

/**
 * The tools of the media layer, by name.
 *
 * @param {{ root?: string, cwd?: string }} [options]
 * @returns {Record<string, (args: object) => Promise<object>>}
 * @exports
 * @ai.hint io
 */
export function mediaTools({ root = process.cwd(), cwd = null } = {}) {
    const base = cwd ?? root;
    return {
        /**
         * The size of the pictures, read from their own bytes.
         *
         * @param {{ paths?: string[] }} args
         * @returns {Promise<object>}
         */
        async image_size(args = {}) {
            const answer = await mediaSize({ root: base, paths: args.paths ?? [] });
            if (!answer.ok && !answer.text) {
                throw new Error(answer.error ?? 'The size of the pictures is not read.');
            }
            return { sizes: answer.sizes, text: answer.text };
        },
    };
}

/**
 * The path of a picture, as the project sees it.
 *
 * @param {string} root
 * @param {string} file
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function mediaRel(root, file) {
    return path.relative(
        root,
        path.isAbsolute(String(file ?? '')) ? String(file) : path.resolve(root, String(file ?? '')),
    ).split(path.sep).join('/');
}
