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
const { Dialog } = await server.ssrLoadModule('/src/renderer/components/Dialog.tsx');

for (const [description, request, expected] of [
    [
        'single-line text',
        { kind: 'text', title: 'Name', label: 'Project', value: 'Example' },
        ['role="dialog"', '<input', 'value="Example"'],
    ],
    [
        'multiline text',
        { kind: 'text', title: 'Notes', label: 'Content', value: 'Example', multiline: true },
        ['role="dialog"', '<textarea', '>Example</textarea>'],
    ],
    [
        'choice',
        { kind: 'choice', title: 'Pick', choices: [{ value: 'one', label: 'First' }] },
        ['role="dialog"', '<select', '>First</option>'],
    ],
    [
        'confirmation',
        { kind: 'confirm', title: 'Delete', message: 'Delete it?' },
        ['role="alertdialog"', '<p class="htp-dialog__message">Delete it?</p>'],
    ],
    [
        'monospace confirmation',
        { kind: 'confirm', title: 'Review', message: 'line 1', description: 'Details', monospace: true },
        ['role="alertdialog"', '<pre', '>Details</p>', '>line 1</pre>'],
    ],
]) {
    test(`dialog renders ${description}`, () => {
        const html = renderToStaticMarkup(createElement(Dialog, { request, onAnswer: () => {} }));

        for (const fragment of expected) {
            assert.ok(html.includes(fragment), `missing ${fragment} in ${html}`);
        }
    });
}
