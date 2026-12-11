/**
 * @file src/mcp/client.js
 * @module mcp/client
 * @purpose The client of the Model Context Protocol: connect to a server of tools over
 *          stdio or over HTTP, list its tools and call them.
 *
 *   The house speaks JSON-RPC on its own instead of pulling in an SDK: the dependency list
 *   of the house stays short, and the part of MCP a client needs is three methods —
 *   `initialize`, `tools/list` and `tools/call`.
 *
 *   A server is either a **program** (`npx -y @scope/server --flag value`, `node server.js`)
 *   or an **address** (`https://host/mcp` with a token and the headers). A program is looked
 *   up the way the shell looks it up, so the shims of Windows (`npx.cmd`) start; an address
 *   is asked with the Streamable HTTP transport — plain JSON or an SSE stream, whichever
 *   the server answers with.
 *
 *   A server that cannot be reached is **not** a crash: the connection comes back empty,
 *   with the reason in `error`, and the run goes on with the tools it has.
 *
 * @depends node:path, node:child_process, node:fs/promises
 * @usedBy agent/mcp of the packages of the house
 * @exports PROTOCOL_VERSION, WINDOWS_EXTENSIONS, quoteWindowsArg, findProgram, parseRpcBody,
 *          connectMcp, connectMcpServers, mcpToolSpecs, mcpToolName, splitMcpToolName
 * @ai.tags mcp, tools, jsonrpc
 * @ai.hint io
 */

import path from 'node:path';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';

/** The version of the protocol this client speaks. */
export const PROTOCOL_VERSION = '2025-06-18';

/**
 * The extensions a program may have on Windows.
 *
 * On Windows the programs of the PATH are often shims: `npm` is `npm.cmd`, `npx` is
 * `npx.cmd`. A shim is a batch file, and a batch file cannot be started without a shell.
 * @type {ReadonlyArray<string>}
 * @exports
 * @ai.hint pure
 */
export const WINDOWS_EXTENSIONS = Object.freeze(['.cmd', '.exe', '.bat', '.com']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Quote an argument for the command line of Windows.
 * @param {string} value
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function quoteWindowsArg(value) {
    const text = String(value ?? '');
    if (!text) return '""';
    if (!/[\s"&|<>^(),;]/.test(text)) return text;
    return `"${text.replace(/"/g, '\\"')}"`;
}

/**
 * Find a program of the PATH — the way the shell finds it.
 *
 * The name itself first, then the shims of Windows. A program that is not in the PATH is
 * not started: the caller says so instead of failing later with an obscure error.
 * @param {string} name
 * @param {object} [env]
 * @returns {Promise<{ file: string, shell: boolean }|null>}
 * @exports
 * @ai.hint io
 */
export async function findProgram(name, env = process.env) {
    const command = String(name ?? '').trim();
    if (!command) return null;
    // A path is a path: it is used as it is.
    if (command.includes('/') || command.includes('\\')) {
        const found = await stat(command).then((info) => info.isFile()).catch(() => false);
        if (!found) return null;
        return { file: command, shell: /\.(cmd|bat)$/i.test(command) };
    }
    const names = process.platform === 'win32'
        ? [...WINDOWS_EXTENSIONS.map((ext) => `${command}${ext}`), command]
        : [command];
    for (const dir of String(env?.PATH ?? env?.Path ?? '').split(path.delimiter)) {
        if (!dir) continue;
        for (const candidate of names) {
            const file = path.join(dir, candidate);
            const found = await stat(file).then((info) => info.isFile()).catch(() => false);
            if (!found) continue;
            if (process.platform === 'win32' && !path.extname(candidate)) continue;
            return { file, shell: candidate.endsWith('.cmd') || candidate.endsWith('.bat') };
        }
    }
    return null;
}

/**
 * Pull the JSON-RPC answer out of a response body.
 *
 * The answer is either plain JSON or an SSE stream: both are legal for an HTTP MCP server,
 * and the server picks.
 * @param {string} text the body of the response
 * @returns {object|null}
 * @exports
 * @ai.hint pure
 */
export function parseRpcBody(text) {
    const body = String(text ?? '').trim();
    if (!body) return null;
    if (body.startsWith('{') || body.startsWith('[')) {
        try { return JSON.parse(body); } catch { /* fall through to the stream */ }
    }
    for (const line of body.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try { return JSON.parse(payload); } catch { /* keep looking */ }
    }
    return null;
}

/**
 * An MCP connection over HTTP.
 * @param {{ url: string, token?: string|null, headers?: object|null, name?: string,
 *           timeoutMs?: number, signal?: AbortSignal|null }} server
 * @returns {Promise<{ name: string, tools: object[], call: Function, close: Function }>}
 * @ai.hint io
 */
async function connectHttp(server) {
    const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(server.token ? { authorization: `Bearer ${server.token}` } : {}),
        ...(server.headers ?? {}),
    };
    let sessionId = null;
    let nextId = 1;
    const timeoutMs = Number.isSafeInteger(server.timeoutMs) && server.timeoutMs > 0 ? server.timeoutMs : 60_000;

    async function rpc(method, params = null) {
        const id = nextId++;
        const body = { jsonrpc: '2.0', id, method };
        if (params) body.params = params;
        const response = await fetch(server.url, {
            method: 'POST',
            headers: sessionId ? { ...headers, 'mcp-session-id': sessionId } : headers,
            body: JSON.stringify(body),
            signal: server.signal ?? AbortSignal.timeout(timeoutMs),
        });
        const session = response.headers.get('mcp-session-id');
        if (session) sessionId = session;
        const text = await response.text();
        if (!response.ok) throw new Error(`MCP ${method}: HTTP ${response.status} ${text.slice(0, 200)}`);
        const parsed = parseRpcBody(text);
        if (parsed?.error) throw new Error(`MCP ${method}: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
        return parsed?.result ?? null;
    }

    async function notify(method, params = null) {
        const body = { jsonrpc: '2.0', method };
        if (params) body.params = params;
        await fetch(server.url, {
            method: 'POST',
            headers: sessionId ? { ...headers, 'mcp-session-id': sessionId } : headers,
            body: JSON.stringify(body),
            signal: server.signal ?? AbortSignal.timeout(timeoutMs),
        }).catch(() => null);
    }

    await rpc('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'u2ai', version: '0.3.0' },
    });
    await notify('notifications/initialized');

    const listed = await rpc('tools/list');
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];

    return {
        name: server.name ?? server.url,
        tools,
        async call(name, args = {}) {
            return await rpc('tools/call', { name, arguments: args });
        },
        async close() { /* an HTTP connection is not held open */ },
    };
}

/**
 * An MCP connection over stdio.
 *
 * The program is looked up the way the shell looks it up, so `npx` starts on Windows. The
 * environment of the server is added to the environment of the machine, and not instead of
 * it: the PATH that holds the program has to be there.
 * @param {{ command: string, args?: string[], env?: object|null, cwd?: string|null,
 *           name?: string, timeoutMs?: number, signal?: AbortSignal|null,
 *           detached?: boolean, onChild?: Function|null }} server
 * @returns {Promise<{ name: string, tools: object[], call: Function, close: Function, child: object }>}
 * @ai.hint io
 */
async function connectStdio(server) {
    const environment = { ...process.env, ...(server.env ?? {}) };
    const found = await findProgram(server.command, environment);
    if (!found) {
        throw new Error(`The program «${server.command}» is not in the PATH.`);
    }
    const args = (server.args ?? []).map(String);
    const line = found.shell
        ? [quoteWindowsArg(found.file), ...args.map(quoteWindowsArg)].join(' ')
        : null;
    const child = found.shell
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', line], {
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd: server.cwd ?? undefined,
            env: environment,
            shell: false,
            windowsHide: true,
            windowsVerbatimArguments: true,
            detached: server.detached === true,
        })
        : spawn(found.file, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd: server.cwd ?? undefined,
            env: environment,
            shell: false,
            windowsHide: true,
            detached: server.detached === true,
        });
    server.onChild?.(child);

    let nextId = 1;
    const pending = new Map();
    let buffer = '';
    // The log of the server is read, so the pipe never fills up and the server never blocks
    // on it, and the last lines of it are in the answer when the server is silent.
    let log = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        buffer += chunk;
        for (;;) {
            const index = buffer.indexOf('\n');
            if (index < 0) break;
            const text = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (!text) continue;
            let message = null;
            try { message = JSON.parse(text); } catch { continue; }
            const waiter = pending.get(message?.id);
            if (!waiter) continue;
            pending.delete(message.id);
            if (message.error) waiter.reject(new Error(`MCP ${message.error.message ?? 'failed'}`));
            else waiter.resolve(message.result ?? null);
        }
    });
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on?.('data', (chunk) => {
        log = `${log}${chunk}`.slice(-2000);
    });

    /**
     * Refuse every request that waits.
     * @param {Error} error
     * @returns {void}
     * @ai.hint io
     */
    const failAll = (error) => {
        for (const waiter of pending.values()) {
            clearTimeout(waiter.timer);
            waiter.reject(error);
        }
        pending.clear();
    };
    child.once('error', (error) => failAll(error));
    child.once('close', (code) => failAll(new Error(`The MCP server stopped (code ${code}).`)));

    function request(method, params = null) {
        const id = nextId++;
        const body = { jsonrpc: '2.0', id, method };
        if (params) body.params = params;
        return new Promise((resolve, reject) => {
            // A tool of a browser server takes longer than a list of the tools: a screenshot
            // and a trace are not quick.
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`MCP ${method}: the server did not answer${log ? `: ${log.slice(-300)}` : '.'}`));
            }, Number(server.timeoutMs) > 0 ? Number(server.timeoutMs) : 60_000);
            timer.unref?.();
            pending.set(id, {
                timer,
                resolve: (value) => { clearTimeout(timer); resolve(value); },
                reject: (error) => { clearTimeout(timer); reject(error); },
            });
            try {
                child.stdin.write(`${JSON.stringify(body)}\n`);
            } catch (error) {
                clearTimeout(timer);
                pending.delete(id);
                reject(error);
            }
        });
    }

    await request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'u2ai', version: '0.3.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const listed = await request('tools/list');
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];

    return {
        name: server.name ?? server.command,
        tools,
        child,
        stderr: () => log,
        async call(name, args = {}) {
            return await request('tools/call', { name, arguments: args });
        },
        async close() {
            failAll(new Error('The MCP server is closed.'));
            try { child.stdin.end(); } catch { /* the pipe is closed */ }
            // A service that lives in the background is not killed: the house lets it go.
            if (server.detached === true) return;
            killTree(child);
        },
    };
}

/**
 * Kill a program and everything it started — **without waiting**.
 * @param {object} child
 * @returns {void}
 * @ai.hint pure
 */
function killTree(child) {
    const pid = child?.pid;
    if (process.platform === 'win32' && pid) {
        try {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: false, windowsHide: true }).unref?.();
        } catch { /* the process is gone already */ }
        return;
    }
    try { child?.kill?.('SIGKILL'); } catch { /* the process is gone already */ }
}

/**
 * Connect to one MCP server.
 *
 * A server that cannot be reached is not a crash: the caller gets an empty connection and
 * the reason in `error`.
 * @param {{ name?: string, url?: string, token?: string, headers?: object, command?: string,
 *           args?: string[], env?: object, cwd?: string, timeoutMs?: number, signal?: AbortSignal,
 *           detached?: boolean, onChild?: Function }} server
 * @returns {Promise<{ name: string, tools: object[], call: Function, close: Function, error?: string }>}
 * @exports
 * @ai.hint io
 */
export async function connectMcp(server) {
    const empty = {
        name: server?.name ?? 'mcp',
        tools: [],
        call: async () => ({ error: 'the MCP server is not connected' }),
        close: async () => {},
    };
    try {
        if (server?.url) return await connectHttp(server);
        if (server?.command) return await connectStdio(server);
        return { ...empty, error: 'the server has neither a url nor a command' };
    } catch (error) {
        return { ...empty, error: error?.message ?? String(error) };
    }
}

/**
 * Connect to every configured MCP server.
 * @param {object[]} servers
 * @returns {Promise<Array<{ name: string, tools: object[], call: Function, close: Function, error?: string }>>}
 * @exports
 * @ai.hint io
 */
export async function connectMcpServers(servers = []) {
    const list = Array.isArray(servers) ? servers : [];
    const out = [];
    for (const server of list) out.push(await connectMcp(server));
    return out;
}

/**
 * The name a tool of a server carries in the catalog of the model.
 *
 * Two servers may have a tool with the same name, so the name of the server stands in
 * front of it: `wordpress__wp_get_posts`. The call goes back to the server that owns it.
 * @param {string} server
 * @param {string} tool
 * @returns {string}
 * @exports
 * @ai.hint pure
 */
export function mcpToolName(server, tool) {
    return `${server}__${tool}`;
}

/**
 * The server and the tool of a name of the catalog, or null.
 * @param {string} name
 * @returns {{ server: string, tool: string }|null}
 * @exports
 * @ai.hint pure
 */
export function splitMcpToolName(name) {
    const text = String(name ?? '');
    const index = text.indexOf('__');
    if (index <= 0 || index + 2 >= text.length) return null;
    return { server: text.slice(0, index), tool: text.slice(index + 2) };
}

/**
 * Turn the tools of an MCP server into the tool definitions the Responses API expects.
 * @param {object[]} tools the tools of the server
 * @param {string} prefix the prefix of the tool names, so two servers cannot collide
 * @returns {object[]}
 * @exports
 * @ai.hint pure
 */
export function mcpToolSpecs(tools = [], prefix = 'mcp') {
    return (Array.isArray(tools) ? tools : [])
        .filter((tool) => isRecord(tool) && typeof tool.name === 'string')
        .map((tool) => ({
            type: 'function',
            name: `${prefix}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, '_'),
            description: String(tool.description ?? ''),
            parameters: isRecord(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
        }));
}
