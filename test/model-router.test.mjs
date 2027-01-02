import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { automaticModelRouting } from '../dist/shared/model-router.js';
import { routerHistory, routerPromptText } from '../dist/runtime/workspace/router-continuity.js';
import {
    CONTINUATION_PROMPT,
    FILE_CONTEXT_NOTICE,
    GOAL_CONTINUATION_PROMPT,
    MERGERY_BACKGROUND_AUTHOR_ID,
    MERGERY_BACKGROUND_PREFIX,
    MERGERY_BACKGROUND_SUFFIX,
} from '../dist/runtime/prompts/guidance.js';
import { discoverModelRouters } from '../dist/runtime/customizations/model-routers.js';
import {
    createRouterClassifier,
    eligibleModelRoutes,
    resolveFixedModelRouter,
    resolveModelRouter,
} from '../dist/runtime/model-router.js';

const { Headers, Response } = globalThis;

const validYaml = `version: 1
display-name: Daily Driver
description: Everyday requests
guidance: Prefer the route suited to the actual task.
routes:
  - name: implementation
    model: [openai/gpt-5.2, openai/gpt-5.1]
    effort: high
    when: Multi-step implementations.
    examples: [Refactor a module.]
    guidance: Verify edits.
  - name: quick
    model: openai/gpt-4o
    when: Simple questions.
`;

async function fixture(context) {
    const home = await mkdtemp(join(tmpdir(), 'htp-model-router-'));
    const copilotHome = join(home, '.copilot');
    const agentsDir = join(home, '.agents', 'model-routers');
    const copilotDir = join(copilotHome, 'model-routers');
    await mkdir(agentsDir, { recursive: true });
    await mkdir(copilotDir, { recursive: true });
    context.after(() => rm(home, { recursive: true, force: true }));

    return { home, copilotHome, agentsDir, copilotDir };
}

test('discovery reads actual YAML, derives ID from filename, normalizes models and defaults to disabled switching', async (context) => {
    const sources = await fixture(context);
    const path = join(sources.agentsDir, 'daily.model-router.yaml');
    await writeFile(path, validYaml);
    await writeFile(join(sources.agentsDir, 'ignored.yaml'), validYaml);
    const discovered = discoverModelRouters(sources);
    assert.deepEqual(discovered.diagnostics, []);
    assert.deepEqual(discovered.files, [path]);
    assert.equal(discovered.routers.length, 1);
    assert.deepEqual(discovered.routers[0], {
        id: 'router:daily',
        displayName: 'Daily Driver',
        description: 'Everyday requests',
        guidance: 'Prefer the route suited to the actual task.',
        path,
        relativePath: '~/.agents/model-routers/daily.model-router.yaml',
        switching: false,
        routes: [
            {
                name: 'implementation',
                models: ['openai/gpt-5.2', 'openai/gpt-5.1'],
                effort: 'high',
                when: 'Multi-step implementations.',
                examples: ['Refactor a module.'],
                guidance: 'Verify edits.',
            },
            { name: 'quick', models: ['openai/gpt-4o'], when: 'Simple questions.' },
        ],
    });
});

test('invalid files are excluded and diagnosed individually, while valid unavailable IDs remain selectable', async (context) => {
    const sources = await fixture(context);
    const excessiveRoutes = Array.from(
        { length: 11 },
        (_, i) => `  - name: route-${i}\n    model: openai/gpt-5.1\n    when: Example ${i}`,
    ).join('\n');
    const malformed = [
        ['bad-yaml', 'routes: [', /Cannot read model router/],
        ['version', validYaml.replace('version: 1', 'version: 2'), /version:/],
        ['switching', validYaml.replace('version: 1', 'version: 1\nswitching: automatic'), /switching:/],
        ['empty-models', validYaml.replace('[openai/gpt-5.2, openai/gpt-5.1]', '[]'), /routes\.0\.model/],
        ['duplicate-names', validYaml.replace('name: quick', 'name: implementation'), /Duplicate route name/],
        ['missing-when', validYaml.replace('    when: Simple questions.\n', ''), /Required for multiple routes/],
        ['blank-when', validYaml.replace('when: Simple questions.', 'when: " "'), /Required for multiple routes/],
        ['nested', validYaml.replace('openai/gpt-4o', 'router:daily'), /routes\.1\.model/],
        ['empty-name', validYaml.replace('display-name: Daily Driver', 'display-name: " "'), /display-name:/],
        ['empty-routes', 'version: 1\ndisplay-name: Empty\nroutes: []', /routes:/],
        ['too-many', `version: 1\ndisplay-name: Big\nroutes:\n${excessiveRoutes}`, /routes:/],
    ];

    for (const [name, contents] of malformed) {
        await writeFile(join(sources.agentsDir, `${name}.model-router.yaml`), contents);
    }

    await writeFile(
        join(sources.copilotDir, 'offline.model-router.yaml'),
        'version: 1\ndisplay-name: Offline\nroutes:\n  - name: local\n    model: ollama/missing:5b\n',
    );
    const discovered = discoverModelRouters(sources);
    assert.deepEqual(
        discovered.routers.map((router) => router.id),
        ['router:offline'],
    );

    for (const [name, , expected] of malformed) {
        const path = join(sources.agentsDir, `${name}.model-router.yaml`);
        assert.ok(discovered.files.includes(path), 'invalid files participate in refresh fingerprints');
        assert.match(
            discovered.diagnostics
                .filter((diagnostic) => diagnostic.path === path)
                .map((diagnostic) => diagnostic.message)
                .join('\n'),
            expected,
        );
    }
});

test('discovery accepts exactly ten routes and empty optional text in a single-route router', async (context) => {
    const sources = await fixture(context);
    const tenRoutes = Array.from(
        { length: 10 },
        (_, i) => `  - name: route-${i}\n    model: openai/gpt-5.1\n    when: Example ${i}`,
    ).join('\n');

    await writeFile(
        join(sources.agentsDir, 'ten.model-router.yaml'),
        `version: 1\ndisplay-name: Ten\nroutes:\n${tenRoutes}`,
    );
    await writeFile(
        join(sources.agentsDir, 'single.model-router.yaml'),
        'version: 1\ndisplay-name: Single\ndescription: ""\nroutes:\n  - name: only\n    model: openai/gpt-5.1\n    when: ""\n    guidance: ""\n',
    );
    const result = discoverModelRouters(sources);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(
        result.routers.map(({ id, routes }) => [id, routes.length]),
        [
            ['router:single', 1],
            ['router:ten', 10],
        ],
    );
});

test('Agents wins duplicate filename identity regardless of display name and shadowed files are reported', async (context) => {
    const sources = await fixture(context);
    const winner = join(sources.agentsDir, 'daily.model-router.yaml');
    const shadowed = join(sources.copilotDir, 'daily.model-router.yaml');
    await writeFile(winner, validYaml);
    await writeFile(shadowed, validYaml.replace('Daily Driver', 'Copilot Driver'));
    const discovered = discoverModelRouters(sources);
    assert.deepEqual(
        discovered.routers.map(({ displayName, path }) => [displayName, path]),
        [['Daily Driver', winner]],
    );
    assert.deepEqual(discovered.diagnostics, [
        { path: shadowed, routerId: 'router:daily', message: `Shadowed by ${winner}` },
    ]);
    await writeFile(winner, 'invalid: [');
    const invalid = discoverModelRouters(sources);
    assert.deepEqual(
        invalid.routers,
        [],
        'a broken higher-priority definition must not silently switch to another file',
    );
});

const router = {
    id: 'router:daily',
    displayName: 'Daily',
    path: '/synthetic/router.model-router.yaml',
    switching: 'fixed',
    guidance: 'Prefer quick for simple tasks.',
    routes: [
        {
            name: 'implementation',
            models: ['openai/gpt-5.2', 'openai/gpt-5.1'],
            effort: 'high',
            when: 'Multi-step tasks.',
            examples: ['Refactor.'],
            guidance: 'Run tests.',
        },
        { name: 'quick', models: ['openai/gpt-4o'], when: 'Small tasks.', guidance: 'Be brief.' },
    ],
};
const allModels = ['openai/gpt-5.2', 'openai/gpt-5.1', 'openai/gpt-4o'].map((id) => ({ id, hasApiKey: true }));

test('catalog eligibility respects model preference order and skips unavailable, uncredentialed and incompatible candidates', () => {
    const varied = {
        ...router,
        routes: [
            { ...router.routes[0], models: ['ollama/missing', 'openai/gpt-4o', 'openai/gpt-5.2', 'openai/gpt-5.1'] },
        ],
    };
    const catalog = [...allModels].map((model) =>
        model.id === 'openai/gpt-5.2' ? { ...model, hasApiKey: false } : model,
    );
    const { eligible, diagnostics } = eligibleModelRoutes(varied, catalog);
    assert.deepEqual(
        eligible.map(({ modelId, availableModelIds }) => [modelId, availableModelIds]),
        [['openai/gpt-5.1', ['openai/gpt-5.1']]],
    );
    assert.deepEqual(
        diagnostics.map(({ modelId, message }) => [modelId, message]),
        [
            ['ollama/missing', 'Model ollama/missing is unavailable in the catalog'],
            ['openai/gpt-4o', 'openai/gpt-4o does not support reasoning effort high'],
            ['openai/gpt-5.2', 'No credentials are configured for openai/gpt-5.2'],
        ],
    );
});

test('one eligible route needs no classifier, resolves its concrete model, and does not invent an absent effort', async () => {
    const result = await resolveModelRouter({
        router,
        models: [allModels[2]],
        message: 'A task',
        classifier: () => assert.fail('Unexpected classifier'),
    });

    assert.equal(result.routeName, 'quick');
    assert.equal(result.modelId, 'openai/gpt-4o');
    assert.equal(result.effort, undefined);
    assert.equal(result.guidance, 'Be brief.');
    assert.equal(result.classification, undefined);
});

test('no-match selects the first eligible route, and a user route named like the escape choice remains selectable', async () => {
    const varied = {
        ...router,
        routes: [
            { name: 'offline', models: ['ollama/missing'], when: 'Offline task' },
            router.routes[0],
            { ...router.routes[1], name: '__no_match__' },
        ],
    };
    const decide = (choice) =>
        resolveModelRouter({
            router: varied,
            models: allModels,
            message: 'Task',
            classifier: classifier(async ({ criteria }) => {
                assert.deepEqual(Object.keys(criteria), ['implementation', '__no_match__', '__no_match___']);

                return { answer: { type: 'choice', choice } };
            }),
        });
    const matched = await decide('__no_match__');
    assert.equal(matched.routeName, '__no_match__');
    assert.equal(matched.modelId, 'openai/gpt-4o');
    assert.equal(matched.fallbackReason, undefined);
    const fallback = await decide('__no_match___');
    assert.equal(fallback.routeName, 'implementation');
    assert.equal(fallback.modelId, 'openai/gpt-5.2');
    assert.equal(fallback.fallbackReason, 'no-match');
});

test('no eligible model and missing multi-route classifier report actionable configuration errors', async () => {
    await assert.rejects(
        resolveModelRouter({
            router,
            models: [],
            message: 'Task',
            classifier: () => assert.fail('Unexpected classifier'),
        }),
        /No eligible model.*Daily/,
    );
    await assert.rejects(
        resolveModelRouter({ router, models: allModels, message: 'Task' }),
        /decision model in Settings/,
    );
});

function classifier(decide) {
    return () => ({ modelId: 'openai/gpt-6-luna', decide });
}

test('selection sends the current bounded message and criteria, excludes execution guidance, and applies the matching route', async () => {
    const message = 'x'.repeat(18000);
    const result = await resolveModelRouter({
        router,
        models: allModels,
        message,
        classifier: classifier(async (request) => {
            assert.equal(request.message, 'x'.repeat(16000));
            assert.deepEqual(request.criteria, {
                implementation: 'Multi-step tasks.\nExample: Refactor.',
                quick: 'Small tasks.',
                __no_match__: 'No eligible route fits the current request.',
            });
            assert.match(request.instructions, /Prefer quick for simple tasks/);
            assert.doesNotMatch(request.instructions, /Run tests|Be brief/);

            return {
                answer: { type: 'choice', choice: 'implementation' },
                usage: { inputTokens: 42, outputTokens: 3, totalTokens: 45 },
            };
        }),
    });

    assert.equal(result.routeName, 'implementation');
    assert.equal(result.modelId, 'openai/gpt-5.2');
    assert.equal(result.effort, 'high');
    assert.equal(result.guidance, 'Run tests.');
    assert.equal(result.fallbackReason, undefined);
    assert.deepEqual(result.classification.usage, { inputTokens: 42, outputTokens: 3, totalTokens: 45 });
    assert.ok(result.classification.durationMs >= 0);
});

for (const [description, decide, reason] of [
    ['no match', async () => ({ answer: { type: 'choice', choice: '__no_match__' } }), 'no-match'],
    ['refusal', async () => ({ answer: { type: 'refusal' } }), 'refusal'],
    ['unknown choice', async () => ({ answer: { type: 'choice', choice: 'other' } }), 'invalid-response'],
    ['malformed response', async () => ({ answer: { type: 'unexpected' } }), 'invalid-response'],
    ['missing response', async () => undefined, 'invalid-response'],
    ['null answer', async () => ({ answer: null }), 'invalid-response'],
    [
        'provider failure',
        async () => {
            throw new Error('Service offline');
        },
        'provider-error',
    ],
    ['timeout', async () => new Promise(() => {}), 'timeout'],
]) {
    test(`${description} selects first eligible fallback with a distinct reason`, async () => {
        const result = await resolveModelRouter({
            router,
            models: allModels,
            message: 'Task',
            classifier: classifier(decide),
            timeoutMs: 50,
        });

        assert.equal(result.routeName, 'implementation');
        assert.equal(result.modelId, 'openai/gpt-5.2');
        assert.equal(result.fallbackReason, reason);
    });
}

test('cancellation rejects a classification in progress rather than resolving a fallback', async () => {
    const controller = new AbortController();
    const reason = new Error('User cancelled');
    let started;
    const ready = new Promise((resolve) => {
        started = resolve;
    });
    const pending = resolveModelRouter({
        router,
        models: allModels,
        message: 'Task',
        signal: controller.signal,
        classifier: classifier(async () => {
            started();

            return new Promise(() => {});
        }),
    });

    await ready;
    controller.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
});

test('a fixed route keeps its previous model when eligible, switches only within the route on outage, and refuses cross-route fallback', async () => {
    const initial = await resolveModelRouter({ router, models: [allModels[1]], message: 'Task' });
    assert.equal(initial.modelId, 'openai/gpt-5.1');
    const retained = resolveFixedModelRouter({ router, models: allModels, decision: initial });
    assert.equal(retained.modelId, 'openai/gpt-5.1');
    const switched = resolveFixedModelRouter({ router, models: [allModels[0], allModels[2]], decision: retained });
    assert.equal(switched.routeName, 'implementation');
    assert.equal(switched.modelId, 'openai/gpt-5.2');
    assert.equal(switched.fallbackReason, 'model-unavailable');
    assert.throws(
        () => resolveFixedModelRouter({ router, models: [allModels[2]], decision: switched }),
        /No eligible model remains for fixed route.*implementation/,
    );
});

test('decision factory validates each supported provider and required credentials without contacting them', (context) => {
    const envKeys = [
        'TYPESAFE_AI_API_KEY',
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GOOGLE_API_KEY',
        'GOOGLE_GENERATIVE_AI_API_KEY',
    ];
    const original = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    for (const key of envKeys) delete process.env[key];
    context.after(() => {
        for (const key of envKeys) {
            if (original[key] === undefined) delete process.env[key];
            else process.env[key] = original[key];
        }
    });
    context.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected provider request'));
    assert.equal(createRouterClassifier(undefined), undefined);
    assert.throws(() => createRouterClassifier('chatgpt/gpt-6-luna'), /supported model router decision model/);

    for (const [id, provider] of [
        ['typesafe-ai/jev-latest', 'typesafe-ai'],
        ['openai/gpt-6-luna', 'openai'],
        ['anthropic/claude-haiku-4-5-20251001', 'anthropic'],
        ['google/gemini-decision-1', 'google'],
    ]) {
        assert.throws(
            () => createRouterClassifier(id),
            new RegExp(
                provider === 'typesafe-ai' ? 'Configure a TypeSafe AI API key' : `Configure a ${provider} API key`,
            ),
        );
    }
});

for (const { provider, model, endpoint, header, envKeys, response } of [
    {
        provider: 'typesafe-ai',
        model: 'jev-latest',
        endpoint: 'https://api.typesafe.ai/v1/systemone',
        header: 'authorization',
        envKeys: ['TYPESAFE_AI_API_KEY'],
        response: (choice) => ({
            model: 'jev-latest',
            answers: {
                route: { type: 'choice', choice, probabilities: { quick: 1, implementation: 0, __no_match__: 0 } },
            },
            usage: { input_tokens: 20, output_tokens: 3 },
        }),
    },
    {
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
        endpoint: 'https://api.anthropic.com/v1/messages',
        header: 'x-api-key',
        envKeys: ['ANTHROPIC_API_KEY'],
        response: (choice) => ({
            id: 'fixture-message',
            type: 'message',
            role: 'assistant',
            model: 'claude-haiku-4-5-20251001',
            content: [{ type: 'text', text: JSON.stringify({ q0: choice === 'quick' ? 'c1' : 'unknown' }) }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 20, output_tokens: 3 },
        }),
    },
    {
        provider: 'google',
        model: 'gemini-decision-1',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        header: 'x-goog-api-key',
        envKeys: ['GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
        response: (choice) => ({
            answers: {
                route: { type: 'choice', choice, probabilities: { quick: 1, implementation: 0, __no_match__: 0 } },
            },
            usage: { total_input_tokens: 20, total_output_tokens: 3 },
        }),
    },
]) {
    test(`${provider} classifier uses provider-specific saved and environment credentials at its published endpoint`, async (context) => {
        const keys = [
            'TYPESAFE_AI_API_KEY',
            'OPENAI_API_KEY',
            'ANTHROPIC_API_KEY',
            'GOOGLE_API_KEY',
            'GOOGLE_GENERATIVE_AI_API_KEY',
        ];
        const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
        for (const key of keys) delete process.env[key];
        context.after(() => {
            for (const key of keys) {
                if (original[key] === undefined) delete process.env[key];
                else process.env[key] = original[key];
            }
        });
        const requests = [];
        let choice = 'quick';
        let failed = false;
        // Mock only HTTP; the installed provider adapter and Mastra validation run unchanged.
        context.mock.method(globalThis, 'fetch', async (url, init) => {
            requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });

            return failed
                ? Response.json(
                      { error: { type: 'authentication_error', message: 'Invalid fixture key' } },
                      { status: 401 },
                  )
                : Response.json(response(choice));
        });
        const resolve = (savedKey) =>
            resolveModelRouter({
                router,
                models: allModels,
                message: 'Explain a word',
                classifier: () => createRouterClassifier(`${provider}/${model}`, savedKey),
            });
        const assertRequest = (key) => {
            const request = requests.at(-1);
            assert.equal(request.url, endpoint);
            assert.equal(request.headers.get(header), header === 'authorization' ? `Bearer ${key}` : key);
            assert.equal(request.body.model, model);
        };
        const assertSelection = (result) => {
            assert.equal(result.routeName, 'quick');
            assert.equal(result.modelId, 'openai/gpt-4o');
            assert.equal(result.fallbackReason, undefined);
            assert.equal(result.classification.usage.totalTokens, 23);
        };

        // Distinct environment values prove saved credentials take precedence.
        for (const key of envKeys) process.env[key] = 'fixture-env-shadowed';
        assertSelection(
            await resolve((requested) => {
                assert.equal(requested, provider);

                return requested === provider ? 'fixture-saved-key' : undefined;
            }),
        );
        assertRequest('fixture-saved-key');
        for (const key of envKeys) delete process.env[key];

        // Exercise each documented alias independently, including Google's fallback variable.
        for (const key of envKeys) {
            process.env[key] = `fixture-${key}`;
            assertSelection(await resolve(() => undefined));
            assertRequest(`fixture-${key}`);
            delete process.env[key];
        }

        const savedKey = (requested) => (requested === provider ? 'fixture-saved-key' : undefined);
        choice = 'unknown';
        const invalid = await resolve(savedKey);
        assert.equal(invalid.routeName, 'implementation');
        assert.equal(invalid.fallbackReason, 'invalid-response');
        failed = true;
        const failure = await resolve(savedKey);
        assert.equal(failure.routeName, 'implementation');
        assert.equal(failure.fallbackReason, 'provider-error');
    });
}

test('native Mastra classifier uses OpenAI Decisions with saved credentials, validates responses and handles refusals', async (context) => {
    const requests = [];
    let answer = {
        type: 'choice',
        name: 'route',
        choice: 'quick',
        probabilities: [
            { value: 'quick', probability: 0.9 },
            { value: 'implementation', probability: 0.05 },
            { value: '__no_match__', probability: 0.05 },
        ],
    };

    // Only the external HTTP boundary is mocked: the OpenAI decision model and Mastra validation run unchanged.
    context.mock.method(globalThis, 'fetch', async (url, init) => {
        requests.push({
            url: String(url),
            authorization: new Headers(init.headers).get('authorization'),
            body: JSON.parse(init.body),
        });

        return Response.json({ model: 'gpt-6-luna', answers: [answer], usage: { input_tokens: 20, output_tokens: 3 } });
    });
    const resolve = () =>
        resolveModelRouter({
            router,
            models: allModels,
            message: 'Explain a word',
            classifier: () => createRouterClassifier('openai/gpt-6-luna', () => 'fixture-saved-key'),
        });
    const result = await resolve();
    assert.equal(result.routeName, 'quick');
    assert.equal(result.modelId, 'openai/gpt-4o');
    assert.equal(result.classification.usage.totalTokens, 23);
    assert.equal(requests[0].url, 'https://api.openai.com/v1/decisions');
    assert.equal(requests[0].authorization, 'Bearer fixture-saved-key');
    assert.equal(requests[0].body.model, 'gpt-6-luna');
    assert.deepEqual(requests[0].body.input, [
        { role: 'user', content: [{ type: 'input_json', data: { message: 'Explain a word' } }] },
    ]);
    assert.deepEqual(
        requests[0].body.questions[0].choices.map(({ value }) => value),
        ['implementation', 'quick', '__no_match__'],
    );
    assert.equal(requests[0].body.questions[0].type, 'choice');
    // Actual Mastra response validation rejects even well-formed payloads with choices outside the declared set.
    answer = { ...answer, choice: 'unknown' };
    assert.equal((await resolve()).fallbackReason, 'invalid-response');
    answer = { type: 'refusal', name: 'route' };
    assert.equal((await resolve()).fallbackReason, 'refusal');
});

test('switching accepts YAML booleans, aliases and reserved mid-turn without changing fixed semantics', async (context) => {
    const sources = await fixture(context);

    for (const [value, enabled] of [
        [false, false],
        [true, true],
        ['fixed', false],
        ['first-turn', false],
        ['auto', true],
        ['mid-turn', false],
    ]) {
        const name = String(value);
        await writeFile(
            join(sources.agentsDir, `${name}.model-router.yaml`),
            validYaml.replace('version: 1', `version: 1\nswitching: ${value}`),
        );
        const found = discoverModelRouters(sources).routers.find(({ id }) => id === `router:${name}`);
        assert.equal(found?.switching, value);
        assert.equal(automaticModelRouting(found.switching), enabled);
    }
});

test('automatic resolution keeps current eligible model on ambiguity and restores the earlier route on clear follow-up', async () => {
    const current = { routerId: router.id, routeName: 'quick', modelId: 'openai/gpt-4o' };
    const history = [
        { request: 'Refactor the parser', route: 'implementation' },
        { request: 'Translate hello', route: 'quick' },
    ];
    const choose = (choice) =>
        resolveModelRouter({
            router,
            models: allModels,
            current,
            history,
            message: 'Back to the parser; fix its tests.',
            classifier: classifier(async ({ message, instructions, criteria }) => {
                assert.match(message, /Current route: "quick"/);
                assert.match(message, /Refactor the parser/);
                assert.match(message, /Back to the parser/);
                assert.match(instructions, /follow-up.*earlier task/);
                assert.match(criteria.__no_match__, /retain the current route/);
                assert.doesNotMatch(message, /Verify edits|Run tests/);

                return { answer: { type: 'choice', choice } };
            }),
        });
    const fallback = await choose('__no_match__');
    assert.equal(fallback.modelId, 'openai/gpt-4o');
    assert.equal(fallback.fallbackReason, 'no-match');
    const earlier = await choose('implementation');
    assert.equal(earlier.modelId, 'openai/gpt-5.2');
    assert.equal(earlier.effort, 'high');
    assert.equal(earlier.guidance, 'Run tests.');
});

test('later disabled, failed, malformed and unavailable classification retains current route or fails explicitly', async () => {
    const current = { routerId: router.id, routeName: 'quick', modelId: 'openai/gpt-4o' };
    const common = { router, models: allModels, current, message: 'Unclear reply' };
    const disabled = await resolveModelRouter(common);
    assert.equal(disabled.modelId, current.modelId);
    assert.equal(disabled.fallbackReason, 'classifier-unavailable');
    const historyMissing = await resolveModelRouter({
        ...common,
        historyUnavailable: true,
        classifier: () => assert.fail('Must not classify with unavailable history'),
    });

    assert.equal(historyMissing.fallbackReason, 'history-unavailable');

    for (const [result, reason] of [
        [
            async () => {
                throw Error('Offline');
            },
            'provider-error',
        ],
        [async () => ({ answer: { type: 'choice', choice: 'not-a-route' } }), 'invalid-response'],
        [async () => ({ answer: { type: 'refusal' } }), 'refusal'],
    ]) {
        const retained = await resolveModelRouter({ ...common, classifier: classifier(result) });
        assert.equal(retained.modelId, current.modelId);
        assert.equal(retained.fallbackReason, reason);
    }

    const noCurrent = { ...common, models: allModels.slice(0, 2) };
    await assert.rejects(
        resolveModelRouter({
            ...noCurrent,
            classifier: classifier(async () => ({
                answer: { type: 'choice', choice: '__no_match__' },
            })),
        }),
        /No eligible model remains for current route/,
    );
    const switched = await resolveModelRouter({
        ...noCurrent,
        classifier: classifier(async () => ({
            answer: { type: 'choice', choice: 'implementation' },
        })),
    });

    assert.equal(switched.routeName, 'implementation');
});

test('automatic new route uses a known fitting longer-window candidate and never falls into a known too-small route', async () => {
    const current = { routerId: router.id, routeName: 'quick', modelId: 'openai/gpt-4o' };
    const models = allModels.map((model, index) => ({ ...model, routingInputBudget: [2000, 32000, 32000][index] }));
    const switched = await resolveModelRouter({
        router,
        models,
        current,
        requiredContextTokens: 8000,
        message: 'New implementation task',
        classifier: classifier(async () => ({ answer: { type: 'choice', choice: 'implementation' } })),
    });

    assert.equal(switched.modelId, 'openai/gpt-5.1');
    const retained = await resolveModelRouter({
        router,
        models: models.map((model) => ({ ...model, routingInputBudget: 100 })),
        current,
        requiredContextTokens: 8000,
        message: 'New task',
        classifier: () => assert.fail('No context-eligible replacement'),
    });

    assert.equal(retained.modelId, current.modelId);
    assert.equal(retained.fallbackReason, 'context-limit');
});

test('automatic history contains only bounded same-thread routed user text without embedded files or tools', async () => {
    const current = { routerId: router.id, routeName: 'quick', modelId: 'openai/gpt-4o' };
    const message = (id, role, text, threadId = 'chat', resourceId = 'workspace') => ({
        id,
        role,
        threadId,
        resourceId,
        content: { parts: [{ type: 'text', text }] },
    });
    const files = '\n\n## Selected file context\n\n' + FILE_CONTEXT_NOTICE + '\n\nSECRET FILE DATA';
    const messages = [
        message('old', 'user', 'other scope', 'other'),
        message('old2', 'assistant', 'other response', 'other'),
        message('user', 'user', 'fix parser' + files),
        message('tool', 'tool', 'secret tool output'),
        message('assistant', 'assistant', 'assistant secret'),
        message('reminder', 'user', '<system-reminder>secret system data'),
        message('other', 'user', 'different resource', 'chat', 'other'),
        message('next', 'user', 'x'.repeat(2000)),
        message('response', 'assistant', 'assistant message'),
    ];
    const turns = ['old2', 'assistant', 'response'].map((messageId) => ({ messageId, decision: current }));
    const history = routerHistory(messages, turns, current, 'chat', 'workspace');
    assert.deepEqual(history, [
        { request: 'fix parser', route: 'quick' },
        { request: 'x'.repeat(800), route: 'quick' },
    ]);
    assert.equal(routerPromptText('user' + files), 'user');
    const result = await resolveModelRouter({
        router,
        models: allModels,
        current,
        history,
        message: 'current request' + files,
        classifier: classifier(async ({ message }) => {
            assert.ok(message.length <= 16000);
            assert.match(message, /current request$/);
            assert.doesNotMatch(message, /SECRET|secret|different resource|other scope/);

            return { answer: { type: 'choice', choice: 'quick' } };
        }),
    });

    assert.equal(result.routeName, 'quick');
});

test('automatic classification retains a named route with an eligible alternative and reports the reason', async () => {
    const current = { routerId: router.id, routeName: 'implementation', modelId: 'openai/gpt-5.2' };
    const classify = classifier(async () => ({ answer: { type: 'choice', choice: 'implementation' } }));
    const unavailable = await resolveModelRouter({
        router,
        current,
        models: allModels.slice(1),
        message: 'Continue implementation',
        classifier: classify,
    });

    assert.equal(unavailable.modelId, 'openai/gpt-5.1');
    assert.equal(unavailable.fallbackReason, 'model-unavailable');
    const longer = await resolveModelRouter({
        router,
        current,
        models: allModels.map((model, index) => ({ ...model, routingInputBudget: [1000, 32000, 32000][index] })),
        requiredContextTokens: 8000,
        message: 'Continue implementation',
        classifier: classify,
    });

    assert.equal(longer.modelId, 'openai/gpt-5.1');
    assert.equal(longer.fallbackReason, 'context-limit');
});

test('router history excludes marked and legacy synthetic continuations without hiding ordinary user requests', () => {
    const current = { routerId: router.id, routeName: 'quick', modelId: 'openai/gpt-4o' };
    const threadId = 'chat';
    const resourceId = 'workspace';
    const request = (id, text, author) => ({
        id,
        threadId,
        resourceId,
        role: 'signal',
        content: {
            parts: [{ type: 'text', text }],
            metadata: { signal: { type: 'user', ...(author ? { author } : {}) } },
        },
    });
    const answer = (id) => ({ id, threadId, resourceId, role: 'assistant', content: { parts: [] } });
    const requests = [
        request('initial', 'Actual first user work.'),
        request('marked', 'Internal marker with changed wording.', { id: MERGERY_BACKGROUND_AUTHOR_ID }),
        request(
            'legacy',
            MERGERY_BACKGROUND_PREFIX +
                JSON.stringify([{ process: 'pid-123', exitCode: 7 }]) +
                MERGERY_BACKGROUND_SUFFIX,
        ),
        request('recover', CONTINUATION_PROMPT),
        request('goal', GOAL_CONTINUATION_PROMPT),
        request('normal', 'Background commands finished? Explain the exitCode.'),
    ];
    const messages = requests.flatMap((message) => [message, answer('answer-' + message.id)]);
    const turns = requests.map((message) => ({ messageId: 'answer-' + message.id, decision: current }));
    assert.deepEqual(routerHistory(messages, turns, current, threadId, resourceId), [
        { request: 'Actual first user work.', route: 'quick' },
        { request: 'Background commands finished? Explain the exitCode.', route: 'quick' },
    ]);
});
