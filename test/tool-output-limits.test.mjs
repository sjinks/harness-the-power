import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalFilesystem, LocalSandbox, Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-output-limits-'));
    const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: directory }),
        sandbox: new LocalSandbox({ workingDirectory: directory }),
        tools: workspaceToolsConfig(),
    });

    t.after(() => rm(directory, { recursive: true, force: true }));
    const tools = await createWorkspaceTools(workspace);

    return { directory, workspace, tools };
}

test('native view limits large textual reads and a focused range recovers omitted evidence', async (t) => {
    const { directory, workspace, tools } = await fixture(t);
    const source =
        Array.from({ length: 900 }, (_, i) => `Line ${i}: unrelated repeated text for a very large source file.`).join(
            '\n',
        ) + '\nLAST_SOURCE_LINE';

    await writeFile(join(directory, 'source.txt'), source);
    const preview = await tools.view.execute({ path: 'source.txt' }, { workspace });
    assert.match(preview, /truncated/i);
    assert.doesNotMatch(preview, /LAST_SOURCE_LINE/);
    const range = await tools.view.execute({ path: 'source.txt', offset: 901, limit: 1 }, { workspace });
    assert.match(range, /LAST_SOURCE_LINE/);
    await assert.rejects(tools.view.execute({ path: 'absent.txt' }, { workspace }));
});

test('native search reports truncation and narrower searches recover omitted matches', async (t) => {
    const { directory, workspace, tools } = await fixture(t);

    for (const file of ['first.txt', 'last.txt']) {
        await writeFile(
            join(directory, file),
            Array.from({ length: 300 }, (_, i) => `match ${file} ${i} ${'words '.repeat(10)}`).join('\n'),
        );
    }

    const preview = await tools.search_content.execute({ path: '.', pattern: 'match' }, { workspace });
    assert.match(preview, /truncated/i);
    const focused = await tools.search_content.execute(
        { path: 'last.txt', pattern: 'match last.txt 299' },
        { workspace },
    );

    assert.match(focused, /match last.txt 299/);
    assert.match(await tools.search_content.execute({ path: '.', pattern: 'not-present' }, { workspace }), /0 matches/);
});

test(
    'native command previews retain failures while an explicitly captured log preserves full output',
    { skip: process.platform === 'win32' },
    async (t) => {
        const { directory, workspace, tools } = await fixture(t);
        const command = async (command) => tools.execute_command.execute({ command, tail: 0 }, { workspace });
        assert.match(await command("printf 'normal output\\n'"), /normal output/);
        const script =
            "node -e \"console.log('line with words\\\\n'.repeat(4000)); console.log('full-log-end')\" > fixture.log; cat fixture.log; printf 'diagnostic error\\n' >&2; exit 7";
        const preview = await command(script);
        assert.match(preview, /truncated/i);
        assert.match(preview, /diagnostic error/);
        assert.match(preview, /Exit code: 7/);
        const full = await readFile(join(directory, 'fixture.log'), 'utf8');
        assert.equal(full, 'line with words\n'.repeat(4000) + '\nfull-log-end\n');
    },
);
