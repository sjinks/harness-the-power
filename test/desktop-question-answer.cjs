const assert = require('node:assert/strict');
const console = require('node:console');
const { clearTimeout, setTimeout } = require('node:timers');
const { app, BrowserWindow } = require('electron');

// Render the real transcript. Deferred responses let the test inspect the card before and after acknowledgment.
const fixture = `
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Transcript } from '/src/renderer/components/Transcript.tsx';
import { Store } from '/src/renderer/state/store.ts';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const root = createRoot(document.querySelector('main'));
const view = {
    status: 'live',
    display: {
        pendingSuspensions: {
            question: { toolCallId: 'question', toolName: 'ask_user',
                suspendPayload: { question: 'Which color?', options: [{ label: 'Amber' }, { label: 'Cyan' }] } },
        },
    },
    messages: [], liveMessages: [], routing: { turns: [] }, permissions: {}, tasks: [], queuedMessages: [],
};
let response;
const answers = [];
const handoffAnswers = [];
const connection = {
    threadId: 'question-thread',
    respond(_id, answer) {
        answers.push(answer);
        response = Promise.withResolvers();
        return response.promise;
    },
    decideHandoff(runId, choice) {
        handoffAnswers.push([runId, choice]);
        response = Promise.withResolvers();
        return response.promise;
    },
};
const toasts = [];
const store = new Store({ sessionActions: new Map() });
const app = {
    store,
    get state() { return store.state; },
    toast: (...args) => toasts.push(args),
    api: { plan: async () => ({ plan: 'A plan' }) },
};
export const setSessionAction = (threadId) => act(() => {
    store.set({ sessionActions: threadId ? new Map([[threadId, 'archive']]) : new Map() });
});
export const mount = (key, tool) => act(() => {
    const display = tool
        ? { pendingSuspensions: { decision: { toolCallId: 'decision', toolName: tool, suspendPayload: { path: 'plan.md' } } } }
        : view.display;
    root.render(createElement(Transcript, { key, view: { ...view, display }, app, connection }));
});
export const click = (index) => act(() => document.querySelectorAll('.htp-option')[index].click());
export const mountHandoff = (running) => act(() => {
    const current = {
        id: 'plan-run', modeId: 'agent:planner', state: running ? 'running' : 'complete',
        handoff: { message: 'Ready for review?', choices: [
            { label: 'Review', agentName: 'Reviewer', modeId: 'agent:reviewer',
                modelId: 'mock/alternate', prompt: 'Review the plan for missing tests.' },
        ] },
    };
    root.render(createElement(Transcript, { key: 'handoff', view: {
        ...view, display: null, modeId: 'agent:planner', running, runStatus: {current, stops: []},
    }, app, connection }));
});
const handoff = () => document.querySelector('[aria-label="Agent handoff"]');
export const handoffClick = (...indexes) => act(() => {
    const buttons = handoff().querySelectorAll('button');
    for (const index of indexes) buttons[index].click();
});
export const handoffCard = () => ({
    text: handoff()?.textContent,
    controls: [...(handoff()?.querySelectorAll('button') ?? [])].map((button) => button.disabled),
    answers: [...handoffAnswers],
});
const decisionButtons = () => [...document.querySelectorAll('main button')]
    .filter((button) => ['Continue', 'Decline', 'Approve and build'].includes(button.textContent.trim()));
export const decide = (...indexes) => act(() => {
    for (const index of indexes) decisionButtons()[index].click();
});
export const decision = () => ({ disabled: decisionButtons().map((button) => button.disabled),
    answers: [...answers], toasts: [...toasts] });
export const settle = (result) => act(() => {
    if (result === 'network error') response.reject(new Error('Connection dropped'));
    else response.resolve(result);
});
export function card() {
    const question = document.querySelector('[aria-label="Question from the agent"]');
    return {
        status: question.querySelector('.cyber-card__header [role="status"]').textContent.trim(),
        alert: question.querySelector('[role="alert"]')?.textContent,
        text: question.textContent,
        disabled: [...question.querySelectorAll('button, input')].map((control) => control.disabled),
        answers: [...answers],
    };
}
`;

async function run() {
    await app.whenReady();
    const { createServer } = await import('vite');
    const server = await createServer({
        configFile: false,
        appType: 'custom',
        server: { host: '127.0.0.1', port: 0, hmr: false },
        plugins: [
            {
                name: 'question-answer-fixture',
                resolveId: (id) => (id === '/__question.js' ? '\0question-answer.js' : undefined),
                load: (id) => (id === '\0question-answer.js' ? fixture : undefined),
                configureServer(server) {
                    server.middlewares.use('/', (request, response, next) => {
                        if (request.url !== '/') return next();
                        response.setHeader('Content-Type', 'text/html');
                        response.end('<!doctype html><main></main>');
                    });
                },
            },
        ],
    });
    const window = new BrowserWindow({ show: false });
    const execute = (source) => window.webContents.executeJavaScript(source);
    const read = () => execute('fixture.card()');
    const locked = [true, true, true, true];

    try {
        await server.listen();
        await window.loadURL(server.resolvedUrls.local[0]);
        await execute("import('/__question.js').then((module) => { window.fixture = module; })");
        await execute('fixture.mount("first")');
        await execute('fixture.setSessionAction("another-thread")');
        assert.deepEqual((await read()).disabled, [false, false, false, false]);
        await execute('fixture.setSessionAction("question-thread")');
        assert.deepEqual((await read()).disabled, locked);
        await execute('fixture.click(0)');
        assert.deepEqual((await read()).answers, []);
        await execute('fixture.setSessionAction()');
        assert.deepEqual((await read()).disabled, [false, false, false, false]);

        await execute('fixture.click(0)');
        let card = await read();
        assert.equal(card.status, 'Sending answer…');
        assert.deepEqual(card.disabled, locked);
        await execute('fixture.click(1)');
        assert.deepEqual((await read()).answers, ['Amber']);

        await execute('fixture.settle("network error")');
        card = await read();
        assert.match(card.alert, /Connection dropped/);
        assert.deepEqual(card.disabled, [false, false, false, false]);

        await execute('fixture.click(1)');
        card = await read();
        assert.equal(card.alert, undefined);
        assert.equal(card.status, 'Sending answer…');
        await execute('fixture.settle("sent")');
        card = await read();
        assert.equal(card.status, 'Answer sent');
        assert.deepEqual(card.disabled, locked);
        assert.deepEqual(card.answers, ['Amber', 'Cyan']);

        await execute('fixture.mount("second")');
        await execute('fixture.click(0)');
        await execute('fixture.settle("unavailable")');
        card = await read();
        assert.match(card.text, /This question is no longer waiting for an answer/);
        assert.equal(card.status, '');
        assert.deepEqual(card.disabled, locked);

        await execute('fixture.mount("access", "request_access")');
        await execute('fixture.decide(0, 1)');
        let decision = await execute('fixture.decision()');
        assert.deepEqual(decision.answers, ['Amber', 'Cyan', 'Amber', 'Yes']);
        assert.deepEqual(decision.disabled, [true, true]);
        await execute('fixture.settle("network error")');
        decision = await execute('fixture.decision()');
        assert.deepEqual(decision.disabled, [false, false]);
        assert.deepEqual(decision.toasts, [['error', 'Could not submit your response', 'Connection dropped']]);
        await execute('fixture.decide(1)');
        await execute('fixture.settle("sent")');
        decision = await execute('fixture.decision()');
        assert.deepEqual(decision.disabled, [true, true]);
        assert.deepEqual(decision.answers, ['Amber', 'Cyan', 'Amber', 'Yes', 'No']);
        assert.equal(decision.toasts.length, 1);

        await execute('fixture.mount("plan", "submit_plan")');
        await execute('fixture.decide(0, 0)');
        decision = await execute('fixture.decision()');
        assert.deepEqual(decision.disabled, [true]);
        assert.deepEqual(decision.answers.slice(5), [{ action: 'approved', feedback: '' }]);
        await execute('fixture.settle("sent")');

        const handoff = () => execute('fixture.handoffCard()');
        await execute('fixture.mountHandoff(true)');
        assert.equal((await handoff()).text, undefined);
        await execute('fixture.mountHandoff(false)');
        const offer = await handoff();
        assert.match(offer.text, /Ready for review\?/);
        assert.match(offer.text, /Reviewer · mock\/alternate/);
        assert.match(offer.text, /Review the plan for missing tests\./);
        await execute('fixture.handoffClick(0, 1)');
        assert.deepEqual((await handoff()).answers, [['plan-run', 0]]);
        assert.deepEqual((await handoff()).controls, [true, true]);
        await execute('fixture.settle("network error")');
        assert.match((await handoff()).text, /Connection dropped/);
        assert.deepEqual((await handoff()).controls, [false, false]);
        await execute('fixture.handoffClick(1)');
        assert.deepEqual((await handoff()).answers, [
            ['plan-run', 0],
            ['plan-run', null],
        ]);
        await execute('fixture.settle("sent")');
    } finally {
        window.destroy();
        await server.close();
    }
}

const timeout = setTimeout(() => {
    console.error('Question answer test timed out');
    app.exit(1);
}, 30_000);

run()
    .then(() => app.exit(0))
    .catch((error) => {
        console.error(error);
        app.exit(1);
    })
    .finally(() => clearTimeout(timeout));
