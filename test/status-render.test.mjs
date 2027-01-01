import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
});

after(() => server.close());
const { ContextStatus } = await server.ssrLoadModule('/src/renderer/components/ContextStatus.tsx');
const { StatusBar } = await server.ssrLoadModule('/src/renderer/components/StatusBar.tsx');

for (const [phase, expected] of [
    ['observing', 'Compacting context…'],
    ['reflecting', 'Compressing context summaries…'],
    ['complete', 'Compaction finished'],
    ['failed', 'Compaction failed'],
]) {
    test(`context status renders ${phase}`, () => {
        const store = { state: { commandProgress: new Map(), sessionActions: new Map() }, subscribe: () => () => {} };
        const html = renderToStaticMarkup(
            createElement(ContextStatus, {
                app: { store },
                connection: { threadId: 'test' },
                view: { compaction: { phase } },
                settings: null,
            }),
        );

        assert.ok(html.includes(expected), html);
    });
}

for (const [phase, eventStream, expected] of [
    ['ready', 'open', 'Runtime online'],
    ['ready', 'closed', 'Reconnecting'],
    ['error', 'closed', 'Runtime error'],
    ['starting', 'closed', 'Starting runtime'],
]) {
    test(`status bar renders ${expected}`, () => {
        const state = { phase, eventStream, models: [], runtime: null, secondaryOpen: false };
        const html = renderToStaticMarkup(createElement(StatusBar, { app: {}, state }));
        assert.ok(html.includes(expected), html);
    });
}
