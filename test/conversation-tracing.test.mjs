import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RequestContext } from '@mastra/core/request-context';
import { DISABLED_REQUEST_TOOLS } from '../dist/runtime/request-tools.js';
import { startRuntime } from '../dist/runtime/runtime.js';
import { readLatestRecordedContext } from '../dist/runtime/recorded-context.js';
import { promptCacheDiagnostics } from '../dist/runtime/prompt-cache-diagnostics.js';
import { WorkspaceManager } from '../dist/runtime/workspaces.js';
import { fixtureGit } from './helpers/fixture.mjs';

test('recorded context skips newer traces without inference and nested model calls', async () => {
    const startedAt = new Date('2026-01-01T00:00:00Z');
    const identity = { threadId: 'thread', resourceId: 'resource' };
    const root = { ...identity, traceId: 'main', spanId: 'root', spanType: 'agent_run', startedAt };
    const latest = { ...root, traceId: 'later', spanId: 'later-root', startedAt: new Date('2026-01-01T00:00:02Z') };
    const mainInference = {
        ...root,
        spanId: 'main-inference',
        parentSpanId: 'main-step',
        spanType: 'model_inference',
    };
    const mainSpans = [
        root,
        { ...root, spanId: 'main-generation', parentSpanId: 'root', spanType: 'model_generation' },
        { ...root, spanId: 'main-step', parentSpanId: 'main-generation', spanType: 'model_step' },
        mainInference,
        { ...root, spanId: 'nested-agent', parentSpanId: 'root' },
        { ...root, spanId: 'nested-generation', parentSpanId: 'nested-agent', spanType: 'model_generation' },
        { ...root, spanId: 'nested-step', parentSpanId: 'nested-generation', spanType: 'model_step' },
        {
            ...mainInference,
            spanId: 'nested-inference',
            parentSpanId: 'nested-step',
            startedAt: new Date('2026-01-01T00:00:01Z'),
        },
    ];
    const store = {
        async listTracesLight({ pagination }) {
            return pagination.page === 0
                ? { spans: [latest], pagination: { hasMore: true } }
                : { spans: [root], pagination: { hasMore: false } };
        },
        async getStructure({ traceId }) {
            return { spans: traceId === 'later' ? [latest] : mainSpans };
        },
        async getSpan({ spanId }) {
            return { span: { input: [{ role: 'user', content: spanId }] } };
        },
    };
    const recorded = await readLatestRecordedContext(
        { observability: { flush: async () => undefined } },
        { getStore: async () => store },
        identity,
    );

    assert.deepEqual(recorded, {
        capturedAt: '2026-01-01T00:00:00.000Z',
        messages: [{ role: 'user', content: 'main-inference' }],
    });
});

test('conversation tracing saves model inputs locally only while enabled', async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'htp-tracing-'));
    let runtime;
    const env = { COPILOT_HOME: dataDir, HTP_MOCK_MODEL: '1' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.after(async () => {
        await runtime?.shutdown();
        await rm(dataDir, { recursive: true, force: true });

        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });
    const originalFetch = fetch;
    t.mock.method(globalThis, 'fetch', (url, init) => {
        if (new URL(typeof url === 'string' || url instanceof URL ? url : url.url).hostname === '127.0.0.1') {
            return originalFetch(url, init);
        }

        return Promise.resolve(globalThis.Response.json({ providers: {} }));
    });
    await mkdir(join(dataDir, 'agents'));
    await writeFile(
        join(dataDir, 'agents', 'trace-fixture.agent.md'),
        '---\nname: trace-fixture\ndescription: Trace fixture\ndisallowed-tools: [lsp_diagnostics]\n---\nTrace fixture custom instructions.',
    );
    const workspacePath = join(dataDir, 'workspace');
    await writeFile(
        join(dataDir, 'agents', 'trace-bare.agent.md'),
        '---\nname: trace-bare\ndescription: Tool-free trace fixture\ntools: []\n---\nAnswer from the prompt.\n',
    );
    await mkdir(join(workspacePath, 'src/feature'), { recursive: true });
    fixtureGit(workspacePath, 'init', '--quiet', '--initial-branch=trace-fixture-branch');
    fixtureGit(workspacePath, 'commit', '--quiet', '-m', 'Initial', '--allow-empty');
    await mkdir(join(workspacePath, '.github/instructions'), { recursive: true });
    const skillPath = join(workspacePath, '.github/skills/trace-skill');
    await mkdir(skillPath, { recursive: true });
    await writeFile(
        join(skillPath, 'SKILL.md'),
        '---\nname: trace-skill\ndescription: Skill catalog fixture\n---\nUse the trace skill.',
    );
    await writeFile(join(workspacePath, 'src/feature/feature.ts'), 'export const value = 42;');
    await writeFile(join(dataDir, 'AGENTS.md'), 'Trace fixture user instructions.\n');
    await writeFile(join(workspacePath, 'AGENTS.md'), 'Trace fixture workspace instructions.\n');
    const personalityDir = join(workspacePath, '.htp', 'personalities');
    await mkdir(personalityDir, { recursive: true });
    await writeFile(
        join(personalityDir, 'concise.personality.md'),
        '---\nname: Concise\ndescription: Short direct answers\n---\nUse concise sentences in the trace fixture.',
    );
    await writeFile(
        join(workspacePath, '.github/instructions/trace.instructions.md'),
        "---\napplyTo: '**/*.ts'\n---\nTrace fixture path reminder.",
    );
    runtime = await startRuntime({
        token: 'trace-fixture',
        rendererOrigin: 'http://localhost',
        dataDir,
        appRoot: dataDir,
    });
    const workspace = await runtime.services.workspaces.open(workspacePath);
    assert.equal(workspace.branch, 'trace-fixture-branch');
    const storage = await runtime.mastra.getStorage().getStore('observability');
    const call = async (path, settings, status = 200) => {
        const response = await fetch(`${runtime.url}/htp/${path}`, {
            method: settings === undefined ? 'GET' : 'PUT',
            headers: { Authorization: 'Bearer trace-fixture', 'Content-Type': 'application/json' },
            body: settings === undefined ? undefined : JSON.stringify(settings),
        });

        assert.equal(response.status, status);

        return response.json();
    };
    const send = async (content, modeId = 'agent:trace-fixture', target = workspace, deniedTool, disabledTool) => {
        const created = await runtime.services.workspaces.createSession({
            modelId: 'mock/scripted',
            modeId,
            workspacePath: target.path,
        });
        const session = await WorkspaceManager.resume(target, created.id);

        try {
            if (deniedTool) {
                await session.permissions.setForTool({ toolName: deniedTool, policy: 'deny' });
            }

            const requestContext = disabledTool
                ? new RequestContext([[DISABLED_REQUEST_TOOLS, [disabledTool]]])
                : undefined;

            await session.sendMessage({ content, untilIdle: true, requestContext });
        } finally {
            await target.built.controller.deleteSession({ sessionId: created.id });
        }

        await runtime.mastra.observability.flush();

        return created.id;
    };

    assert.equal((await call('settings')).conversationTracing, false);
    const before = await send('Untraced before opt-in');
    const recordedPrompt = (threadId) =>
        call(`sessions/${threadId}/system-prompt?workspace=${encodeURIComponent(workspacePath)}`);
    const recordedContext = (threadId) =>
        readLatestRecordedContext(runtime.mastra, runtime.mastra.getStorage(), {
            threadId,
            resourceId: workspace.resourceId,
        });

    assert.deepEqual((await storage.listTraces({ filters: { threadId: before } })).spans, []);
    assert.deepEqual(await recordedPrompt(before), []);
    assert.equal(await recordedContext(before), undefined);

    assert.equal((await call('settings', { conversationTracing: true })).conversationTracing, true);
    const recorded = await send('Trace fixture user prompt [mock:inspect]');
    const traceSpans = async (threadId) => {
        const { spans } = await storage.listTraces({ filters: { threadId } });

        return (await Promise.all(spans.map(({ traceId }) => storage.getTrace({ traceId })))).flatMap(
            (trace) => trace.spans,
        );
    };
    const spans = await traceSpans(recorded);
    const cacheRows = promptCacheDiagnostics([{ traceId: spans[0].traceId, spans }]);
    assert.ok(cacheRows.length >= 2);
    assert.equal(cacheRows[0].inputTokens, 12);
    assert.equal(cacheRows[0].cachedInputTokens, 0);
    assert.equal(cacheRows[0].cacheHitRatio, 0);
    assert.equal(cacheRows[1].previous.spanId, cacheRows[0].spanId);
    assert.ok(cacheRows[0].system.bytes > 0);
    assert.ok(cacheRows[0].tools.bytes > 0);
    assert.equal(cacheRows[0].toolSchemasComplete, true);
    assert.doesNotMatch(JSON.stringify(cacheRows), /Trace fixture/);
    const generation = spans.find((span) => span.spanType === 'model_generation');
    assert.ok(generation);
    assert.match(JSON.stringify(generation.input), /Trace fixture user prompt/);
    assert.match(JSON.stringify(generation.input), /Trace fixture custom instructions/);
    assert.ok(generation.endedAt);
    assert.ok(
        spans.some(
            (span) =>
                ['model_step', 'model_inference'].includes(span.spanType) &&
                JSON.stringify(span.input)?.includes('Trace fixture path reminder'),
        ),
        'the next model call records the path reminder added after the tool call',
    );
    const context = await recordedContext(recorded);
    assert.ok(context, 'the latest real model inference is available as recorded context');
    assert.match(JSON.stringify(context.messages), /Trace fixture path reminder/);
    assert.match(JSON.stringify(context.messages), /Trace fixture custom instructions/);
    assert.match(JSON.stringify(context.messages), /Use `ask_user` for questions that need a reply/);
    assert.match(JSON.stringify(context.messages), /Set `selectionMode` to `\\"multi_select\\"`/);
    assert.match(
        JSON.stringify(context.messages),
        /For authorization, name the intended action and its material effect/,
    );
    assert.equal(
        context.tools?.find((tool) => tool.name === 'ask_user')?.parameters.properties.question.type,
        'string',
    );
    assert.equal(
        await readLatestRecordedContext(runtime.mastra, runtime.mastra.getStorage(), {
            threadId: recorded,
            resourceId: 'another-workspace',
        }),
        undefined,
    );

    const configuredCoAuthor = 'Trace Fixture <trace@example.test>';
    assert.equal((await call('settings', { gitCoAuthor: ` ${configuredCoAuthor} ` })).gitCoAuthor, configuredCoAuthor);
    await call('settings', { gitCoAuthor: `${configuredCoAuthor}\nSigned-off-by: Other <other@example.test>` }, 400);
    assert.equal((await call('settings')).gitCoAuthor, configuredCoAuthor);
    const build = await send('Trace fixture Agent mode prompt', 'build');
    const systemPrompt = (trace) =>
        trace
            .find((span) => span.spanType === 'model_inference')
            .input.filter((message) => message.role === 'system')
            .map((message) => message.content)
            .join('\n\n');
    const customPrompt = systemPrompt(spans);
    const exported = await recordedPrompt(recorded);
    assert.ok(exported.every(({ role, createdAt }) => role === 'system' && Number.isFinite(Date.parse(createdAt))));
    assert.equal(exported.map(({ content }) => content).join('\n\n'), customPrompt);
    const resumed = await WorkspaceManager.resume(workspace, recorded);

    try {
        await resumed.sendMessage({ content: 'Later recorded user turn', untilIdle: true });
    } finally {
        await workspace.built.controller.deleteSession({ sessionId: recorded });
    }

    const latest = await recordedContext(recorded);
    assert.match(JSON.stringify(latest?.messages), /Later recorded user turn/);
    assert.ok(Date.parse(latest.capturedAt) >= Date.parse(context.capturedAt));
    await call(`sessions/${recorded}/system-prompt`, undefined, 404);
    const buildPrompt = systemPrompt(await traceSpans(build));
    assert.doesNotMatch(customPrompt, /use `lsp_diagnostics` to check edited code/i);
    assert.match(buildPrompt, /Use `lsp_diagnostics` to check edited code/);
    assert.ok(!context.tools?.some((tool) => tool.name === 'lsp_diagnostics'));
    assert.ok((await recordedContext(build))?.tools?.some((tool) => tool.name === 'lsp_diagnostics'));
    const denied = await send('Trace fixture with diagnostics denied', 'build', workspace, 'lsp_diagnostics');
    assert.doesNotMatch(systemPrompt(await traceSpans(denied)), /use `lsp_diagnostics` to check edited code/i);
    const deniedContext = await recordedContext(denied);
    assert.ok(deniedContext?.tools);
    assert.ok(!deniedContext.tools.some((tool) => tool.name === 'lsp_diagnostics'));
    const questionsDenied = await send('Trace fixture with questions denied', 'build', workspace, 'ask_user');
    const withoutQuestions = await recordedContext(questionsDenied);
    assert.ok(withoutQuestions?.tools);
    assert.ok(!withoutQuestions.tools.some((tool) => tool.name === 'ask_user'));
    assert.doesNotMatch(JSON.stringify(withoutQuestions.messages), /Use `ask_user` for questions that need a reply/);
    const bare = await send('Trace fixture with a tool-free mode', 'agent:trace-bare');
    const disabled = await send(
        'Trace fixture with questions disabled for this turn',
        'build',
        workspace,
        undefined,
        'ask_user',
    );

    for (const [label, threadId] of [
        ['tool-free mode', bare],
        ['disabled for this turn', disabled],
    ]) {
        const captured = await recordedContext(threadId);
        assert.ok(captured, label);
        assert.ok(!captured.tools?.some((tool) => tool.name === 'ask_user'), label);
        assert.doesNotMatch(JSON.stringify(captured.messages), /Use `ask_user` for questions that need a reply/, label);
    }

    const fork = await send('Trace fixture with a fork [mock:fork-question-guidance]', 'build');
    const forkSpans = await traceSpans(fork);
    const forkedInference = forkSpans.find(
        (span) =>
            span.spanType === 'model_inference' &&
            span.input?.some(
                (message) => message.role === 'user' && JSON.stringify(message.content).includes('[mock:prompt]'),
            ),
    );

    assert.ok(forkedInference, 'the fork must reach model inference');
    assert.doesNotMatch(
        JSON.stringify(forkedInference.input.filter((message) => message.role === 'system')),
        /Use `ask_user` for questions that need a reply/,
    );
    assert.match(buildPrompt, /Use `subagent` when specialization/);
    assert.match(buildPrompt, /Use the built-in `explore` subagent/);
    const noDelegation = await send('Trace fixture with delegation denied', 'build', workspace, 'subagent');
    assert.doesNotMatch(
        systemPrompt(await traceSpans(noDelegation)),
        /Use `subagent` when specialization|Use the built-in `explore` subagent/,
    );
    const quick = await runtime.services.workspaces.open();
    const quickRun = await send('Trace fixture without a workspace', 'build', quick);
    assert.doesNotMatch(systemPrompt(await traceSpans(quickRun)), /use `lsp_diagnostics` to check edited code/i);
    const sharedPrefix = customPrompt.split('## Tool guidance')[0];
    assert.match(sharedPrefix, /^## Working on a task$/m);
    assert.match(sharedPrefix, /Trace fixture user instructions\./);
    assert.match(sharedPrefix, /Trace fixture workspace instructions\./);
    assert.doesNotMatch(sharedPrefix, /^Working directory:/m);
    assert.ok(buildPrompt.startsWith(sharedPrefix));
    assert.match(customPrompt, /Trace fixture custom instructions\./);
    assert.ok(customPrompt.includes('Co-Authored-By: Sahaayaka <172057367+sahaayaka[bot]@users.noreply.github.com>'));
    assert.ok(buildPrompt.includes(`Co-Authored-By: ${configuredCoAuthor}`));

    for (const prompt of [buildPrompt, customPrompt]) {
        assert.doesNotMatch(prompt, /^(?:Workspace|Date|Mode|Git branch):/m);
        assert.doesNotMatch(prompt, /\/goal/);
        assert.match(prompt, /^# Available Skills$/m);
        assert.match(prompt, /^- \*\*trace-skill\*\* .*: Skill catalog fixture$/m);
        assert.doesNotMatch(prompt, /<available_skills>/);
        assert.match(prompt, /Reuse unchanged loaded instructions while continuing a task/);
        assert.doesNotMatch(prompt, /IMPORTANT: Skills are NOT tools|load Agent Skills listed in your context/);
        assert.equal(prompt.split('Working directory:').length - 1, 1);
        assert.ok(prompt.includes(`Local command execution. Working directory: "${workspace.path}".`));
        assert.ok(prompt.includes(`Local filesystem at "${workspace.path}".`));
        assert.doesNotMatch(prompt, /trace-fixture-branch/);
    }

    assert.equal((await call('settings', { gitCoAuthor: '' })).gitCoAuthor, '');
    const noCoAuthor = await send('Trace fixture with co-author disabled');
    assert.doesNotMatch(systemPrompt(await traceSpans(noCoAuthor)), /Co-Authored-By:/);

    const override = 'Trace fixture replacement prompt.\nKeep answers short.';
    assert.equal((await call('settings')).systemPrompt, null);
    assert.equal((await call('settings', { systemPrompt: override })).systemPrompt, override);
    await call('settings', { systemPrompt: 42 }, 400);
    const overridden = systemPrompt(await traceSpans(await send('Trace fixture with the replacement prompt')));
    assert.ok(overridden.startsWith(`${override}\n\n`));
    assert.doesNotMatch(overridden, /^## Working on a task$/m);
    assert.match(overridden, /Trace fixture workspace instructions\./);
    assert.match(overridden, /Trace fixture custom instructions\./);
    assert.match(overridden, /Do not ask those questions in chat text/);
    assert.match(overridden, /^# Available Skills$/m);
    assert.equal((await call('settings', { systemPrompt: null })).systemPrompt, null);
    const restored = systemPrompt(await traceSpans(await send('Trace fixture with the restored prompt')));
    assert.match(restored, /^## Working on a task$/m);
    assert.doesNotMatch(restored, /Trace fixture replacement prompt/);

    const { personalities } = await call(`customizations?workspace=${encodeURIComponent(workspacePath)}`);
    assert.equal(personalities.length, 1);
    const [personality] = personalities;
    assert.equal(personality.name, 'Concise');
    assert.equal(personality.description, 'Short direct answers');
    assert.equal(personality.scope, 'workspace');
    assert.equal('content' in personality, false);
    await call('settings', {
        personalityId: personality.id,
        disabledSystemPromptSections: ['toolEfficiency', 'instructions', 'explorer'],
        systemPromptSectionText: {
            progress: 'Report progress only at milestones.',
            toolEfficiency: 'Disabled section override.',
            sessionContext: 'This session runs on {{content}}.',
            delegation: 'Delegate only independent investigations.',
            explorer: 'Use Explorer for call-path investigations.',
        },
    });
    await call('settings', { personalityId: 'unknown', disabledSystemPromptSections: ['unknown'] }, 400);
    await call('settings', { systemPromptSectionText: { progress: 42 } }, 400);
    const personalized = systemPrompt(await traceSpans(await send('Trace fixture with personality and sections')));
    assert.match(personalized, /^## Personality\nUse concise sentences in the trace fixture\.$/m);
    assert.doesNotMatch(personalized, /^## Tool efficiency$|Trace fixture workspace instructions\./m);
    assert.match(personalized, /Trace fixture custom instructions\./);
    assert.match(personalized, /^Report progress only at milestones\.$/m);
    assert.ok(personalized.includes(`This session runs on ${process.platform}.`));
    assert.doesNotMatch(personalized, /^## Goals, progress, and termination$|Disabled section override/m);
    const customDelegation = systemPrompt(
        await traceSpans(await send('Trace fixture with custom delegation', 'build')),
    );

    assert.match(customDelegation, /Delegate only independent investigations\./);
    assert.doesNotMatch(
        customDelegation,
        /Use `subagent` when specialization|Use Explorer for call-path investigations|Use the built-in `explore` subagent/,
    );
    await call('settings', { disabledSystemPromptSections: ['delegation'] });
    const customExplorer = systemPrompt(await traceSpans(await send('Trace fixture with custom Explorer', 'build')));
    assert.match(customExplorer, /Use Explorer for call-path investigations\./);
    assert.doesNotMatch(customExplorer, /Delegate only independent investigations|Use the built-in `explore` subagent/);
    await call('settings', { personalityId: null, disabledSystemPromptSections: [], systemPromptSectionText: {} });
    const reset = systemPrompt(await traceSpans(await send('Trace fixture after resetting prompt options')));
    assert.doesNotMatch(reset, /^## Personality$/m);
    assert.match(reset, /^## Tool efficiency$/m);
    assert.match(reset, /^## Goals, progress, and termination$/m);
    assert.doesNotMatch(reset, /Report progress only at milestones/);
    assert.match(reset, /Trace fixture workspace instructions\./);

    assert.equal((await call('settings', { conversationTracing: false })).conversationTracing, false);
    const after = await send('Untraced after opt-out');
    assert.deepEqual((await storage.listTraces({ filters: { threadId: after } })).spans, []);
    assert.equal(await recordedContext(after), undefined);
    assert.ok(await storage.getTrace({ traceId: generation.traceId }));
});
