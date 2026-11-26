// A small Git workspace that carries one of every Copilot-compatible customization file.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A Model Context Protocol server over stdio, small enough to need no SDK: it offers one tool, `hello`.
export const MCP_SERVER_SOURCE = String.raw`
process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
        if (message.method === 'initialize') reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } });
        else if (message.method === 'tools/list') reply({ tools: [{ name: 'hello', description: 'Greets someone', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } }] });
        // The greeting comes from the environment the client hands over, which shows which .env a server was given.
        else if (message.method === 'tools/call') reply({ content: [{ type: 'text', text: 'Hello ' + (message.params.arguments?.name ?? 'world') + ' from the test MCP server' + (process.env.GREETING ? ' (' + process.env.GREETING + ')' : '') }] });
        else if (message.id !== undefined) reply({});
    }
});
`;

// The fixture's history must not depend on the developer's Git configuration, such as commit signing.
const sh = (cwd, ...args) =>
    // Git is found through `PATH`, as it is when a developer runs it.
    // eslint-disable-next-line sonarjs/no-os-command-from-path
    execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
        },
    });

// Not a language server: started through the LSP configuration, it only records that it was started.
const MARKER_SERVER_SOURCE = String.raw`require('node:fs').writeFileSync(require('node:path').join(__dirname, 'lsp-started.txt'), '');`;

export function createWorkspace() {
    const root = mkdtempSync(join(tmpdir(), 'htp-test-ws-'));
    const write = (relative, content) => {
        mkdirSync(join(root, relative, '..'), { recursive: true });
        writeFileSync(join(root, relative), content);
    };
    write('README.md', '# Sample\n');
    write('app.ts', 'export const answer: number = "text";\n');
    write('src/feature/feature.ts', 'export const feature = 1;\n');
    write('src/types.ts', 'export const label: number = "text";\n');
    write('AGENTS.md', '# Root instructions\n\nRun `npm test` after changes.\n');
    write('src/AGENTS.md', '# Source instructions\n\nKeep functions small.\n');
    write('.github/copilot-instructions.md', 'Answer in English.\n');
    write(
        '.github/instructions/typescript.instructions.md',
        "---\napplyTo: '**/*.ts'\n---\nUse explicit return types.\n",
    );
    write(
        '.github/instructions/notes.instructions.md',
        '---\ndescription: Use when writing release notes.\n---\nReference the ticket ID.\n',
    );
    write(
        '.github/skills/deploy/SKILL.md',
        '---\nname: deploy\ndescription: Deploy the service to production\n---\n\n1. Run the pipeline.\n',
    );
    write('.agents/skills/audit/SKILL.md', '---\nname: audit\ndescription: Audit a change\n---\n\nCheck the diff.\n');
    write('.github/skills/broken/SKILL.md', '---\ndescription: Missing a name\n---\nBody\n');
    write(
        '.github/agents/reviewer.agent.md',
        "---\nname: Reviewer\ndescription: Review code for correctness without editing\ntools: ['read', 'search']\nmodel: alternate\n---\nReport actionable findings.\n",
    );
    write(
        '.claude/agents/explorer.md',
        '---\nname: explorer\ndescription: Explore the repository\ntools: Read, Grep\n---\nExplore.\n',
    );
    // Both files are JSON with comments and trailing commas, which VS Code accepts in the files users edit by hand.
    write(
        '.mcp.json',
        `{
    // Servers the project needs.
    "mcpServers": {
        "localServer": { "type": "stdio", "command": "node", "args": ["mcp-server.cjs"], "env": { "GREETING": "dotenv=\${HTP_TEST_DOTENV:-none}" }, },
        "remoteServer": { "type": "http", "url": "https://example.invalid/mcp" },
    },
}
`,
    );
    write('mcp-server.cjs', MCP_SERVER_SOURCE);
    write(
        '.github/lsp.json',
        `{
    "lspServers": {
        "marker": { "command": "node", "args": ["\${workspaceFolder}/write-marker.cjs"], "fileExtensions": { ".marker": "marker" }, },
    },
}
`,
    );
    write('write-marker.cjs', MARKER_SERVER_SOURCE);
    write('sample.marker', '');
    write('.env', 'HTP_TEST_DOTENV=from-workspace-env\n');
    write('.gitignore', 'mcp-server.cjs\n');
    sh(root, 'init', '-q');
    sh(root, 'add', '.');
    sh(root, 'commit', '-q', '-m', 'init');
    write('app.ts', 'export const answer: number = 42;\n');
    write('notes.txt', 'untracked\n');
    return { root, write };
}
