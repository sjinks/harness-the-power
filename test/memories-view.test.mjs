import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { MemoriesView } = await server.ssrLoadModule('/src/renderer/components/MemoriesView.tsx');
const { Store } = await server.ssrLoadModule('/src/renderer/state/store.ts');

const project = '/work/project';
const otherProject = '/work/other';
const cases = [
    {
        name: 'an active Quick Chat keeps workspace-free memories despite a project draft',
        sessions: [{ id: 'active' }],
        activeSessionId: 'active',
        draftPath: project,
        expected: '',
    },
    {
        name: 'an active project chat takes precedence over a different project draft',
        sessions: [{ id: 'active', workspacePath: project }],
        activeSessionId: 'active',
        draftPath: otherProject,
        expected: project,
    },
    {
        name: 'without an active chat memories use the draft workspace',
        sessions: [],
        draftPath: project,
        expected: project,
    },
    {
        name: 'a missing active chat falls back to the draft workspace',
        sessions: [],
        activeSessionId: 'missing',
        draftPath: project,
        expected: project,
    },
    {
        name: 'without an active chat or draft workspace memories are workspace-free',
        sessions: [],
        expected: '',
    },
];

for (const { name, sessions, activeSessionId, draftPath, expected } of cases) {
    test(name, () => {
        // Render the real initial UI; no API calls or effects run during server rendering.
        const app = {
            store: new Store({
                sessions,
                activeSessionId,
                draft: { workspacePath: draftPath },
                workspaces: [{ path: project }, { path: otherProject }],
            }),
        };
        const html = renderToStaticMarkup(createElement(MemoriesView, { app }));
        const select = html.match(/<select\b[^>]*aria-label="Memory workspace"[^>]*>([\s\S]*?)<\/select>/)?.[1];
        assert.ok(select, 'the memory workspace selector is rendered');
        const selectedOption = select.match(/<option\b[^>]*\bselected=""[^>]*>/)?.[0];
        assert.ok(selectedOption, 'one workspace is selected');
        assert.equal(selectedOption.match(/\bvalue="([^"]*)"/)?.[1], expected);
    });
}
