// Unit tests of the configuration readers: the JSON the files are written in, variable expansion, MCP servers and
// language servers, including what waits for the folder to be trusted. They import the built runtime.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadLspServers, toMastraLspConfig } from '../dist/runtime/lsp-config.js';
import { expandVariables, loadMcpServers } from '../dist/runtime/mcp-config.js';
import { parseJsonc, WAITING_FOR_TRUST } from '../dist/runtime/util.js';

/** Writes a file under `base`, creating the folders on the way. */
const writeIn = (base, relative, content) => {
    const file = join(base, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
};

/** The server of that name. The assertion says what there is instead of it. */
const named = (servers, name) => {
    const found = servers.find((entry) => entry.name === name);
    assert.ok(found, `server "${name}" is configured; got ${servers.map((entry) => entry.name).join(', ')}`);

    return found;
};

describe('variable expansion', () => {
    const variables = { TOKEN: 'secret', EMPTY: '', WORKSPACE: '/work/project' };

    it('expands a variable, a default and the VS Code form of a name', () => {
        assert.equal(expandVariables('${TOKEN}', variables), 'secret');
        assert.equal(expandVariables('${env:TOKEN}', variables), 'secret');
        assert.equal(expandVariables('${TOKEN:-fallback}', variables), 'secret');
        assert.equal(expandVariables('${MISSING:-fallback}', variables), 'fallback');
        assert.equal(
            expandVariables('${MISSING}', variables),
            '',
            'a variable that is not set expands to nothing, as in Copilot',
        );
        assert.equal(
            expandVariables('--token ${TOKEN} --root ${WORKSPACE}', variables),
            '--token secret --root /work/project',
        );
    });

    it('expands the workspace folder when one is given', () => {
        assert.equal(
            expandVariables('${workspaceFolder}/server.js', { workspaceFolder: '/work/project' }),
            '/work/project/server.js',
        );
        assert.equal(expandVariables('${workspaceFolder}/server.js', {}), '/server.js');
    });
});

describe('JSON with comments', () => {
    it('reads plain JSON and JSON that has comments and trailing commas', () => {
        assert.deepEqual(parseJsonc('{"a": 1}'), { a: 1 });
        assert.deepEqual(parseJsonc('{\n  // which servers to start\n  "a": 1, /* and */ "b": [1, 2,],\n}'), {
            a: 1,
            b: [1, 2],
        });
        assert.deepEqual(parseJsonc('[{"x": 1,},]'), [{ x: 1 }]);
    });

    it('leaves comment markers inside strings alone', () => {
        const text =
            '{ "url": "https://example.com/a?b=//c", "note": "not /* a comment */", "open": "a /* b", "quote": "say \\"//hi\\"" }';

        assert.deepEqual(parseJsonc(text), {
            url: 'https://example.com/a?b=//c',
            note: 'not /* a comment */',
            open: 'a /* b',
            quote: 'say "//hi"',
        });
    });

    it('answers undefined for text that is not JSON even with comments allowed', () => {
        assert.equal(parseJsonc(''), undefined);
        assert.equal(parseJsonc('{ "a": 1 } trailing'), undefined);
        assert.equal(parseJsonc('{ "a": 1, "b" }'), undefined);
        assert.equal(parseJsonc('{ /* never closed'), undefined);
        assert.equal(parseJsonc("{'a': 1}"), undefined, 'single quotes are not accepted');
    });
});

describe('MCP server configuration', () => {
    let root;
    let copilotHome;
    let workspace;
    const variables = { USER_TOKEN: 'user-secret' };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'htp-unit-mcp-'));
        copilotHome = join(root, 'copilot');
        workspace = join(root, 'project');
        mkdirSync(copilotHome, { recursive: true });
        mkdirSync(workspace, { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    const load = (options = {}) =>
        loadMcpServers({ workspaceRoot: workspace, copilotHome, variables, trusted: true, ...options });

    it('reads no servers when no file exists', () => {
        assert.deepEqual(load(), { servers: [], errors: [] });
    });

    it('infers the transport from the definition and expands the values of a stdio server', () => {
        writeIn(
            root,
            'copilot/mcp-config.json',
            JSON.stringify({
                mcpServers: {
                    fs: {
                        command: 'npx',
                        args: ['-y', 'server', '${USER_TOKEN}'],
                        env: { TOKEN: '${USER_TOKEN}', PORT: 8080 },
                        cwd: '/work',
                    },
                },
            }),
        );
        const fs = named(load().servers, 'fs');
        assert.equal(fs.transport, 'stdio');
        assert.equal(fs.scope, 'user');
        assert.equal(fs.enabled, true);
        assert.equal(fs.tools, '*');
        assert.deepEqual(fs.args, ['-y', 'server', 'user-secret']);
        assert.deepEqual(fs.env, { TOKEN: 'user-secret', PORT: '8080' });
        assert.equal(fs.cwd, '/work');
    });

    it('keeps the declared transport for remote servers and reads their headers', () => {
        writeIn(
            root,
            'copilot/mcp-config.json',
            JSON.stringify({
                mcpServers: {
                    remote: {
                        type: 'http',
                        url: 'https://example.com/mcp',
                        headers: { Authorization: 'Bearer ${USER_TOKEN}' },
                        oauthClientId: 'id',
                        clientMetadataUrl: 'https://example.com/client',
                    },
                },
            }),
        );
        const remote = named(load().servers, 'remote');
        assert.equal(remote.transport, 'http');
        assert.equal(remote.url, 'https://example.com/mcp');
        assert.deepEqual(remote.headers, { Authorization: 'Bearer user-secret' });
        assert.equal(remote.oauthClientId, 'id');
        assert.equal(remote.clientMetadataUrl, 'https://example.com/client');
    });

    it('explains definitions it cannot use instead of dropping them', () => {
        writeIn(
            root,
            'copilot/mcp-config.json',
            JSON.stringify({
                mcpServers: {
                    noCommand: { type: 'stdio' },
                    noUrl: { type: 'http' },
                    prompts: { command: 'x', args: ['${input:name}'] },
                },
            }),
        );
        const { servers, errors } = load();
        assert.deepEqual(errors, []);
        assert.equal(named(servers, 'noCommand').error, 'Missing "command"');
        assert.equal(named(servers, 'noUrl').error, 'Missing "url"');
        assert.match(named(servers, 'prompts').error, /input prompts/);
        assert.ok(servers.every((entry) => entry.enabled === false));
    });

    it('keeps only the tools a server allows, and all of them by default', () => {
        writeIn(
            root,
            'copilot/mcp-config.json',
            JSON.stringify({
                mcpServers: {
                    some: { command: 'x', tools: ['a', 'b'] },
                    all: { command: 'x', tools: ['*'] },
                    every: { command: 'x' },
                    off: { command: 'x', disabled: true },
                },
            }),
        );
        const { servers } = load();
        assert.deepEqual(named(servers, 'some').tools, ['a', 'b']);
        assert.equal(named(servers, 'all').tools, '*');
        assert.equal(named(servers, 'every').tools, '*');
        assert.equal(named(servers, 'off').enabled, false);
    });

    it('lets a workspace override the user, and the VS Code file override .mcp.json', () => {
        writeIn(
            root,
            'copilot/mcp-config.json',
            JSON.stringify({ mcpServers: { shared: { command: 'user' }, onlyUser: { command: 'user' } } }),
        );
        writeIn(
            root,
            'project/.mcp.json',
            JSON.stringify({ mcpServers: { shared: { command: 'mcp-json' }, onlyMcpJson: { command: 'mcp-json' } } }),
        );
        writeIn(root, 'project/.vscode/mcp.json', JSON.stringify({ servers: { shared: { command: 'vscode' } } }));
        const { servers } = load();
        assert.equal(named(servers, 'shared').command, 'vscode');
        assert.equal(named(servers, 'onlyUser').command, 'user');
        assert.equal(named(servers, 'onlyMcpJson').command, 'mcp-json');
    });

    it('reads the files as JSON with comments and trailing commas, and reports a file it cannot read', () => {
        writeIn(
            root,
            'copilot/mcp-config.json',
            '{\n  // added by hand\n  "mcpServers": { "user": { "command": "user", }, },\n}\n',
        );
        writeIn(root, 'project/.mcp.json', '{ "mcpServers": { "ws": { "command": "ws" } } } trailing');
        const { servers, errors } = load();
        assert.equal(named(servers, 'user').command, 'user');
        assert.equal(
            servers.some((entry) => entry.name === 'ws'),
            false,
        );
        assert.equal(errors.length, 1);
        assert.match(errors[0], /\.mcp\.json: not valid JSON/);
    });

    it('waits for trust before it starts a program the workspace names', () => {
        writeIn(root, 'copilot/mcp-config.json', JSON.stringify({ mcpServers: { userProgram: { command: 'user' } } }));
        writeIn(
            root,
            'project/.mcp.json',
            JSON.stringify({
                mcpServers: {
                    workspaceProgram: { command: 'ws' },
                    workspaceRemote: { type: 'http', url: 'https://example.com/mcp' },
                },
            }),
        );
        const untrusted = load({ trusted: false }).servers;
        assert.equal(named(untrusted, 'userProgram').enabled, true, 'the user configured this one');
        assert.equal(named(untrusted, 'workspaceRemote').enabled, true, 'a remote server runs elsewhere');
        const gated = named(untrusted, 'workspaceProgram');
        assert.equal(gated.enabled, false);
        assert.equal(gated.error, WAITING_FOR_TRUST);
        assert.equal(named(load({ trusted: true }).servers, 'workspaceProgram').enabled, true);
    });

    it("gives the workspace's variables to the workspace's servers only", () => {
        writeIn(
            root,
            'copilot/mcp-config.json',
            JSON.stringify({ mcpServers: { user: { command: '${FROM}', args: [] } } }),
        );
        writeIn(root, 'project/.mcp.json', JSON.stringify({ mcpServers: { ws: { command: '${FROM}', args: [] } } }));
        const { servers } = load({ workspaceVariables: { FROM: 'workspace' } });
        assert.equal(named(servers, 'ws').command, 'workspace');
        assert.equal(named(servers, 'user').command, '', "the user's server does not see the workspace's variables");
    });
});

describe('language server configuration', () => {
    let root;
    let copilotHome;
    let workspace;
    const variables = { LS: '/opt/ls' };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'htp-unit-lsp-'));
        copilotHome = join(root, 'copilot');
        workspace = join(root, 'project');
        mkdirSync(copilotHome, { recursive: true });
        mkdirSync(workspace, { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    const load = (options = {}) =>
        loadLspServers({ workspaceRoot: workspace, copilotHome, variables, trusted: true, ...options });

    it('offers the built-in language servers when nothing is configured', () => {
        const { servers, errors } = load();
        assert.deepEqual(errors, []);
        assert.deepEqual(servers.map((entry) => entry.name).sort(), ['eslint', 'go', 'python', 'rust', 'typescript']);
        assert.ok(servers.every((entry) => entry.scope === 'builtin' && entry.command === undefined));
        assert.equal(named(servers, 'eslint').disabled, true, 'linting is opt-in');
        assert.equal(named(servers, 'typescript').disabled, false);
    });

    it('reads a command with its arguments, and a bash or PowerShell line', () => {
        writeIn(
            root,
            'copilot/lsp-config.json',
            JSON.stringify({
                lspServers: {
                    tool: {
                        command: '${LS}/tool',
                        args: ['--stdio', '${LS}'],
                        fileExtensions: { ts: 'typescript', '.tsx': 'typescriptreact' },
                    },
                },
            }),
        );
        const tool = named(load().servers, 'tool');
        assert.equal(tool.scope, 'user');
        assert.equal(tool.command, '/opt/ls/tool');
        assert.deepEqual(tool.args, ['--stdio', '/opt/ls']);
        assert.deepEqual(tool.fileExtensions, { '.ts': 'typescript', '.tsx': 'typescriptreact' });

        if (process.platform !== 'win32') {
            writeIn(
                root,
                'project/.github/lsp.json',
                JSON.stringify({
                    lspServers: { scripted: { bash: '${LS}/run.sh --stdio', fileExtensions: { '.py': 'python' } } },
                }),
            );
            const scripted = named(load().servers, 'scripted');
            assert.equal(scripted.command, 'bash');
            assert.deepEqual(scripted.args, ['-c', '/opt/ls/run.sh --stdio']);
        }
    });

    it('explains a definition it cannot start', () => {
        writeIn(
            root,
            'copilot/lsp-config.json',
            JSON.stringify({ lspServers: { noCommand: {}, noExtensions: { command: 'x' } } }),
        );
        const { servers } = load();
        assert.equal(named(servers, 'noCommand').error, 'Missing "command"');
        assert.equal(named(servers, 'noExtensions').error, 'Missing "fileExtensions"');
    });

    it('lets the workspace override the user and honours a server that is disabled', () => {
        writeIn(
            root,
            'copilot/lsp-config.json',
            JSON.stringify({
                lspServers: {
                    typescript: { command: 'user-tsls' },
                    custom: { command: 'user', fileExtensions: { '.x': 'x' } },
                },
            }),
        );
        writeIn(
            root,
            'project/.github/lsp.json',
            '{ "lspServers": { "custom": { "command": "ws", "fileExtensions": { ".x": "x" }, }, "go": { "disabled": true }, }, }',
        );
        const { servers, errors } = load();
        assert.deepEqual(errors, []);
        assert.equal(named(servers, 'custom').command, 'ws');
        assert.equal(named(servers, 'custom').scope, 'workspace');
        assert.equal(named(servers, 'typescript').command, 'user-tsls');
        assert.equal(named(servers, 'go').disabled, true);
    });

    it('waits for trust before it starts a program the workspace names', () => {
        writeIn(
            root,
            'project/.github/lsp.json',
            JSON.stringify({ lspServers: { tool: { command: 'ws', fileExtensions: { '.x': 'x' } } } }),
        );
        writeIn(
            root,
            'copilot/lsp-config.json',
            JSON.stringify({ lspServers: { mine: { command: 'user', fileExtensions: { '.x': 'x' } } } }),
        );
        const untrusted = load({ trusted: false }).servers;
        assert.equal(named(untrusted, 'tool').error, WAITING_FOR_TRUST);
        assert.equal(named(untrusted, 'mine').error, undefined, 'the user configured this one');
        const trusted = load({ trusted: true }).servers;
        assert.equal(named(trusted, 'tool').error, undefined);
    });

    it("gives the workspace's variables to the workspace's servers only", () => {
        writeIn(
            root,
            'copilot/lsp-config.json',
            JSON.stringify({ lspServers: { mine: { command: '${FROM}', fileExtensions: { '.x': 'x' } } } }),
        );
        writeIn(
            root,
            'project/.github/lsp.json',
            JSON.stringify({ lspServers: { tool: { command: '${FROM}', fileExtensions: { '.x': 'x' } } } }),
        );
        const servers = load({ workspaceVariables: { FROM: 'workspace' } }).servers;
        assert.equal(named(servers, 'tool').command, 'workspace');
        assert.equal(named(servers, 'mine').command, '');
    });
});

describe('language servers mapped onto Mastra', () => {
    const builtins = () => loadLspServers({ copilotHome: join('/', 'nowhere'), variables: {} }).servers;

    it('leaves the built-in servers to Mastra and turns off only the ones that were disabled', () => {
        const mapped = toMastraLspConfig(builtins(), '/work/project');
        assert.deepEqual(
            mapped.disableServers,
            ['eslint'],
            'a built-in without a command of its own must not be turned off',
        );
        assert.deepEqual(mapped.servers, {});
        assert.deepEqual(mapped.binaryOverrides, {});
        assert.equal(mapped.root, '/work/project');
    });

    it('turns a built-in that names a command into a binary override', () => {
        const typescript = {
            name: 'typescript',
            scope: 'user',
            sourceFile: '',
            args: [],
            fileExtensions: {},
            disabled: false,
            command: '/opt/ts-ls',
        };
        const mapped = toMastraLspConfig([typescript], '/work/project');
        assert.deepEqual(mapped.binaryOverrides, { typescript: '/opt/ts-ls' });
        assert.deepEqual(mapped.disableServers, []);
    });

    it('declares one Mastra server per language of a custom server', () => {
        const custom = {
            name: 'poly',
            scope: 'workspace',
            sourceFile: '',
            command: '/opt/poly',
            args: ['--stdio'],
            fileExtensions: { '.x': 'x', '.y': 'x', '.z': 'z' },
            disabled: false,
        };
        const mapped = toMastraLspConfig([custom], '/work/project');
        assert.deepEqual(Object.keys(mapped.servers).sort(), ['poly', 'poly-z']);
        assert.equal(mapped.servers.poly.languageIds[0], 'x');
        assert.deepEqual(mapped.servers.poly.extensions.sort(), ['.x', '.y']);
        assert.deepEqual(mapped.servers['poly-z'].extensions, ['.z']);
        assert.equal(mapped.servers.poly.command, '/opt/poly --stdio');
        assert.equal(mapped.servers.poly.markers[0], '.git');
    });

    it('starts none of the servers that wait for trust or that have no command', () => {
        const waiting = {
            name: 'tool',
            scope: 'workspace',
            sourceFile: '',
            args: [],
            fileExtensions: { '.x': 'x' },
            disabled: false,
            command: 'tool',
            error: WAITING_FOR_TRUST,
        };
        const broken = {
            name: 'broken',
            scope: 'user',
            sourceFile: '',
            args: [],
            fileExtensions: {},
            disabled: false,
            error: 'Missing "command"',
        };
        const mapped = toMastraLspConfig([waiting, broken], '/work/project');
        assert.deepEqual(mapped.servers, {});
        assert.deepEqual(mapped.binaryOverrides, {});
    });
});
