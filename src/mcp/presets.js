/**
 * @file src/mcp/presets.js
 * @module mcp/presets
 * @purpose The ready-made servers of MCP: WordPress, Figma, the browser, the files, GitHub.
 *
 *   A server of MCP is an entry of a list: a program with its arguments and its
 *   environment, or an address with a token and the headers. The entry of a known server
 *   is the same in every package of the house, so it lives here — and a package asks for
 *   the preset and fills the fields the user answered.
 *
 *   A preset never invents a secret: the fields a server needs (the address of the site,
 *   the token, the folder) are asked for, and the entry is built from the answers.
 *
 * @depends none
 * @usedBy cli of the server, the extension, the configs of the packages
 * @exports MCP_PRESETS, mcpPreset, presetServer
 * @ai.tags mcp, presets, wordpress, figma
 * @ai.hint pure
 */

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The ready-made servers of MCP.
 *
 * `fields` are the things a preset cannot know: the address of the site, the token, the
 * folder. `into` says where an answer goes: `env` (a variable of the environment), `arg`
 * (an argument of the program), `url` (the address of the server), `token` (the bearer
 * token), `header` (a header of the request).
 *
 * @type {ReadonlyArray<{ id: string, title: string, description: string,
 *   server: object, fields: ReadonlyArray<object> }>}
 * @exports
 * @ai.hint pure
 */
export const MCP_PRESETS = Object.freeze([
    Object.freeze({
        id: 'wordpress-remote',
        title: 'WordPress — the official adapter',
        description: 'The proxy of Automattic against a site over the network. The agent reads and writes the posts, the pages and the settings of the site.',
        server: Object.freeze({ name: 'wordpress-remote', command: 'npx', args: Object.freeze(['-y', '@automattic/mcp-wordpress-remote']) }),
        fields: Object.freeze([
            Object.freeze({ key: 'WP_API_URL', into: 'env', label: 'The address of the site', placeholder: 'https://your-site.com' }),
            Object.freeze({ key: 'WP_API_USERNAME', into: 'env', label: 'The user of the administrator' }),
            Object.freeze({ key: 'WP_API_PASSWORD', into: 'env', label: 'The application password', secret: true }),
        ]),
    }),
    Object.freeze({
        id: 'wordpress-local',
        title: 'WordPress — the site on this machine',
        description: 'The same proxy of Automattic against a WordPress that runs on the machine.',
        server: Object.freeze({ name: 'wordpress-local', command: 'npx', args: Object.freeze(['-y', '@automattic/mcp-wordpress-remote']) }),
        fields: Object.freeze([
            Object.freeze({ key: 'WP_API_URL', into: 'env', label: 'The address of the site', placeholder: 'http://localhost:8080' }),
            Object.freeze({ key: 'WP_API_USERNAME', into: 'env', label: 'The user of the administrator' }),
            Object.freeze({ key: 'WP_API_PASSWORD', into: 'env', label: 'The application password', secret: true }),
        ]),
    }),
    Object.freeze({
        id: 'wordpress-easy',
        title: 'WordPress — the Easy MCP AI plugin',
        description: 'The plugin runs the MCP server inside the site. The house talks to it straight, with the token of the API in the header.',
        server: Object.freeze({ name: 'wordpress', url: 'http://localhost:8080/wp-json/easy-mcp-ai/v1/mcp' }),
        fields: Object.freeze([
            Object.freeze({ key: 'url', into: 'url', label: 'The address of the MCP of the site', placeholder: 'http://localhost:8080/wp-json/easy-mcp-ai/v1/mcp' }),
            Object.freeze({ key: 'token', into: 'token', label: 'The API token of the site', secret: true }),
        ]),
    }),
    Object.freeze({
        id: 'wordpress-playground',
        title: 'WordPress — the Playground',
        description: 'A WordPress in the browser. Nothing to install, nothing to configure.',
        server: Object.freeze({ name: 'wordpress-playground', command: 'npx', args: Object.freeze(['-y', '@wp-playground/mcp']) }),
        fields: Object.freeze([
            Object.freeze({ key: 'url', into: 'arg', flag: '--url', label: 'The address of the Playground (empty for the default one)', placeholder: 'https://playground.wordpress.net/' }),
        ]),
    }),
    Object.freeze({
        id: 'figma-dev-mode',
        title: 'Figma — the desktop application',
        description: 'The local server of Figma: the selected frame, its layers, its variables and its styles. The desktop application must be open with the Dev Mode server enabled.',
        server: Object.freeze({ name: 'figma', url: 'http://127.0.0.1:3845/mcp' }),
        fields: Object.freeze([
            Object.freeze({ key: 'url', into: 'url', label: 'The address of the local server of Figma', placeholder: 'http://127.0.0.1:3845/mcp' }),
        ]),
    }),
    Object.freeze({
        id: 'figma-remote',
        title: 'Figma — the remote server',
        description: 'The server of Figma over the network: the files, the frames and the comments of the team.',
        server: Object.freeze({ name: 'figma', url: 'https://mcp.figma.com/mcp' }),
        fields: Object.freeze([
            Object.freeze({ key: 'url', into: 'url', label: 'The address of the server', placeholder: 'https://mcp.figma.com/mcp' }),
            Object.freeze({ key: 'token', into: 'token', label: 'The token of Figma', secret: true }),
        ]),
    }),
    Object.freeze({
        id: 'playwright',
        title: 'The browser — Playwright',
        description: 'A real browser: the agent opens the page, clicks, types, reads the console and takes a screenshot.',
        server: Object.freeze({ name: 'browser', command: 'npx', args: Object.freeze(['-y', '@playwright/mcp@latest']) }),
        fields: Object.freeze([]),
    }),
    Object.freeze({
        id: 'filesystem',
        title: 'The files of a folder',
        description: 'The server of the files: read, write and search inside one folder.',
        server: Object.freeze({ name: 'files', command: 'npx', args: Object.freeze(['-y', '@modelcontextprotocol/server-filesystem']) }),
        fields: Object.freeze([
            Object.freeze({ key: 'dir', into: 'arg', flag: null, label: 'The folder the server may touch' }),
        ]),
    }),
    Object.freeze({
        id: 'github',
        title: 'GitHub',
        description: 'The repositories, the issues and the pull requests of the user.',
        server: Object.freeze({ name: 'github', command: 'npx', args: Object.freeze(['-y', '@modelcontextprotocol/server-github']) }),
        fields: Object.freeze([
            Object.freeze({ key: 'GITHUB_PERSONAL_ACCESS_TOKEN', into: 'env', label: 'The personal token of GitHub', secret: true }),
        ]),
    }),
    Object.freeze({
        id: 'memory',
        title: 'The memory of the machine',
        description: 'A store of notes that lives between the runs: the agent remembers what it was told.',
        server: Object.freeze({ name: 'memory', command: 'npx', args: Object.freeze(['-y', '@modelcontextprotocol/server-memory']) }),
        fields: Object.freeze([]),
    }),
]);

/**
 * The preset of an id, or null.
 * @param {string} id
 * @returns {object|null}
 * @exports
 * @ai.hint pure
 */
export function mcpPreset(id) {
    const wanted = String(id ?? '').trim();
    return MCP_PRESETS.find((preset) => preset.id === wanted) ?? null;
}

/**
 * The entry of a server, built from a preset and the answers of the user.
 *
 * An answer that is empty leaves the preset as it is: the field was not answered, and an
 * empty variable of the environment is worse than no variable.
 *
 * @param {object} preset the preset
 * @param {Record<string, string>} [values] the answers, by the key of the field
 * @returns {{ name: string, command?: string, args?: string[], env?: object, url?: string,
 *           token?: string, headers?: object }}
 * @exports
 * @ai.hint pure
 */
export function presetServer(preset, values = {}) {
    if (!isRecord(preset) || !isRecord(preset.server)) {
        throw new Error('The preset must hold a server.');
    }
    const server = {
        ...preset.server,
        ...(Array.isArray(preset.server.args) ? { args: [...preset.server.args] } : {}),
        ...(isRecord(preset.server.env) ? { env: { ...preset.server.env } } : {}),
        ...(isRecord(preset.server.headers) ? { headers: { ...preset.server.headers } } : {}),
    };
    for (const field of Array.isArray(preset.fields) ? preset.fields : []) {
        const answer = String(values?.[field.key] ?? '').trim();
        if (!answer) continue;
        if (field.into === 'env') {
            server.env = { ...(server.env ?? {}), [field.key]: answer };
            continue;
        }
        if (field.into === 'arg') {
            const args = Array.isArray(server.args) ? [...server.args] : [];
            args.push(field.flag ? `${field.flag}=${answer}` : answer);
            server.args = args;
            continue;
        }
        if (field.into === 'url') {
            server.url = answer;
            continue;
        }
        if (field.into === 'token') {
            server.token = answer;
            continue;
        }
        if (field.into === 'header') {
            server.headers = { ...(server.headers ?? {}), [field.key]: answer };
        }
    }
    return server;
}
