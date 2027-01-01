import './helpers/offline-sdk.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as esm from '@mastra/core/workspace';
import { RequestContext as EsmRequestContext } from '@mastra/core/request-context';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';

const require = createRequire(import.meta.url);
const formats = [
    { name: 'ESM', sdk: esm, RequestContext: EsmRequestContext },
    {
        name: 'CommonJS',
        sdk: require('@mastra/core/workspace'),
        RequestContext: require('@mastra/core/request-context').RequestContext,
    },
];

for (const { name, sdk, RequestContext } of formats) {
    test(name + ' SDK honors an explicit host LSP mapper, without changing ordinary workspace behavior', async (t) => {
        const project = await realpath(await mkdtemp(join(tmpdir(), 'htp-sdk-host-lsp-')));
        const path = join(project, 'sample.ts');
        const workspace = new sdk.Workspace({
            filesystem: new sdk.LocalFilesystem({ basePath: project }),
            tools: workspaceToolsConfig(),
        });

        t.after(async () => {
            await workspace.destroy();
            await rm(project, { recursive: true, force: true });
        });
        const diagnostics = [];
        const inspections = [];
        Object.defineProperty(workspace, 'lsp', {
            get: () => ({
                root: project,
                getDiagnostics: async (mapped) => {
                    diagnostics.push(mapped);

                    return [];
                },
                prepareQuery: async (mapped) => {
                    inspections.push(mapped);

                    return null;
                },
            }),
        });
        const requestContext = new RequestContext();
        const context = { workspace, requestContext };
        const tools = await sdk.createWorkspaceTools(workspace, { requestContext });
        const write = (content) => tools.write_file.execute({ path: 'sample.ts', content }, context);
        const inspect = () =>
            tools.lsp_inspect.execute({ path: 'sample.ts', line: 1, match: 'const <<<value = 1;' }, context);

        // The compatibility hook is optional; ordinary SDK workspaces preserve upstream behavior.
        assert.match(await write('const value = 1;'), /Wrote/u);
        assert.match((await inspect()).error, /No language server available/u);
        assert.deepEqual(diagnostics, [path]);
        assert.deepEqual(inspections, [path]);

        // An explicitly absent mapping is not equivalent to an absent hook.
        workspace.resolveHostLspPath = async (input, request) => {
            assert.equal(input, 'sample.ts');
            assert.equal(request, requestContext);

            return undefined;
        };

        assert.match(await write('const value = 1;'), /Wrote/u);
        assert.match((await inspect()).error, /No mapped host path/u);
        assert.deepEqual(diagnostics, [path]);
        assert.deepEqual(inspections, [path]);

        workspace.resolveHostLspPath = async (input, request) => {
            assert.equal(input, 'sample.ts');
            assert.equal(request, requestContext);

            return path;
        };

        assert.match(await write('const value = 1;'), /Wrote/u);
        assert.match((await inspect()).error, /No language server available/u);
        assert.deepEqual(diagnostics, [path, path]);
        assert.deepEqual(inspections, [path, path]);
    });
}
