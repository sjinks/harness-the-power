import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { createCodingAgent } from '@mastra/core/coding-agent';
import { LocalFilesystem, Workspace, createWorkspaceTools } from '@mastra/core/workspace';
import { LibSQLStore } from '@mastra/libsql';
import { CompactionMemory } from '../dist/runtime/compaction.js';
import { SettingsStore } from '../dist/runtime/settings.js';
import { OllamaGateway } from '../dist/runtime/models.js';
import { workspaceToolsConfig } from '../dist/runtime/tools.js';
import { buildController } from '../dist/runtime/controller.js';
import { HookRuntime, HookSessions } from '../dist/runtime/hook-events.js';
import { discoverCustomizations } from '../dist/runtime/customizations/index.js';

const { ReadableStream } = globalThis;
const text = (value) => ({ type: 'text', text: value });
const tool = (id, toolName, input) => ({ type: 'tool-call', toolCallId: id, toolName, input: JSON.stringify(input) });
const summary =
    '<observations>\nDate: Jan 1, 2026\n* 🔴 Implement the latest requested value; validation failed and the fix remains undone. Consult original requirements for exact details.\n</observations>';

// Only external inference is scripted; storage, observation/reflection, recall,
// tool schemas, file writes and worker continuation use the installed SDK.
function scriptedModel(decide) {
    return {
        specificationVersion: 'v2',
        provider: 'mock',
        modelId: 'fixture',
        supportedUrls: {},
        async doGenerate(options) {
            const content = await decide(options.prompt, options);

            return {
                content,
                finishReason: content.some((part) => part.type === 'tool-call') ? 'tool-calls' : 'stop',
                usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
                warnings: [],
            };
        },
        async doStream(options) {
            const response = await this.doGenerate(options);

            return {
                stream: new ReadableStream({
                    start(controller) {
                        controller.enqueue({ type: 'stream-start', warnings: [] });
                        controller.enqueue({ type: 'text-start', id: 'summary' });
                        controller.enqueue({ type: 'text-delta', id: 'summary', delta: response.content[0].text });
                        controller.enqueue({ type: 'text-end', id: 'summary' });
                        controller.enqueue({
                            type: 'finish',
                            finishReason: response.finishReason,
                            usage: response.usage,
                        });
                        controller.close();
                    },
                }),
            };
        },
    };
}

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'htp-memory-recall-'));
    const storage = new LibSQLStore({ id: randomUUID(), url: 'file::memory:' });
    const settings = new SettingsStore(join(directory, 'settings.json'));
    settings.update({ workingContextTokens: 4_000, compactionModelId: 'mock/summary' });
    const samples = [];
    const gateway = {
        id: 'mock',
        name: 'Recall fixture',
        handlesModel: (id) => id.startsWith('mock/'),
        getApiKey: async () => 'fixture',
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        resolveLanguageModel: () =>
            scriptedModel((prompt) => {
                samples.push(prompt);

                return [text(summary)];
            }),
    };
    const createMemory = () => new CompactionMemory(storage, settings, new OllamaGateway(), [gateway]);
    const memory = createMemory();
    const native = await memory.forModel('mock/main');
    await native.createThread({ threadId: 'current', resourceId: 'workspace' });
    const message = (id, value, threadId = 'current', resourceId = 'workspace', index = 0) => ({
        id,
        threadId,
        resourceId,
        role: 'user',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
        content: { format: 2, parts: [text(value)] },
    });
    const cleanups = [];
    t.after(async () => {
        for (const cleanup of cleanups.reverse()) await cleanup();
        await native.settled();
        await storage.close();
        await rm(directory, { recursive: true, force: true });
    });

    return { directory, storage, native, memory, samples, createMemory, message, cleanups };
}

test('native recall recovers the latest exact requirement after observation, reflection and memory recreation, then performs the edit', async (t) => {
    const f = await fixture(t);
    await f.native.saveMessages({
        messages: [
            f.message('original', 'Implement REQUIRED_VALUE=41 in value.ts. Do not change the public export name.'),
            f.message(
                'correction',
                'Correction: REQUIRED_VALUE=43. The validation failed; inspection is finished, but the edit remains undone.',
                'current',
                'workspace',
                1,
            ),
        ],
    });
    const engine = await f.native.omEngine;
    assert.equal((await engine.observe({ threadId: 'current', resourceId: 'workspace', force: true })).observed, true);
    assert.equal((await engine.reflect('current', 'workspace')).reflected, true);
    assert.ok(JSON.stringify(f.samples[0]).includes('REQUIRED_VALUE=43'));
    for (const prompt of f.samples)
        assert.match(JSON.stringify(prompt), /Preserve a coding-task continuation checkpoint/);
    const restored = await f.createMemory().forModel('mock/main');
    const retained = await restored.getContext({ threadId: 'current', resourceId: 'workspace' });
    assert.equal(JSON.stringify(retained.messages).includes('REQUIRED_VALUE='), false);
    assert.equal(retained.hasObservations, true);
    const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: f.directory }),
        tools: workspaceToolsConfig(),
    });
    const fileTools = await createWorkspaceTools(workspace);
    const prompts = [];
    const agent = createCodingAgent({
        id: 'recall-worker',
        name: 'Recall worker',
        instructions: 'Continue the unfinished coding task. Verify exact requirements against original history.',
        memory: restored,
        workspace,
        tools: { write_file: fileTools.write_file },
        model: scriptedModel((prompt) => {
            const serialized = JSON.stringify(prompt);
            prompts.push(serialized);
            if (prompts.length === 1)
                return [tool('recover', 'recall', { mode: 'messages', anchor: 'start', limit: 2, detail: 'high' })];

            if (prompts.length === 2) {
                const values = [...serialized.matchAll(/REQUIRED_VALUE=(\d+)/g)];
                assert.ok(values.length >= 2, 'recall delivers both the original request and its later correction');

                return [
                    tool('implement', 'write_file', {
                        path: 'value.ts',
                        content: `export const value = ${values.at(-1)[1]};\n`,
                    }),
                ];
            }

            return [text('Applied the corrected requirement; validation remains to be rerun.')];
        }),
    });
    const mastra = new Mastra({ storage: f.storage, agents: { agent } });
    const runId = randomUUID();
    f.cleanups.push(async () => {
        const workflows = await f.storage.getStore('workflows');
        const deadline = performance.now() + 5_000;

        while (await workflows.getWorkflowRunById({ workflowName: 'agentic-loop', runId })) {
            assert.ok(performance.now() < deadline, 'native workflow cleanup must settle');
            await delay(10);
        }

        await mastra.shutdown();
        await workspace.destroy();
    });
    const result = await mastra.getAgent('agent').generate('Continue the implementation.', {
        runId,
        memory: { thread: 'current', resource: 'workspace' },
        maxSteps: 5,
    });

    assert.equal(
        prompts[0].includes('REQUIRED_VALUE='),
        false,
        'the worker starts from lossy memory, not the full transcript',
    );
    assert.equal(await readFile(join(f.directory, 'value.ts'), 'utf8'), 'export const value = 43;\n');
    assert.equal(result.finishReason, 'stop');
    const saved = await (await f.storage.getStore('memory')).listMessages({ threadId: 'current', perPage: false });
    assert.ok(
        JSON.stringify(saved.messages.find((message) => message.id === 'correction')).includes('REQUIRED_VALUE=43'),
    );
});

test('native recall is thread-scoped, paginates current history, and refuses foreign cursors', async (t) => {
    const f = await fixture(t);
    await f.native.createThread({ threadId: 'other', resourceId: 'workspace' });
    await f.native.createThread({ threadId: 'other-resource', resourceId: 'another-workspace' });
    await f.native.saveMessages({
        messages: [
            f.message('first', 'CURRENT_FIRST'),
            f.message('second', 'CURRENT_SECOND', 'current', 'workspace', 1),
            f.message('foreign', 'OTHER_THREAD_SECRET', 'other'),
            f.message('foreign-resource', 'OTHER_RESOURCE_SECRET', 'other-resource', 'another-workspace'),
        ],
    });
    const recall = f.native.listTools().recall;
    assert.ok(recall);
    assert.equal(f.native.getMergedThreadConfig().observationalMemory.retrieval.scope, 'thread');
    const context = { memory: f.native, agent: { threadId: 'current', resourceId: 'workspace' } };
    const first = await recall.execute({ mode: 'messages', limit: 1, detail: 'high' }, context);
    assert.match(JSON.stringify(first), /CURRENT_FIRST/);
    assert.equal(JSON.stringify(first).includes('CURRENT_SECOND'), false);
    assert.equal(first.hasNextPage, true);
    const second = await recall.execute({ mode: 'messages', page: 2, limit: 1, detail: 'high' }, context);
    assert.match(JSON.stringify(second), /CURRENT_SECOND/);

    for (const cursor of ['foreign', 'foreign-resource']) {
        await assert.rejects(
            recall.execute({ mode: 'messages', cursor, detail: 'high' }, context),
            /Could not resolve cursor message/,
        );
    }

    const threads = await recall.execute({ mode: 'threads' }, context);
    assert.equal(JSON.stringify(threads).includes('other'), false);
    await assert.rejects(recall.execute({ mode: 'messages' }, { memory: f.native, agent: {} }), /current thread/i);
});

test('production controller exposes recall in read-capable modes and honors custom exclusions', async (t) => {
    const f = await fixture(t);
    const agentRoot = join(f.directory, '.github', 'agents');
    await mkdir(agentRoot, { recursive: true });
    for (const [name, config] of [
        ['reader', "tools: ['read']"],
        ['explicit', "tools: ['recall']"],
        ['bare', 'tools: []'],
        ['excluded', "tools: ['read']\ndisallowedTools: ['recall']"],
    ])
        await writeFile(
            join(agentRoot, `${name}.agent.md`),
            `---\nname: ${name}\ndescription: Recall availability fixture\n${config}\n---\nAnswer the user.\n`,
        );
    const customizations = discoverCustomizations({
        workspaceRoot: f.directory,
        home: join(f.directory, 'home'),
        copilotHome: join(f.directory, 'copilot'),
    });
    const sampled = [];
    const gateway = {
        id: 'mock',
        name: 'Controller recall fixture',
        handlesModel: (id) => id.startsWith('mock/'),
        getApiKey: async () => 'fixture',
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        resolveLanguageModel: () =>
            scriptedModel((_prompt, options) => {
                sampled.push(options.tools.map((tool) => tool.name));

                return [text('No history lookup is needed for this turn.')];
            }),
    };
    const hooks = new HookRuntime({
        set: { always: [], workspace: [] },
        agentHooks: new Map(),
        agents: new Map(),
        root: f.directory,
        trusted: true,
        sessions: new HookSessions(),
    });
    const built = buildController({
        controllerId: 'recall-controller',
        workspacePath: f.directory,
        workspaceName: 'Recall fixture',
        storage: f.storage,
        gitCoAuthor: () => '',
        systemPrompt: () => 'Answer the user.',
        externalFolders: () => [],
        customizations,
        mcpTools: {},
        memory: f.memory,
        agentMemory: { tools: () => ({}) },
        appVersion: 'fixture',
        defaultPermissions: {
            categories: { read: 'allow', edit: 'allow', execute: 'allow', other: 'allow' },
            tools: {},
        },
        gateways: [gateway],
        includeDefaultGateways: false,
        modelUseCount: { counts: {}, track() {} },
        hooks,
        lspSearchPaths: [],
        resolveAgentModel: () => undefined,
        codeMode: () => false,
        log: { warn() {} },
    });
    const mastra = new Mastra({
        storage: f.storage,
        gateways: [gateway],
        agents: { worker: built.agent },
        agentControllers: { controller: built.controller },
    });

    f.cleanups.push(async () => {
        await built.controller.destroy();
        await mastra.shutdown();
    });
    built.setDefaultModel('mock/main');
    await built.controller.init();
    for (const agent of customizations.agents)
        assert.ok(
            built.modes.some((mode) => mode.id === agent.id),
            JSON.stringify(agent),
        );

    for (const [mode, expected] of [
        ['build', true],
        ['ask', true],
        ['plan', true],
        ...customizations.agents.map((agent) => [agent.id, ['reader', 'explicit'].includes(agent.name)]),
    ]) {
        const session = await built.controller.createSession({ resourceId: 'workspace', id: randomUUID() });
        session.mode.set({ modeId: mode });
        await session.sendMessage({ content: 'Answer without using tools.', untilIdle: true });
        assert.equal(sampled.at(-1).includes('recall'), expected, `recall availability in ${mode}`);
    }

    const denied = await built.controller.createSession({ resourceId: 'workspace', id: randomUUID() });
    denied.mode.set({ modeId: 'ask' });
    await denied.permissions.setForCategory({ category: 'read', policy: 'deny' });
    await denied.sendMessage({ content: 'Answer without tools.', untilIdle: true });
    assert.equal(sampled.at(-1).includes('recall'), false, 'denying read access removes native recall');
});
