import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { delay, observe, startRuntime } from './helpers/runtime.mjs';

const routerId = 'router:fixture';
const concrete = 'mock/scripted';
const alternate = 'mock/alternate';
const selection = { kind: 'router', routerId };

const yaml = (model = concrete, guidance = 'ROUTE_FLAG_A ROUTE_FLAG_B ROUTE_FLAG_C') => `version: 1
display-name: Fixture router
routes:
  - name: original
    model: [mock/does-not-exist, ${model}]
    guidance: ${guidance}
`;
const multiRouteYaml = `version: 1
display-name: Fixture router
routes:
  - name: first
    model: ${concrete}
    when: First kind of request
  - name: second
    model: ${alternate}
    when: Second kind of request
`;

async function fixture(context, source = yaml(), decisionMock = false, agentChoice) {
    const home = mkdtempSync(join(tmpdir(), 'htp-router-home-'));
    const data = mkdtempSync(join(tmpdir(), 'htp-router-data-'));
    const dir = join(home, '.agents', 'model-routers');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'fixture.model-router.yaml');
    writeFileSync(file, source);

    if (agentChoice !== undefined) {
        const agents = join(data, 'agents');
        mkdirSync(agents, { recursive: true });
        writeFileSync(
            join(agents, 'fixture.agent.md'),
            '---\nname: fixture\ndescription: Review changes to queue handling\n---\nFixture specialist instructions.',
        );
        writeFileSync(
            join(agents, 'manual.agent.md'),
            '---\nname: manual\ndescription: Manual selection only\ndisable-model-invocation: true\n---\nManual instructions.',
        );
    }

    const decisionCalls = join(data, 'decision-calls');
    const decisionReady = join(data, 'decision-ready');
    const decisionRequest = join(data, 'decision-request');
    const preload = join(data, 'decision-fixture.mjs');

    if (decisionMock) {
        // Stub only OpenAI's external decision transport; the installed OpenAI SDK, Mastra Classifier and runtime
        // dispatch/persistence code still run unchanged. A file acts as a latch across the isolated child process.
        writeFileSync(
            preload,
            `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    if (url !== 'https://api.openai.com/v1/decisions') return original(input, init);
    appendFileSync(${JSON.stringify(decisionCalls)}, 'call\\n');
    writeFileSync(${JSON.stringify(decisionRequest)}, init.body);
    if (!existsSync(${JSON.stringify(decisionReady)})) {
        return new Promise((resolve, reject) => {
            if (init.signal.aborted) reject(init.signal.reason);
            else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
    }
    const question = JSON.parse(init.body).questions[0];
    const choice = ${JSON.stringify(agentChoice ?? 'second')};
    const probabilities = question.choices.map(({ value }) => ({ value, probability: Number(value === choice) }));
    return Response.json({ model: 'gpt-6-luna', answers: [{ name: question.name, type: 'choice', choice, probabilities }], usage: { input_tokens: 4, output_tokens: 2 } });
};
`,
        );
    }

    const start = () =>
        startRuntime({
            env: {
                HOME: home,
                COPILOT_HOME: join(home, '.copilot'),
                HTP_DATA_DIR: data,
                OPENAI_API_KEY: decisionMock ? 'fixture-key' : '',
                TYPESAFE_AI_API_KEY: '',
                ANTHROPIC_API_KEY: '',
                GOOGLE_API_KEY: '',
                GOOGLE_GENERATIVE_AI_API_KEY: '',
            },
            nodeArgs: decisionMock ? ['--import', pathToFileURL(preload).href] : [],
        });
    let runtime = await start();
    context.after(async () => {
        if (runtime) {
            await runtime.stop();
        }

        rmSync(home, { recursive: true, force: true });
        rmSync(data, { recursive: true, force: true });
    });

    return {
        get runtime() {
            return runtime;
        },
        file,
        data,
        decisionCalls,
        decisionReady,
        decisionRequest,
        async restart() {
            await runtime.stop();
            runtime = undefined;
            runtime = await start();
        },
    };
}

function sessionOf(runtime, id) {
    return runtime.client.getAgentController('quick').session(id);
}

async function eventually(action, predicate, description) {
    for (const start = performance.now(); performance.now() - start < 15_000; await delay(50)) {
        const result = await action();

        if (predicate(result)) {
            return result;
        }
    }

    assert.fail(`Timed out waiting for ${description}`);
}

const getRouting = (runtime, id) => runtime.call('GET', `/htp/sessions/${id}/routing`);
const send = (runtime, id, content, steer = false, queue = false) =>
    runtime.call('POST', `/htp/sessions/${id}/messages`, { content, steer, queue }, { raw: true });
const getSummary = (runtime, id) => runtime.call('GET', `/htp/sessions/${id}`);
const select = (runtime, id, value) =>
    runtime.call('PUT', `/htp/sessions/${id}/selection`, { selection: value }, { raw: true });

async function turn(runtime, id, content) {
    assert.deepEqual(await runtime.call('POST', `/htp/sessions/${id}/resume`), { ok: true });

    const messages = async () => {
        const page = await sessionOf(runtime, id).listMessages(id);

        return Array.isArray(page) ? page : page.messages;
    };
    const existing = new Set((await messages()).map((message) => message.id));
    const observed = observe(runtime.client, 'quick', id);

    try {
        assert.equal((await send(runtime, id, content)).status, 200);
        const end = await observed.waitFor((event) => event.type === 'agent_end');
        assert.equal(end.reason, 'complete');
        const assistant = await eventually(
            async () => (await messages()).find((message) => message.role === 'assistant' && !existing.has(message.id)),
            Boolean,
            'new assistant response',
        );
        const text = assistant.content.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('');

        return { id: assistant.id, text };
    } finally {
        observed.close();
    }
}

test('fixed routing persists the snapshotted definition and per-response history across restart and a manual model switch', async (context) => {
    const env = await fixture(context);
    const listed = await env.runtime.call('GET', '/htp/model-routers');
    assert.deepEqual(
        listed.routers.map((router) => router.id),
        [routerId],
    );
    assert.ok(listed.issues.some((issue) => issue.modelId === 'mock/does-not-exist'));
    const classifiers = await env.runtime.call('GET', '/htp/classifier-models');
    assert.deepEqual(classifiers.models, [
        { id: 'typesafe-ai/jev-latest', displayName: 'Jev', provider: 'typesafe-ai', configured: false },
        { id: 'openai/gpt-6-luna', displayName: 'GPT-6 Luna', provider: 'openai', configured: false },
        {
            id: 'anthropic/claude-haiku-4-5-20251001',
            displayName: 'Claude Haiku 4.5',
            provider: 'anthropic',
            configured: false,
        },
        {
            id: 'google/gemini-decision-1',
            displayName: 'Gemini Decision 1',
            provider: 'google',
            configured: false,
        },
    ]);
    const created = await env.runtime.call('POST', '/htp/sessions', { selection });
    assert.deepEqual(created.selection, selection);
    assert.equal(created.modelId, concrete, 'the unavailable first model is skipped');
    assert.equal(created.routingDecision, undefined, 'route decision is deferred to the first user turn');
    const id = created.id;
    const first = await turn(env.runtime, id, '[mock:prompt-count] "ROUTE_FLAG_A"');
    assert.match(first.text, /"ROUTE_FLAG_A": 1/);
    const initial = await eventually(
        () => getRouting(env.runtime, id),
        (value) => value.turns.some((entry) => entry.messageId === first.id),
        'first routed response',
    );

    assert.equal(initial.decision.routeName, 'original');
    assert.equal(initial.decision.modelId, concrete);
    assert.equal(initial.decision.classification, undefined, 'single eligible route needs no classifier');

    writeFileSync(env.file, yaml(alternate, 'AFTER_EDIT_FLAG'));
    await env.restart();
    const resumed = await getSummary(env.runtime, id);
    assert.equal(resumed.routingDecision.modelId, concrete);
    const next = await turn(env.runtime, id, '[mock:prompt-count] "ROUTE_FLAG_B" "AFTER_EDIT_FLAG"');
    assert.match(next.text, /"ROUTE_FLAG_B": 1/);
    assert.match(next.text, /"AFTER_EDIT_FLAG": 0/);
    const beforeManual = await eventually(
        () => getRouting(env.runtime, id),
        (value) => value.turns.some((entry) => entry.messageId === next.id),
        'second routed response',
    );

    assert.equal(beforeManual.decision.modelId, concrete);

    // Exercise the existing Mastra model-switch API, not only the new picker route.
    await sessionOf(env.runtime, id).switchModel(alternate);
    const manual = await getRouting(env.runtime, id);
    assert.deepEqual(manual.selection, { kind: 'model', modelId: alternate });
    assert.equal(manual.decision, undefined);
    const last = await turn(env.runtime, id, '[mock:prompt-count] "ROUTE_FLAG_C"');
    assert.match(last.text, /"ROUTE_FLAG_C": 0/);
    const history = await getRouting(env.runtime, id);
    assert.equal(history.turns.find((entry) => entry.messageId === first.id)?.decision.modelId, concrete);
    assert.equal(history.turns.find((entry) => entry.messageId === next.id)?.decision.routeName, 'original');
    assert.equal(
        history.turns.some((entry) => entry.messageId === last.id),
        false,
    );
});

test(
    'router selection and automatic concrete-model resolution leave API and persisted selection totals unchanged',
    { timeout: 60000 },
    async (context) => {
        const env = await fixture(context, multiRouteYaml, true);
        const { runtime } = env;
        await runtime.call('PUT', '/htp/settings', { classifierModelId: 'openai/gpt-6-luna' });

        // Seed unequal, nonzero totals through the real counting API so missing/reset state cannot satisfy the oracle.
        for (const modelId of [concrete, concrete, alternate]) {
            await runtime.call('POST', '/htp/models/selections', { modelId });
        }

        const assertTotals = async () => {
            const { models } = await runtime.call('GET', '/htp/models');
            assert.deepEqual(
                [concrete, alternate].map((id) => models.find((model) => model.id === id).useCount),
                [2, 1],
            );
            assert.deepEqual(JSON.parse(readFileSync(join(env.data, 'model-usage.json'), 'utf8')), {
                [concrete]: 2,
                [alternate]: 1,
            });
        };
        const { id } = await runtime.call('POST', '/htp/sessions', { modelId: concrete });
        await assertTotals();
        assert.equal((await select(runtime, id, selection)).status, 200);
        const selected = await getSummary(runtime, id);
        assert.deepEqual(selected.selection, selection);
        assert.equal(selected.modelId, concrete);
        await assertTotals();

        // Only the external classifier transport is faked by fixture(); dispatch, switching and persistence are real.
        writeFileSync(env.decisionReady, 'ready');
        await turn(runtime, id, '[mock:prompt-count] "first routed turn"');
        const resolved = await getSummary(runtime, id);
        assert.equal(resolved.modelId, alternate, 'routing must actually switch away from the placeholder model');
        assert.equal(resolved.routingDecision.modelId, alternate);
        assert.deepEqual(resolved.selection, selection);
        await assertTotals();
    },
);

test('a multi-route session without a classifier fails before dispatch and remains unrouted', async (context) => {
    const { runtime } = await fixture(context, multiRouteYaml);
    const created = await runtime.call('POST', '/htp/sessions', { selection });
    assert.deepEqual(created.selection, selection);
    const response = await send(runtime, created.id, 'Do not dispatch without configuration');
    assert.equal(response.status, 400);
    assert.match(JSON.stringify(response.body), /decision model in Settings/i);
    const routing = await getRouting(runtime, created.id);
    assert.equal(routing.decision, undefined);
    assert.deepEqual(routing.turns, []);
    const page = await sessionOf(runtime, created.id).listMessages(created.id);
    assert.deepEqual(Array.isArray(page) ? page : page.messages, []);
});

test('Agent Router selects an eligible custom mode once and keeps the selected model', async (context) => {
    const env = await fixture(context, yaml(), true, 'agent:fixture');
    const { runtime } = env;
    const { id } = await runtime.call('POST', '/htp/sessions', { modeId: 'agent-router', modelId: concrete });
    const unconfigured = await send(runtime, id, 'Review a queue change');
    assert.equal(unconfigured.status, 400);
    assert.match(JSON.stringify(unconfigured.body), /Agent Router classifier model/);
    assert.equal((await getSummary(runtime, id)).modeId, 'agent-router');

    await runtime.call('PUT', '/htp/settings', { agentRouterClassifierModelId: 'openai/gpt-6-luna' });
    const pending = send(runtime, id, 'Cancelled request to review a queue change');
    await eventually(() => existsSync(env.decisionCalls), Boolean, 'agent classifier request');
    assert.equal((await runtime.call('POST', `/htp/sessions/${id}/abort`, undefined, { raw: true })).status, 200);
    assert.equal((await pending).status, 409);
    assert.equal((await getSummary(runtime, id)).modeId, 'agent-router');

    writeFileSync(env.decisionReady, 'ready');
    const request = 'Review a queue change. [mock:prompt-count] "Fixture specialist instructions."';
    assert.match((await turn(runtime, id, request)).text, /"Fixture specialist instructions\.": 1/);
    const choices = JSON.parse(readFileSync(env.decisionRequest, 'utf8')).questions[0].choices;
    assert.ok(
        choices.some(
            ({ value, description }) =>
                value === 'agent:fixture' && description.includes('Review changes to queue handling'),
        ),
    );
    assert.ok(!choices.some(({ value }) => value === 'agent-router' || value === 'agent:manual'));
    assert.equal((await getSummary(runtime, id)).modeId, 'agent:fixture');
    assert.equal((await getSummary(runtime, id)).modelId, concrete);
    await turn(runtime, id, 'Follow-up');
    assert.equal(readFileSync(env.decisionCalls, 'utf8'), 'call\ncall\n');
});

test('implicit custom-agent defaults remain implicit and cannot replace an explicit router or model choice', async (context) => {
    const { runtime } = await fixture(context);
    const { id } = await runtime.call('POST', '/htp/sessions', {});
    const model = (modelId) => ({ kind: 'model', modelId });
    const implicit = (modelId) =>
        runtime.call(
            'PUT',
            `/htp/sessions/${id}/selection`,
            { selection: model(modelId), implicit: true },
            { raw: true },
        );

    assert.equal((await implicit(alternate)).status, 200);
    assert.equal((await getSummary(runtime, id)).modelId, alternate);
    assert.equal((await getSummary(runtime, id)).selection, undefined);
    assert.equal((await implicit(concrete)).status, 200);
    assert.equal((await getSummary(runtime, id)).modelId, concrete);
    assert.equal((await getSummary(runtime, id)).selection, undefined);

    // Native SDK model switching still preserves the optional thinking level on an explicit concrete selection.
    const sdk = sessionOf(runtime, id);
    await sdk.switchModel(concrete, { thinkingLevel: 'high' });
    assert.equal((await sdk.state()).settings.thinkingLevel, 'high');
    assert.equal((await implicit(alternate)).status, 200);
    assert.equal((await getSummary(runtime, id)).modelId, concrete);
    assert.deepEqual((await getSummary(runtime, id)).selection, model(concrete));

    assert.equal((await select(runtime, id, selection)).status, 200);
    assert.equal((await sdk.state()).settings.thinkingLevel, undefined);
    assert.equal((await implicit(alternate)).status, 200);
    assert.deepEqual((await getSummary(runtime, id)).selection, selection);
    assert.equal((await getSummary(runtime, id)).modelId, concrete);
});

test('cancelled classification dispatches no turn; retry selects the classified route and fixed turns do not classify again', async (context) => {
    const env = await fixture(context, multiRouteYaml, true);
    const { runtime } = env;
    assert.equal(
        (await runtime.call('PUT', '/htp/settings', { classifierModelId: 'openai/gpt-6-luna' }, { raw: true })).status,
        200,
    );
    const { id } = await runtime.call('POST', '/htp/sessions', { selection });
    const pending = send(runtime, id, 'Cancelled classifier request');
    await eventually(() => existsSync(env.decisionCalls), Boolean, 'classifier request to reach the provider');
    assert.equal((await runtime.call('POST', `/htp/sessions/${id}/abort`, undefined, { raw: true })).status, 200);
    assert.equal((await pending).status, 409);
    const cancelled = await getRouting(runtime, id);
    assert.equal(cancelled.decision, undefined);
    assert.deepEqual(cancelled.turns, []);
    const page = await sessionOf(runtime, id).listMessages(id);
    assert.deepEqual(Array.isArray(page) ? page : page.messages, []);

    writeFileSync(env.decisionReady, 'ready');
    const first = await turn(runtime, id, '[mock:prompt-count] "irrelevant"');
    const decision = (await getRouting(runtime, id)).decision;
    assert.equal(decision.routeName, 'second');
    assert.equal(decision.modelId, alternate);
    assert.equal(decision.classification.usage.totalTokens, 6);
    const next = await turn(runtime, id, '[mock:prompt-count] "a different prompt"');
    const history = await eventually(
        () => getRouting(runtime, id),
        (value) => value.turns.some((entry) => entry.messageId === next.id),
        'second response',
    );

    assert.equal(history.turns.find((entry) => entry.messageId === first.id)?.decision.modelId, alternate);
    assert.equal(history.turns.find((entry) => entry.messageId === next.id)?.decision.modelId, alternate);
    assert.equal(
        readFileSync(env.decisionCalls, 'utf8'),
        'call\ncall\n',
        'one cancelled classification and one successful classification',
    );
});

test('a busy routed session rejects model changes and retains the decision for concurrent messages', async (context) => {
    const { runtime } = await fixture(context);
    const { id } = await runtime.call('POST', '/htp/sessions', { selection });
    const observed = observe(runtime.client, 'quick', id);

    try {
        assert.equal((await send(runtime, id, '[mock:slow]')).status, 200);
        await observed.waitFor((event) => event.type === 'message_update' && event.event.type === 'text-delta');
        const rejected = await select(runtime, id, { kind: 'model', modelId: alternate });
        assert.equal(rejected.status, 409);
        assert.equal((await send(runtime, id, 'Queued fixture direction', false, true)).status, 200);
        await observed.waitFor((event) => event.type === 'follow_up_queued' && event.count === 1);
        assert.equal((await send(runtime, id, 'Steering fixture direction', true)).status, 200);
        const replies = await eventually(
            async () => {
                const page = await sessionOf(runtime, id).listMessages(id);

                return (Array.isArray(page) ? page : page.messages)
                    .filter((message) => message.role === 'assistant')
                    .map((message) => ({
                        id: message.id,
                        text: message.content.parts
                            .filter((part) => part.type === 'text')
                            .map((part) => part.text)
                            .join(''),
                    }));
            },
            (messages) =>
                messages.some((message) => message.text.includes('Steering fixture direction')) &&
                messages.some((message) => message.text.includes('Queued fixture direction')),
            'both steering and queued responses',
        );
        const routing = await getRouting(runtime, id);
        assert.deepEqual(routing.selection, selection);
        assert.equal(routing.decision.modelId, concrete);
        const directions = replies.filter((message) => /(?:Steering|Queued) fixture direction/.test(message.text));
        const reply = await eventually(
            () => getRouting(runtime, id),
            (value) => directions.every((direction) => value.turns.some((entry) => entry.messageId === direction.id)),
            'both routed responses',
        );

        assert.ok(reply.turns.every((entry) => entry.decision.modelId === concrete));
    } finally {
        observed.close();
    }
});
