// Run with: node_modules/.bin/electron test/desktop-markdown-layout.cjs
// Real browser layout of the production Markdown and transcript renderers; no agent/runtime needed.
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { clearTimeout, setTimeout } = require('node:timers');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(join(tmpdir(), 'htp-markdown-layout-'));
app.setPath('userData', profile);

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const window = new BrowserWindow({ show: false, width: 1000, height: 900 });
    const prose = 'First paragraph.\n\n> A short quote.\n\nSecond paragraph.\n\nThird paragraph.';
    const nested = '> Outer quote.\n>\n> > Nested quote.\n>\n> - First item\n> - Second item';
    const code = '```markdown\n  # first\n    second & <tag>\n```\n\n    indented\n    code\n\nLine one  \nLine two';
    const copySample = [
        '## Copy sample',
        'Before **bold words** and [a link](https://example.test/).',
        '[drive link](C:/repo/main.ts#L8) and [file URI](file:///C:/repo/main.ts#L8)',
        '| Name | Value |\n| --- | --- |\n| Alpha | Beta |\n| Gamma \\| Delta | Epsilon |',
        '- First copy item\n- Second copy item',
        '```typescript\n  const copyValue = 42;\n```',
    ].join('\n\n');
    const fixture = `<!doctype html><html><head>
        <link rel="stylesheet" href="/node_modules/cybercore-css/dist/cybercore.min.css">
        <link rel="stylesheet" href="/src/renderer/app.css">
        <script>window.fixtureReady = new Promise((resolve) => window.fixtureLoaded = resolve);</script>
        </head><body><script type="module">
        import { createElement } from 'react';
        import { flushSync } from 'react-dom';
        import { createRoot } from 'react-dom/client';
        import { Markdown } from '/src/renderer/components/Markdown.tsx';
        import { Transcript } from '/src/renderer/components/Transcript.tsx';
        import { Store } from '/src/renderer/state/store.ts';
        const samples = ${JSON.stringify({ prose, nested, code })};
        for (const role of ['user', 'assistant']) {
            for (const [name, text] of Object.entries(samples)) {
                const wrapper = document.createElement('section');
                wrapper.className = role === 'user' ? 'htp-msg__bubble' : 'htp-msg__body';
                wrapper.dataset.sample = name;
                wrapper.dataset.role = role;
                document.body.append(wrapper);
                const root = createRoot(wrapper);
                flushSync(() => root.render(createElement(Markdown, { text })));
            }
        }
        const transcript = document.body.appendChild(document.createElement('div'));
        transcript.style.width = '560px';
        const tasks = ['A short task.', Array.from({ length: 60 }, (_, line) =>
            'Task line ' + (line + 1) + ' — ' + 'long-path-segment-'.repeat(8)).join('\\n'),
            'Transport error task.', 'Error without a terminal message.'];
        const view = {
            status: 'live',
            display: { activeSubagents: {
                'delegate-0': { agentType: 'generic', modelId: '', task: tasks[0], status: 'completed' },
                'delegate-1': { agentType: 'agent:review', modelId: 'zai-coding-plan/glm-5.4', task: tasks[1], status: 'completed', result: 'Earlier output.' },
                'delegate-2': { agentType: 'generic', task: tasks[2], status: 'error', result: 'Earlier failure.' },
                'delegate-3': { agentType: 'generic', task: tasks[3], status: 'error', result: 'Recorded failure.' },
            }, activeTools: {
                'fast-tool': { status: 'running', partialResult: 'htp:tool-execution-finished' },
                'slow-tool': { status: 'running' },
            } },
            messages: [...tasks.map((task, index) => ({
                id: 'message-' + index, role: 'assistant', createdAt: new Date(0),
                content: { format: 2, parts: [{
                    type: 'tool-invocation',
                    toolInvocation: {
                        toolCallId: 'delegate-' + index, toolName: 'subagent',
                        state: index < 2 ? 'result' : 'output-error',
                        args: { agentType: index === 1 ? 'agent:review' : 'generic', task },
                        result: index < 2 ? {
                            content: 'Task complete.',
                            ...(index === 0 ? { subagentUsage: { modelId: 'chatgpt/gpt-6.2-sol', children: [] } } : {}),
                        } : undefined,
                        errorText: index === 2 ? 'Tool connection closed.' : undefined,
                    },
                }] },
            })), {
                id: 'copy-message', role: 'assistant', createdAt: new Date(1000),
                content: { format: 2, parts: [
                    { type: 'text', text: ${JSON.stringify(copySample)} },
                    { type: 'text', text: '*Next block* continues here.' },
                ] },
            }],
            liveMessages: [{
                id: 'parallel-tools', role: 'assistant', createdAt: new Date(2000),
                content: { format: 2, parts: ['fast-tool', 'slow-tool'].map((toolCallId) => ({
                    type: 'tool-invocation',
                    toolInvocation: { toolCallId, toolName: 'find_files', state: 'call', args: {} },
                })) },
            }], routing: { turns: [] }, permissions: {}, tasks: [], queuedMessages: [],
        };
        const root = createRoot(transcript);
        const store = new Store({ sessionActions: new Map() });
        const app = {
            store,
            get state() { return store.state; },
        };
        flushSync(() => root.render(createElement(Transcript, { app, connection: { threadId: 'markdown-layout' }, view })));
        flushSync(() => {
            for (const button of transcript.querySelectorAll('.htp-subagent > button')) button.click();
        });
        window.fixtureLoaded();
        </script></body></html>`;
    const server = await createServer({
        configFile: false,
        oxc: { jsx: { runtime: 'automatic' } },
        server: { port: 0, hmr: false },
        plugins: [
            {
                name: 'markdown-layout-fixture',
                configureServer(server) {
                    server.middlewares.use('/__markdown_layout', async (_request, response) => {
                        response.setHeader('Content-Type', 'text/html');
                        response.end(await server.transformIndexHtml('/__markdown_layout', fixture));
                    });
                },
            },
        ],
    });
    try {
        await server.listen();
        await window.loadURL(`${server.resolvedUrls.local[0]}__markdown_layout`);
        let readinessTimer;
        // Bound the wait in the main process: a failed renderer import never resolves fixtureReady.
        await Promise.race([
            window.webContents.executeJavaScript('window.fixtureReady'),
            new Promise((_, reject) => {
                readinessTimer = setTimeout(() => {
                    reject(new Error('Markdown fixture did not become ready within 10 seconds'));
                }, 10_000);
            }),
        ]).finally(() => clearTimeout(readinessTimer));
        const results = await window.webContents.executeJavaScript(`(() => {
            return [...document.querySelectorAll('section[data-sample]')].map((section) => {
                const md = section.querySelector('.htp-md');
                const quotes = [...md.querySelectorAll('blockquote')];
                return {
                    role: section.dataset.role, sample: section.dataset.sample,
                    height: md.getBoundingClientRect().height,
                    whiteSpace: getComputedStyle(md).whiteSpace,
                    quoteHeights: quotes.map((quote) => quote.getBoundingClientRect().height),
                    lineHeight: parseFloat(getComputedStyle(md).lineHeight),
                    firstMargin: getComputedStyle(md.firstElementChild).marginTop,
                    lastMargin: getComputedStyle(md.lastElementChild).marginBottom,
                    quoteLastMargins: quotes.map((quote) => getComputedStyle(quote.lastElementChild).marginBottom),
                    code: [...md.querySelectorAll('pre code')].map((code) => ({ text: code.textContent, whiteSpace: getComputedStyle(code).whiteSpace })),
                    breaks: md.querySelectorAll('br').length,
                    listItems: md.querySelectorAll('li').length,
                };
            });
        })()`);
        assert.equal(results.length, 6);
        for (const result of results) {
            assert.equal(result.whiteSpace, 'normal', `${result.role}/${result.sample} ignores serializer newlines`);
            assert.equal(result.firstMargin, '0px');
            assert.equal(result.lastMargin, '0px');
            assert.ok(result.quoteLastMargins.every((margin) => margin === '0px'));
            if (result.sample === 'prose') {
                assert.ok(result.quoteHeights[0] <= result.lineHeight + 1, 'one-line quote has no extra line boxes');
            } else if (result.sample === 'nested') {
                assert.equal(result.quoteHeights.length, 2);
                assert.equal(result.listItems, 2);
            } else {
                assert.deepEqual(
                    result.code.map(({ text }) => text),
                    ['  # first\n    second & <tag>', 'indented\ncode'],
                );
                assert.ok(result.code.every(({ whiteSpace }) => whiteSpace === 'pre'));
                assert.equal(result.breaks, 1, 'intentional hard break survives');
            }
        }
        for (const sample of ['prose', 'nested', 'code']) {
            const heights = results.filter((result) => result.sample === sample).map(({ height }) => height);
            // List-item margins can collapse through a block parent but not the assistant's flex parent.
            const tolerance = sample === 'nested' ? 2.1 : 1;
            assert.ok(
                Math.abs(heights[0] - heights[1]) <= tolerance,
                `${sample} spacing is consistent for both roles: ${heights.join(', ')}`,
            );
        }
        console.log('PASS: prose and blockquotes are compact; code whitespace and hard breaks are preserved');

        const copies = await window.webContents.executeJavaScript(`(async () => {
            let clipboard = '';
            window.htp = { async copyText(text) { clipboard = text; } };
            const [highlighted, indented] = document.querySelectorAll(
                '[data-role="assistant"][data-sample="code"] .md-code__copy'
            );
            indented.click();
            await Promise.resolve();
            const indentedCopy = clipboard;
            highlighted.click();
            await Promise.resolve();
            return { indentedCopy, highlightedCopy: clipboard, label: highlighted.textContent };
        })()`);
        assert.deepEqual(copies, {
            indentedCopy: 'indented\ncode',
            highlightedCopy: '  # first\n    second & <tag>',
            label: 'Copied',
        });

        const failureLabel = await window.webContents.executeJavaScript(`(async () => {
            window.htp = { async copyText() { throw new Error('Clipboard unavailable'); } };
            const button = document.querySelector('[data-role="user"][data-sample="code"] .md-code__copy');
            button.click();
            await Promise.resolve();
            return button.textContent;
        })()`);
        assert.equal(failureLabel, 'Copy failed');
        console.log('PASS: Markdown code-block buttons copy the selected code and report clipboard failures');

        const selectionCopy = await window.webContents.executeJavaScript(`(() => {
            const heading = [...document.querySelectorAll('.htp-transcript h2')]
                .find((element) => element.textContent === 'Copy sample');
            const sample = heading.closest('.htp-md');
            const boldElement = sample.querySelector('strong');
            boldElement.setAttribute('id', 'copy-test-id');
            boldElement.setAttribute('style', 'color: red');
            boldElement.dataset.copyTest = 'internal';
            const invalid = sample.appendChild(document.createElement('a'));
            invalid.setAttribute('href', '#htp-file=' + encodeURIComponent('javascript:alert(1)'));
            invalid.textContent = 'Invalid target';
            const selection = window.getSelection();
            const range = document.createRange();
            const copy = (target = document) => {
                const clipboardData = new DataTransfer();
                const event = new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true });
                target.dispatchEvent(event);
                return {
                    handled: event.defaultPrevented,
                    html: clipboardData.getData('text/html'),
                    text: clipboardData.getData('text/plain'),
                };
            };

            range.selectNodeContents(sample);
            selection.removeAllRanges();
            selection.addRange(range);
            const selectedText = selection.toString();
            const formatted = copy();

            const bold = sample.querySelector('strong').firstChild;
            range.setStart(bold, 5);
            range.setEnd(bold, 10);
            selection.removeAllRanges();
            selection.addRange(range);
            const partial = copy();
            const bodyRow = sample.querySelector('tbody tr:last-child');
            range.selectNodeContents(bodyRow);
            selection.removeAllRanges();
            selection.addRange(range);
            const row = copy();
            range.selectNodeContents(bodyRow.cells[0]);
            selection.removeAllRanges();
            selection.addRange(range);
            const cell = copy();
            range.selectNodeContents(sample.querySelector('li:last-child'));
            selection.removeAllRanges();
            selection.addRange(range);
            const listItem = copy();

            const nextBlock = sample.nextElementSibling.querySelector('em').firstChild;
            range.setStart(bold, 5);
            range.setEnd(nextBlock, 4);
            selection.removeAllRanges();
            selection.addRange(range);
            const acrossBlocks = copy();

            const editor = sample.appendChild(document.createElement('div'));
            editor.contentEditable = 'true';
            editor.textContent = 'Editor selection';
            editor.focus();
            range.selectNodeContents(editor);
            selection.removeAllRanges();
            selection.addRange(range);
            const editorText = selection.toString();
            const editorCopy = copy(editor);
            editor.remove();

            const outside = document.querySelector('[data-sample="prose"] .htp-md');
            range.selectNodeContents(outside);
            selection.removeAllRanges();
            selection.addRange(range);
            const ordinary = copy();
            selection.removeAllRanges();
            return { formatted, selectedText, partial, row, cell, listItem, acrossBlocks, ordinary, editorCopy, editorText };
        })()`);
        assert.equal(selectionCopy.formatted.handled, true);
        assert.match(selectionCopy.formatted.html, /<strong>bold words<\/strong>/);
        assert.match(selectionCopy.formatted.html, /<a href="https:\/\/example\.test\//);
        assert.match(selectionCopy.formatted.html, /<table>/);
        assert.doesNotMatch(selectionCopy.formatted.html, /<button|md-code__bar|copy-test-id|style=|data-copy-test/);
        assert.doesNotMatch(selectionCopy.formatted.html, /#htp-file=|javascript:/);
        assert.match(selectionCopy.formatted.html, /<a>Invalid target<\/a>/);
        assert.match(selectionCopy.formatted.html, /href="C:\/repo\/main\.ts#L8"/);
        assert.match(selectionCopy.formatted.html, /href="file:\/\/\/C:\/repo\/main\.ts#L8"/);
        assert.equal(selectionCopy.formatted.text, selectionCopy.selectedText);
        assert.match(selectionCopy.formatted.text, /Before bold words and a link\./);
        assert.match(selectionCopy.formatted.text, /const copyValue = 42;/);
        assert.match(
            selectionCopy.row.html,
            /<table><tbody><tr>\s*<td>Gamma \| Delta<\/td>\s*<td>Epsilon<\/td>\s*<\/tr><\/tbody><\/table>/,
        );
        assert.match(selectionCopy.row.text.trim(), /^Gamma \| Delta\s+Epsilon$/);
        assert.equal(selectionCopy.cell.text, 'Gamma | Delta');
        assert.match(selectionCopy.cell.html, /<table><tbody><tr><td>Gamma \| Delta<\/td><\/tr><\/tbody><\/table>/);
        assert.equal(selectionCopy.listItem.text.trim(), 'Second copy item');
        assert.match(selectionCopy.listItem.html, /<ul>\s*<li>Second copy item<\/li>\s*<\/ul>/);
        assert.deepEqual(selectionCopy.partial, {
            handled: true,
            html: '<p><strong>words</strong></p>',
            text: 'words',
        });
        assert.match(selectionCopy.acrossBlocks.html, /<strong>words<\/strong>[\s\S]*<em>Next<\/em>/);
        assert.match(selectionCopy.acrossBlocks.text.trim(), /^words[\s\S]*Next$/);
        assert.deepEqual(selectionCopy.ordinary, { handled: false, html: '', text: '' });
        assert.equal(selectionCopy.editorText, 'Editor selection');
        assert.deepEqual(selectionCopy.editorCopy, { handled: false, html: '', text: '' });
        console.log('PASS: chat selections copy as formatted HTML and plain text');

        const taskLayout = await window.webContents.executeJavaScript(`(() => {
            const [short, long] = document.querySelectorAll('.htp-subagent pre');
            long.scrollTop = long.scrollHeight;
            return {
                shortFits: short.scrollHeight === short.clientHeight,
                longWraps: long.scrollWidth === long.clientWidth,
                endReachable: long.scrollTop > 0 &&
                    Math.abs(long.scrollTop + long.clientHeight - long.scrollHeight) <= 1,
            };
        })()`);
        assert.ok(taskLayout.shortFits, 'short subagent tasks fit without scrolling');
        assert.ok(taskLayout.longWraps, 'long subagent task lines wrap inside the panel');
        assert.ok(taskLayout.endReachable, 'the last line of a long subagent task is reachable by scrolling');
        console.log('PASS: long subagent tasks wrap and scroll inside the task panel');
        const subagentModels = await window.webContents.executeJavaScript(`(() => {
            return [...document.querySelectorAll('.htp-subagent > button')].slice(0, 2).map((button) => {
                const model = button.querySelector('.htp-subagent__model');
                return { name: model?.textContent, visible: Boolean(model?.clientWidth && model.clientWidth >= model.scrollWidth) };
            });
        })()`);
        assert.deepEqual(subagentModels, [
            { name: 'chatgpt/gpt-6.2-sol', visible: true },
            { name: 'zai-coding-plan/glm-5.4', visible: true },
        ]);
        const finalOutputs = await window.webContents.executeJavaScript(
            "[...document.querySelectorAll('.htp-subagent')].map((card) => card.querySelector('.htp-md')?.textContent.trim())",
        );
        assert.deepEqual(finalOutputs, [
            'Task complete.',
            'Task complete.',
            'Tool connection closed.',
            'Recorded failure.',
        ]);
        const toolCards = await window.webContents
            .executeJavaScript(`[...document.querySelectorAll('.htp-tool > button')].map(
            (card) => ({
                status: card.querySelector('.htp-tool__status')?.textContent.trim(),
                spinning: Boolean(card.querySelector('.htp-spinner')),
            })
        )`);
        assert.deepEqual(toolCards, [
            { status: 'Awaiting batch', spinning: false },
            { status: 'Running', spinning: true },
        ]);
    } finally {
        window.destroy();
        await server.close();
    }
}

run()
    .then(() => app.exit(0))
    .catch((error) => {
        console.error(error);
        app.exit(1);
    });
app.on('quit', () => rmSync(profile, { recursive: true, force: true }));
