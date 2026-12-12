/**
 * @file src/remote/quote.js
 * @module remote/quote
 * @purpose One word of a command line, quoted the way the shell of POSIX quotes it.
 *
 *   An exec channel of SSH runs a command line in the shell of the login, and the model
 *   writes the arguments — a path with a space, a text with a quote, a `;` in a name. The
 *   word is therefore wrapped in single quotes, where the shell takes everything as it
 *   is, and a single quote inside it is closed, escaped and opened again (`'\''`).
 *
 *   A word that holds nothing but the safe characters is left alone: a command line the
 *   user reads should look like the command he would write himself.
 *
 * @depends none
 * @usedBy remote/exec, remote/mount
 * @exports quoteShell
 * @ai.tags ssh, shell, quote, remote
 * @ai.hint pure
 */

/** The characters a shell of POSIX takes as they are. */
const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quote one word for the shell of POSIX.
 * @param {unknown} value
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function quoteShell(value) {
    const text = String(value ?? '');
    if (text === '') return "''";
    if (SAFE.test(text)) return text;
    return `'${text.replace(/'/g, `'\\''`)}'`;
}
