/**
 * @file src/config/parse.js
 * @module config/parse
 * @purpose Read the text of a config file as lossless loose JSON.
 *
 *   The config of the house is JSON5 first (lossless-json5); when the text uses the
 *   extra JSON6 spellings (backticks, binary/octal numbers, numeric separators, sparse
 *   arrays, `undefined`) the same number strategy is applied through lossless-json6.
 *   A text that neither parser accepts reports the JSON5 error, so the old diagnostics
 *   stay stable for an ordinary broken config.
 * @depends formats/formats
 * @exports parseConfigText
 * @ai.tags config, parse, lossless
 * @ai.hint pure
 */

import { parseJson5, parseJson6 } from '../formats/formats.js';

/**
 * Parse a config file as lossless JSON5, falling back to lossless JSON6 syntax.
 * @param {string} text the text of the config
 * @returns {unknown}
 * @exports
 * @ai.hint pure
 */
export function parseConfigText(text) {
    try {
        return parseJson5(text);
    } catch (error) {
        try {
            return parseJson6(text);
        } catch {
            throw error;
        }
    }
}
