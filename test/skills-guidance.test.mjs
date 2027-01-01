import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createSkill, resolveAgentSkills } from '@mastra/core/skills';
import { LocalFilesystem, Workspace, createSkillTools } from '@mastra/core/workspace';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { SkillsGuidanceProcessor, skillsGuidance, projectObservationSkills } from '../dist/runtime/skills-guidance.js';

const instructions = 'Use independent expectations. Test the observable result.';
const reference = 'First boundary\nSecond boundary\nFailure boundary';
const skillInput = () =>
    createSkill({
        name: 'test-guide',
        description: 'Guidance for test selection.',
        instructions,
        references: { 'boundaries.md': reference },
    });

function fixture(inputs = [skillInput()]) {
    let registry = resolveAgentSkills(inputs);
    const processor = new SkillsGuidanceProcessor(async () => registry);
    const state = {};
    const compute = (options = {}) =>
        processor.computeStateSignal({
            messages: [],
            state,
            stepNumber: 0,
            contextWindow: { hasSnapshot: false },
            ...options,
        });
    const call = async (toolName, args) => {
        const tools = createSkillTools(registry);
        const result = await tools[toolName].execute(args, {});
        await processor.processToolResult({ toolName, args, result, state });

        return result;
    };

    return {
        processor,
        state,
        compute,
        call,
        replace(inputs) {
            registry = resolveAgentSkills(inputs);
        },
    };
}

test('skill guidance directs reuse and preserves the catalog and unrelated instructions', () => {
    const catalog = { role: 'system', content: '# Available Skills\n\n- test-guide' };
    const unrelated = { role: 'system', content: 'Keep the requested scope.' };
    const prompt = [
        catalog,
        { role: 'system', content: 'IMPORTANT: Skills are NOT tools. Do not call skill names directly as tool names.' },
        unrelated,
    ];
    const result = skillsGuidance.processLLMRequest({ prompt });
    assert.equal(result.prompt[0], catalog);
    assert.equal(result.prompt[2], unrelated);
    assert.match(result.prompt[1].content, /Reuse unchanged loaded instructions/);
    assert.match(result.prompt[1].content, /it does not mean loading the skill again/);
    assert.match(result.prompt[1].content, /user explicitly requests a fresh read/);
    assert.match(result.prompt[1].content, /perform the next task action/);
    assert.match(prompt[1].content, /^IMPORTANT:/);
    assert.equal(skillsGuidance.processLLMRequest({ prompt: [unrelated] }), undefined);
});

test('skill guidance leaves an ordinary prompt alone when processor state is absent', async () => {
    const f = fixture();
    const prompt = [{ role: 'user', content: [{ type: 'text', text: 'Continue the task.' }] }];
    assert.equal(await f.processor.processLLMRequest({ prompt }), undefined);
});

test('unchanged skill and reference loads produce one reusable, deduplicated snapshot', async () => {
    const f = fixture();
    await f.call('skill', { name: 'test-guide' });
    await f.call('skill_read', { skillName: 'test-guide', path: 'references/boundaries.md' });
    const snapshot = await f.compute();
    assert.equal(snapshot.mode, 'snapshot');
    assert.ok(snapshot.contents.includes(instructions));
    assert.ok(snapshot.contents.includes(reference));
    assert.equal(snapshot.metadata.loadedSkills.entries.length, 2);

    await f.call('skill_read', {
        skillName: snapshot.metadata.loadedSkills.entries[1].name,
        path: 'references/boundaries.md',
    });
    const unchanged = await f.compute({
        lastSnapshot: snapshot,
        contextWindow: { hasSnapshot: true },
        tracking: { currentCacheKey: snapshot.cacheKey },
    });

    assert.equal(
        unchanged,
        undefined,
        'An unchanged reread of the most recent entry must not create another snapshot.',
    );
    // A fresh request has no per-request pending reads; only the durable snapshot remains.
    const restored = await f.compute({ state: {}, lastSnapshot: snapshot });
    assert.equal(restored.cacheKey, snapshot.cacheKey);
    assert.equal(restored.contents, snapshot.contents);
    // Snapshots saved by older versions have canonical identities but no fingerprints or alias proofs.
    const legacy = {
        ...snapshot,
        metadata: {
            loadedSkills: {
                entries: snapshot.metadata.loadedSkills.entries.map(({ name, path, startLine, endLine }) => ({
                    name,
                    path,
                    startLine,
                    endLine,
                })),
            },
        },
    };
    const migrated = await f.compute({ state: {}, lastSnapshot: legacy });
    assert.equal(migrated.contents, snapshot.contents);
    const identityProofs = (entries) =>
        entries.map(({ name, path, startLine, endLine, digests }) => ({
            name,
            path,
            startLine,
            endLine,
            digests,
        }));

    assert.deepEqual(
        identityProofs(migrated.metadata.loadedSkills.entries),
        identityProofs(snapshot.metadata.loadedSkills.entries),
    );
    assert.ok(migrated.metadata.loadedSkills.entries.every((entry) => entry.aliases.length === 0));
});

test('verified skill aliases survive durable reload and authorize only their retained identity', async () => {
    const f = fixture();
    const result = await f.call('skill', { name: 'test-guide' });
    const snapshot = await f.compute();
    const restored = await f.compute({ state: {}, lastSnapshot: snapshot });
    assert.deepEqual(restored.metadata.loadedSkills.entries[0].aliases, ['test-guide']);
    const invocation = (name) => ({
        type: 'tool-invocation',
        toolInvocation: {
            state: 'result',
            toolName: 'skill',
            toolCallId: name,
            args: { name },
            result,
        },
    });
    const messages = [
        { role: 'assistant', content: { format: 2, parts: [invocation('test-guide'), invocation('unknown-guide')] } },
    ];
    const projected = projectObservationSkills({ messages }, restored.metadata.loadedSkills).messages;
    assert.equal(projected[0].content.parts[0].toolInvocation.result, '[tool result omitted]');
    assert.equal(projected[0].content.parts[1].toolInvocation.result, result);
});

test('changed source text refreshes retained guidance and unavailable skills are removed', async () => {
    const f = fixture();
    await f.call('skill', { name: 'test-guide' });
    await f.call('skill_read', { skillName: 'test-guide', path: 'references/boundaries.md' });
    const before = await f.compute();
    const changed = createSkill({
        name: 'test-guide',
        description: 'Guidance for test selection.',
        instructions: 'Use the revised contract.',
        references: { 'boundaries.md': 'Revised boundary' },
    });

    f.replace([changed]);
    const after = await f.compute({ lastSnapshot: before });
    assert.notEqual(after.cacheKey, before.cacheKey);
    assert.match(after.contents, /Use the revised contract\./);
    assert.match(after.contents, /Revised boundary/);
    assert.ok(!after.contents.includes(instructions));
    assert.ok(!after.contents.includes(reference));

    f.replace([]);
    const removed = await f.compute({ lastSnapshot: after });
    assert.deepEqual(removed.metadata.loadedSkills.entries, []);
    assert.ok(!removed.contents.includes('Use the revised contract.'));
});

test('failed reads, missing skills, media, and unrelated results do not become loaded guidance', async () => {
    const f = fixture();
    await f.call('skill', { name: 'missing' });
    await f.call('skill_read', { skillName: 'test-guide', path: 'references/missing.md' });
    await f.call('skill_read', { skillName: 'test-guide', path: 'references/boundaries.md', startLine: 100 });

    for (const [toolName, args, result] of [
        ['view', { path: 'SKILL.md' }, instructions],
        ['skill', { name: 'test-guide' }, { isError: true }],
        ['skill', { name: 'test-guide' }, 'Denied by a preToolUse hook.'],
        ['skill_read', { skillName: 'test-guide', path: 'assets/picture.png' }, { __workspaceMedia: true }],
    ]) {
        await f.processor.processToolResult({ toolName, args, result, state: f.state });
    }

    assert.equal(await f.compute(), undefined);
    await f.call('skill', { name: 'test-guide' });
    assert.ok((await f.compute()).contents.includes(instructions), 'A failed attempt must not prevent retry.');
});

test('reference ranges stay distinct and an unloaded thread gets no other thread guidance', async () => {
    const f = fixture();
    await f.call('skill_read', {
        skillName: 'test-guide',
        path: 'references/boundaries.md',
        startLine: 1,
        endLine: 1,
    });
    await f.call('skill_read', {
        skillName: 'test-guide',
        path: 'references/boundaries.md',
        startLine: 2,
        endLine: 2,
    });
    const snapshot = await f.compute();
    assert.ok(snapshot.contents.includes('First boundary'));
    assert.ok(snapshot.contents.includes('Second boundary'));
    assert.ok(!snapshot.contents.includes('Failure boundary'));
    const excerpts = snapshot.contents.split('\n\n### ').slice(1);
    assert.ok(
        excerpts.some(
            (excerpt) =>
                excerpt.includes('references/boundaries.md (lines 1-1)') &&
                excerpt.includes('First boundary') &&
                !excerpt.includes('Second boundary'),
        ),
    );
    assert.ok(
        excerpts.some(
            (excerpt) =>
                excerpt.includes('references/boundaries.md (lines 2-2)') &&
                excerpt.includes('Second boundary') &&
                !excerpt.includes('First boundary'),
        ),
    );
    assert.equal(snapshot.metadata.loadedSkills.entries.length, 2);
    assert.equal(await f.compute({ state: {} }), undefined);
});

test('existing tool history seeds loaded guidance and newly required skills can still be loaded', async () => {
    const f = fixture([
        skillInput(),
        createSkill({
            name: 'other-guide',
            description: 'Another workflow.',
            instructions: 'Check the other contract.',
        }),
    ]);
    const result = await f.call('skill', { name: 'test-guide' });
    const snapshot = await f.compute({
        state: {},
        messages: [
            {
                role: 'assistant',
                content: {
                    parts: [
                        {
                            type: 'tool-invocation',
                            toolInvocation: {
                                state: 'result',
                                toolName: 'skill',
                                args: { name: 'test-guide' },
                                result,
                            },
                        },
                        {
                            type: 'tool-invocation',
                            toolInvocation: {
                                state: 'result',
                                toolName: 'skill',
                                args: { name: 'test-guide' },
                                result: 'Denied by a preToolUse hook.',
                            },
                        },
                        {
                            type: 'tool-invocation',
                            toolInvocation: {
                                state: 'result',
                                toolName: 'skill',
                                args: { name: 'other-guide' },
                                result: 'Denied by a preToolUse hook.',
                            },
                        },
                    ],
                },
            },
        ],
    });

    assert.ok(snapshot.contents.includes(instructions));
    assert.ok(!snapshot.contents.includes('Check the other contract.'));
    await f.call('skill', { name: 'other-guide' });
    const extended = await f.compute({ lastSnapshot: snapshot });
    assert.ok(extended.contents.includes(instructions));
    assert.ok(extended.contents.includes('Check the other contract.'));
});

test('repeated historical refusals reuse source and range reads without hiding earlier successes', async () => {
    const registry = resolveAgentSkills([
        skillInput(),
        createSkill({ name: 'denied-guide', description: 'Refused guidance.', instructions: 'Never loaded.' }),
        createSkill({
            name: 'unavailable-guide',
            description: 'Unavailable guidance.',
            instructions: 'Missing source.',
        }),
    ]);
    const tools = createSkillTools(registry);
    const skillArgs = { name: 'test-guide' };
    const rangeArgs = { skillName: 'test-guide', path: 'references/boundaries.md', startLine: 1, endLine: 1 };
    const skillResult = await tools.skill.execute(skillArgs, {});
    const rangeResult = await tools.skill_read.execute(rangeArgs, {});
    // Instrument the native registry's asset boundary, not its skill resolution or formatting.
    // Simulate a source disappearing from the filesystem after the catalog was loaded.
    const readAsset = registry.getAsset.bind(registry);
    const assetReads = [];
    const getSkill = registry.get.bind(registry);
    let missingLookups = 0;

    registry.get = async (name) => {
        if (name === 'absent-guide') missingLookups++;

        return getSkill(name);
    };

    registry.getAsset = async (name, path) => {
        assetReads.push([name, path]);
        if (name === 'inline/unavailable-guide/SKILL.md' && path === 'SKILL.md') return null;

        return readAsset(name, path);
    };

    const denied = 'Denied by a preToolUse hook.';
    const invocation = (toolName, args, result = denied) => ({
        type: 'tool-invocation',
        toolInvocation: { toolName, args, result, state: 'result' },
    });
    const histories = [invocation('skill', skillArgs, skillResult), invocation('skill_read', rangeArgs, rangeResult)];

    for (let index = 0; index < 20; index++) {
        const alias = index % 2 === 0 ? 'inline/test-guide/SKILL.md' : 'test-guide';
        histories.push(
            invocation('skill', { name: alias }),
            invocation('skill_read', { ...rangeArgs, skillName: alias }),
            invocation('skill_read', { ...rangeArgs, skillName: alias, startLine: 2, endLine: 2 }),
            invocation('skill_read', { ...rangeArgs, skillName: alias, path: 'references/missing.md' }),
            invocation('skill', { name: 'denied-guide' }),
            invocation('skill', { name: 'unavailable-guide' }),
            invocation('skill', { name: 'absent-guide' }),
        );
    }

    const processor = new SkillsGuidanceProcessor(async () => registry);
    const compute = () =>
        processor.computeStateSignal({
            state: {},
            stepNumber: 0,
            contextWindow: { hasSnapshot: false },
            messages: [{ role: 'assistant', content: { parts: histories } }],
        });
    const snapshot = await compute();
    assert.ok(snapshot.contents.includes(instructions));
    assert.ok(snapshot.contents.includes('First boundary'));
    assert.ok(!snapshot.contents.includes('Second boundary'));
    assert.ok(!snapshot.contents.includes('Never loaded.'));
    assert.ok(!snapshot.contents.includes('Missing source.'));
    assert.equal(snapshot.metadata.loadedSkills.entries.length, 2);
    const count = (name, path) =>
        assetReads.filter(([readName, readPath]) => readName === name && readPath === path).length;

    assert.equal(
        count('inline/test-guide/SKILL.md', 'SKILL.md'),
        1,
        'Aliases and ranges share one source read per compute.',
    );
    assert.equal(
        count('inline/test-guide/SKILL.md', 'references/boundaries.md'),
        2,
        'Each distinct reference range is checked once.',
    );
    assert.equal(
        count('inline/test-guide/SKILL.md', 'references/missing.md'),
        1,
        'A missing reference is only checked once.',
    );
    assert.equal(
        count('inline/denied-guide/SKILL.md', 'SKILL.md'),
        1,
        'Refused-only history does not repeatedly read a source.',
    );
    assert.equal(
        count('inline/unavailable-guide/SKILL.md', 'SKILL.md'),
        1,
        'A failed source read is only tried once per compute.',
    );
    assert.equal(missingLookups, 1, 'A missing identifier is only resolved once.');
    assetReads.length = 0;
    assert.deepEqual((await compute()).metadata, snapshot.metadata);
    assert.equal(
        count('inline/test-guide/SKILL.md', 'SKILL.md'),
        1,
        'A subsequent compute still refreshes current source.',
    );
    assert.equal(missingLookups, 2);
});

test('same-name filesystem skills remain distinct and file edits update the retained text', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'htp-loaded-skills-'));
    t.after(() => rm(directory, { recursive: true, force: true }));

    for (const root of ['first', 'second']) {
        const skillPath = join(directory, root, 'test-guide');
        await mkdir(join(skillPath, 'references'), { recursive: true });
        await writeFile(
            join(skillPath, 'SKILL.md'),
            `---\nname: test-guide\ndescription: Test guidance.\n---\n${root} instructions`,
        );
        await writeFile(join(skillPath, 'references', 'guide.md'), `${root} reference`);
    }

    const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: directory }),
        skills: ['first', 'second'],
        checkSkillFileMtime: true,
    });
    const registry = workspace.skills;
    const processor = new SkillsGuidanceProcessor(async () => registry);
    const state = {};
    const tools = createSkillTools(registry);

    for (const root of ['first', 'second']) {
        const args = { name: `${root}/test-guide/SKILL.md` };
        const result = await tools.skill.execute(args, {});
        await processor.processToolResult({ toolName: 'skill', args, result, state });
    }

    const args = { skillName: 'first/test-guide/SKILL.md', path: 'references/guide.md' };
    await processor.processToolResult({
        toolName: 'skill_read',
        args,
        result: await tools.skill_read.execute(args, {}),
        state,
    });
    const compute = (lastSnapshot) =>
        processor.computeStateSignal({
            messages: [],
            stepNumber: 1,
            state,
            lastSnapshot,
            contextWindow: { hasSnapshot: false },
        });
    const snapshot = await compute();
    assert.match(snapshot.contents, /first instructions/);
    assert.match(snapshot.contents, /second instructions/);
    assert.match(snapshot.contents, /first reference/);
    assert.equal(snapshot.metadata.loadedSkills.entries.length, 3);

    const file = join(directory, 'first/test-guide/SKILL.md');
    await writeFile(file, '---\nname: test-guide\ndescription: Test guidance.\n---\nRevised file instructions');
    await writeFile(join(directory, 'first/test-guide/references/guide.md'), 'Revised file reference');
    const revised = await compute(snapshot);
    assert.match(revised.contents, /Revised file instructions/);
    assert.match(revised.contents, /Revised file reference/);
    assert.match(revised.contents, /second instructions/);
    assert.ok(!revised.contents.includes('first instructions'));
    assert.ok(!revised.contents.includes('first reference'));

    await rm(file);
    const deleted = await compute(revised);
    assert.match(deleted.contents, /second instructions/);
    assert.ok(!deleted.contents.includes('Revised file instructions'));
    assert.ok(!deleted.contents.includes('Revised file reference'));
});

test('retention is bounded and never presents a truncated skill as complete guidance', async () => {
    const inputs = Array.from({ length: 34 }, (_, index) =>
        createSkill({ name: `guide-${index}`, description: 'Test guidance.', instructions: `Rule ${index}.` }),
    );

    inputs.push(createSkill({ name: 'large-guide', description: 'Large guidance.', instructions: 'x'.repeat(64_001) }));
    const f = fixture(inputs);

    for (const input of inputs) {
        await f.call('skill', { name: input.name });
    }

    const snapshot = await f.compute();
    assert.ok(snapshot.metadata.loadedSkills.entries.length <= 32);
    assert.match(snapshot.contents, /Rule 33\./);
    assert.ok(!snapshot.contents.includes('Rule 0.'));
    assert.ok(!snapshot.contents.includes('xxxx'));
    assert.ok(!snapshot.metadata.loadedSkills.entries.some((entry) => entry.name.includes('large-guide')));
    assert.equal(
        snapshot.metadata.loadedSkills.entries.length,
        32,
        'An oversized read must not consume a retention slot.',
    );
});

test('a repeat read using a canonical location does not consume a second retention slot', async () => {
    const inputs = Array.from({ length: 32 }, (_, index) =>
        createSkill({ name: `guide-${index}`, description: 'Test guidance.', instructions: `Rule ${index}.` }),
    );
    const f = fixture(inputs);

    for (const input of inputs) {
        await f.call('skill', { name: input.name });
    }

    await f.call('skill', { name: 'inline/guide-31/SKILL.md' });
    const snapshot = await f.compute();
    assert.equal(snapshot.metadata.loadedSkills.entries.length, 32);
    assert.match(snapshot.contents, /Rule 0\./, 'An alias repeat must not evict an unrelated loaded skill.');
});

test('reread recency also controls eviction when the character budget binds first', async () => {
    const inputs = Array.from({ length: 4 }, (_, index) =>
        createSkill({
            name: `guide-${index}`,
            description: 'Large guidance.',
            instructions: `Rule for guide-${index}.\n${'x'.repeat(20_000)}`,
        }),
    );
    const f = fixture(inputs);
    for (const input of inputs.slice(0, 3)) await f.call('skill', { name: input.name });
    const full = await f.compute();
    assert.equal(full.metadata.loadedSkills.entries.length, 3);
    await f.call('skill', { name: 'guide-0' });
    const touched = await f.compute({
        lastSnapshot: full,
        contextWindow: { hasSnapshot: true },
        tracking: { currentCacheKey: full.cacheKey },
    });

    assert.equal(touched.contents, full.contents);
    const recreated = fixture(inputs);
    await recreated.call('skill', { name: 'guide-3' });
    const selected = await recreated.compute({ lastSnapshot: touched });
    assert.match(selected.contents, /Rule for guide-0\./);
    assert.doesNotMatch(selected.contents, /Rule for guide-1\./);
    assert.match(selected.contents, /Rule for guide-2\./);
    assert.match(selected.contents, /Rule for guide-3\./);
    assert.equal(selected.metadata.loadedSkills.entries.length, 3);
});

function toolExchange(toolCallId, toolName, input, value, type = 'text') {
    return [
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName, input }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName, output: { type, value } }] },
    ];
}

const familyInput = (mainSize = 12_000, referenceSize = 20_000) =>
    createSkill({
        name: 'required-guide',
        description: 'Recurring task guidance.',
        instructions: `REQUIRED_MAIN_CANARY\n${'m'.repeat(mainSize)}`,
        references: { 'contract.md': `REQUIRED_REFERENCE_CANARY\n${'r'.repeat(referenceSize)}` },
    });

test('character pressure retains a loaded main with its newer reference and restores stable family recency', async () => {
    const inputs = [
        familyInput(),
        createSkill({
            name: 'old-audit',
            description: 'Earlier audit.',
            instructions: `OLD_AUDIT\n${'a'.repeat(40_000)}`,
        }),
    ];
    const f = fixture(inputs);
    await f.call('skill', { name: 'required-guide' });
    await f.call('skill', { name: 'old-audit' });
    await f.call('skill_read', { skillName: 'required-guide', path: 'references/contract.md' });
    const selected = await f.compute();
    assert.ok(selected.contents.includes(inputs[0].instructions));
    assert.match(selected.contents, /REQUIRED_REFERENCE_CANARY/);
    assert.doesNotMatch(selected.contents, /OLD_AUDIT/);
    assert.equal(selected.metadata.loadedSkills.entries.length, 2);
    const restored = await fixture(inputs).compute({ lastSnapshot: selected });
    assert.equal(restored.cacheKey, selected.cacheKey, 'unchanged restoration must not churn recency or snapshots');
    assert.equal(restored.contents, selected.contents);
});

test('entry pressure reserves a main slot for the most recently used reference', async () => {
    const inputs = [
        familyInput(100, 100),
        ...Array.from({ length: 31 }, (_, i) =>
            createSkill({ name: `older-${i}`, description: 'Earlier guidance.', instructions: `Earlier rule ${i}.` }),
        ),
    ];
    const f = fixture(inputs);
    await f.call('skill', { name: 'required-guide' });
    const original = await f.compute();
    for (const input of inputs.slice(1)) await f.call('skill', { name: input.name });
    await f.call('skill_read', { skillName: 'required-guide', path: 'references/contract.md' });
    const selected = await f.compute({ lastSnapshot: original });
    assert.equal(selected.metadata.loadedSkills.entries.length, 32);
    assert.match(selected.contents, /REQUIRED_MAIN_CANARY/);
    assert.match(selected.contents, /REQUIRED_REFERENCE_CANARY/);
    assert.doesNotMatch(selected.contents, /Earlier rule 0\./);
    assert.match(selected.contents, /Earlier rule 30\./);
});

test('a refused main does not turn an independently loaded reference into an implicit activation', async () => {
    const f = fixture([familyInput()]);
    await f.processor.processToolResult({
        toolName: 'skill',
        args: { name: 'required-guide' },
        result: 'Denied by a preToolUse hook.',
        state: f.state,
    });
    await f.call('skill_read', { skillName: 'required-guide', path: 'references/contract.md' });
    const selected = await f.compute();
    assert.equal(selected.metadata.loadedSkills.entries.length, 1);
    assert.match(selected.contents, /REQUIRED_REFERENCE_CANARY/);
    assert.doesNotMatch(selected.contents, /REQUIRED_MAIN_CANARY/);
});

test('a family larger than the snapshot budget keeps its main and leaves the unretained reference result intact', async () => {
    const f = fixture([familyInput(30_000, 40_000)]);
    await f.call('skill', { name: 'required-guide' });
    const args = { skillName: 'required-guide', path: 'references/contract.md' };
    const result = await f.call('skill_read', args);
    const selected = await f.compute();
    assert.match(selected.contents, /REQUIRED_MAIN_CANARY/);
    assert.doesNotMatch(selected.contents, /REQUIRED_REFERENCE_CANARY/);
    assert.equal(selected.metadata.loadedSkills.entries.length, 1);
    const prompt = [...toolExchange('large-reference', 'skill_read', args, result), stateMessage(selected)];
    assert.equal(await f.processor.processLLMRequest({ prompt, state: f.state }), undefined);
    assert.equal(prompt[1].content[0].output.value, result);
});

test('native trimmed-history restoration keeps a recently used reference with its loaded main', async (t) => {
    const inputs = [
        familyInput(),
        createSkill({
            name: 'old-audit',
            description: 'Earlier audit.',
            instructions: `OLD_AUDIT\n${'a'.repeat(40_000)}`,
        }),
    ];
    const registry = resolveAgentSkills(inputs);
    const storage = new LibSQLStore({ id: 'coherent-skill-family', url: 'file::memory:' });
    t.after(() => storage.close());
    const prompts = [];
    const loads = [
        { toolName: 'skill', input: { name: 'required-guide' } },
        { toolName: 'skill', input: { name: 'old-audit' } },
        { toolName: 'skill_read', input: { skillName: 'required-guide', path: 'references/contract.md' } },
    ];
    let calls = 0;
    // Replace only the external model; native tools, source verification,
    // snapshots, prompt projection and persistent restoration all run normally.
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async ({ prompt }) => {
            prompts.push(prompt);
            const index = calls++;
            const load = loads[index];

            return {
                content: load
                    ? [
                          {
                              type: 'tool-call',
                              toolCallId: `family-load-${index}`,
                              toolName: load.toolName,
                              input: JSON.stringify(load.input),
                          },
                      ]
                    : [{ type: 'text', text: 'Guidance loaded.' }],
                finishReason: load ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const makeAgent = (lastMessages) => {
        const processor = new SkillsGuidanceProcessor(async () => registry);

        return new Mastra({
            storage,
            agents: {
                agent: new Agent({
                    id: 'coherent-family-agent',
                    name: 'Coherent family fixture',
                    instructions: 'Apply the loaded guidance.',
                    skills: inputs,
                    model,
                    memory: new Memory({ storage, options: { lastMessages, semanticRecall: false } }),
                    inputProcessors: [processor],
                    outputProcessors: [processor],
                }),
            },
        }).getAgent('agent');
    };
    const options = { memory: { thread: 'family-thread', resource: 'family-resource' }, maxSteps: 4 };
    await makeAgent(100).generate('Load the guidance.', options);
    const text = (message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
    const snapshot = (prompt) =>
        prompt.filter((message) => text(message).includes('This snapshot replaces earlier retained skill context.'));
    const initial = snapshot(prompts[3]);
    assert.equal(initial.length, 1);
    assert.ok(text(initial[0]).includes('m'.repeat(12_000)));
    assert.ok(text(initial[0]).includes('r'.repeat(20_000)));
    assert.equal(text(initial[0]).includes('OLD_AUDIT'), false);

    await makeAgent(1).generate('Apply the same contract.', options);
    const restored = snapshot(prompts.at(-1));
    assert.equal(restored.length, 1);
    assert.ok(text(restored[0]).includes('m'.repeat(12_000)));
    assert.ok(text(restored[0]).includes('r'.repeat(20_000)));
    assert.equal(text(restored[0]).includes('OLD_AUDIT'), false);
});

const stateMessage = (snapshot) => ({
    role: 'user',
    content: [{ type: 'text', text: `<state>${snapshot.contents}</state>` }],
});

test('prompt compaction preserves unretained ranges, refusals, errors, and unrelated results', async () => {
    const f = fixture();
    const input = { skillName: 'test-guide', path: 'references/boundaries.md', startLine: 1, endLine: 1 };
    const first = await f.call('skill_read', input);
    const snapshot = await f.compute();
    const read = toolExchange('read', 'skill_read', input, first);
    const others = [
        ...toolExchange('other-range', 'skill_read', { ...input, startLine: 2, endLine: 2 }, first),
        ...toolExchange('refused', 'skill_read', input, 'Denied by preToolUse hook.'),
        ...toolExchange('error', 'skill_read', input, first, 'error-text'),
        ...toolExchange('other-tool', 'view', { path: 'references/boundaries.md' }, first),
        { role: 'tool', content: [{ type: 'future-provider-part', marker: 'keep this part' }] },
    ];
    const prompt = [...read, ...others, stateMessage(snapshot)];
    const result = await f.processor.processLLMRequest({ prompt, state: f.state });
    assert.notEqual(result.prompt[1].content[0].output.value, first);
    assert.deepEqual(result.prompt[0], read[0]);
    assert.equal(result.prompt[1].content[0].toolCallId, 'read', 'Compaction must preserve tool-call pairing.');
    assert.deepEqual(result.prompt.slice(2), prompt.slice(2));
    assert.equal(prompt[1].content[0].output.value, first, 'The original prompt must not be mutated.');
    assert.equal(
        await f.processor.processLLMRequest({ prompt: [...read, ...others], state: f.state }),
        undefined,
        'Without the actual full snapshot, all original results must survive.',
    );
});

test('prior verified skill versions can be compacted after refresh and recreation', async () => {
    const f = fixture();
    const input = { name: 'test-guide' };
    const before = await f.call('skill', input);
    const snapshot = await f.compute();
    const revised = 'Revised independent expectations and observable outcomes.';
    const recreated = fixture([
        createSkill({ name: 'test-guide', description: 'Guidance for test selection.', instructions: revised }),
    ]);
    const updated = await recreated.compute({ lastSnapshot: snapshot });
    const prompt = [...toolExchange('old-version', 'skill', input, before), stateMessage(updated)];
    const projected = await recreated.processor.processLLMRequest({ prompt, state: recreated.state });
    assert.ok(!JSON.stringify(projected.prompt).includes(before));
    assert.ok(JSON.stringify(projected.prompt).includes(revised));
});

test('older versions remain compactable with active proof but unverified history stays intact', async () => {
    const input = { name: 'test-guide' };
    const f = fixture();
    const original = await f.call('skill', input);
    const messages = [
        {
            role: 'assistant',
            content: {
                parts: [
                    {
                        type: 'tool-invocation',
                        toolInvocation: { state: 'result', toolName: 'skill', args: input, result: original },
                    },
                ],
            },
        },
    ];
    const first = await f.compute({ messages });
    let latest = first;
    const version = (index) =>
        createSkill({ name: 'test-guide', description: 'Test guidance.', instructions: `Version ${index}.` });

    for (let index = 1; index <= 5; index++) {
        f.replace([version(index)]);
        latest = await f.compute({ lastSnapshot: latest, messages });
    }

    const prompt = [...toolExchange('old', 'skill', input, original), stateMessage(latest)];
    assert.ok(latest.metadata.loadedSkills.entries[0].digests.length <= 4);
    const projected = await f.processor.processLLMRequest({ prompt, state: f.state });
    assert.ok(
        !JSON.stringify(projected.prompt).includes(original),
        'The original proof stays available while its result is active.',
    );

    const recreated = fixture([version(5)]);
    const restored = await recreated.compute({
        lastSnapshot: latest,
        messages,
        threadId: 'test-thread',
        activeStateSignals: [
            {
                id: 'old-snapshot',
                metadata: {
                    ...first.metadata,
                    state: { id: 'htp-skills-guidance', threadId: 'test-thread', mode: 'snapshot' },
                },
            },
        ],
        messageList: { removeByIds() {} },
    });
    const restoredPrompt = [...toolExchange('old', 'skill', input, original), stateMessage(restored)];
    const restoredProjection = await recreated.processor.processLLMRequest({
        prompt: restoredPrompt,
        state: recreated.state,
    });

    assert.ok(
        !JSON.stringify(restoredProjection.prompt).includes(original),
        'A native snapshot in reloaded history recovers the older proof.',
    );

    const noProof = fixture([version(5)]);
    const current = await noProof.compute({ lastSnapshot: latest, messages });
    const unprovenPrompt = [...toolExchange('old', 'skill', input, original), stateMessage(current)];
    assert.equal(
        await noProof.processor.processLLMRequest({ prompt: unprovenPrompt, state: noProof.state }),
        undefined,
        'Never guess that an old response was successful without proof.',
    );
});

test('a refreshed supporting reference replaces its previously verified response', async () => {
    const f = fixture();
    const input = { skillName: 'test-guide', path: 'references/boundaries.md' };
    const before = await f.call('skill_read', input);
    const snapshot = await f.compute();
    const revised = 'Revised boundary conditions.';
    f.replace([
        createSkill({
            name: 'test-guide',
            description: 'Guidance for test selection.',
            instructions,
            references: { 'boundaries.md': revised },
        }),
    ]);
    const updated = await f.compute({ lastSnapshot: snapshot });
    const prompt = [...toolExchange('old-reference', 'skill_read', input, before), stateMessage(updated)];
    const projected = await f.processor.processLLMRequest({ prompt, state: f.state });
    assert.notEqual(projected.prompt[1].content[0].output.value, before);
    assert.ok(JSON.stringify(projected.prompt).includes(revised));
});

test('an oversized unretained skill remains fully visible in its tool result', async () => {
    const large = createSkill({
        name: 'large-guide',
        description: 'Large instructions.',
        instructions: 'x'.repeat(64_001),
    });
    const f = fixture([skillInput(), large]);
    const input = { name: 'large-guide' };
    const result = await f.call('skill', input);
    await f.call('skill', { name: 'test-guide' });
    const snapshot = await f.compute();
    const prompt = [...toolExchange('large', 'skill', input, result), stateMessage(snapshot)];
    assert.equal(await f.processor.processLLMRequest({ prompt, state: f.state }), undefined);
    assert.equal(prompt[1].content[0].output.value, result);
});

test('successive native skill snapshots replace live copies while preserving history and other messages', async (t) => {
    const storage = new LibSQLStore({ id: 'snapshot-replacement', url: 'file::memory:' });
    t.after(() => storage.close());
    const names = ['first-guide', 'second-guide', 'third-guide'];
    const rules = (name) =>
        [
            `Rules for ${name}.`,
            ...Array.from(
                { length: 50 },
                (_, index) =>
                    `Rule ${index + 1}: Validate contract ${index + 1} for ${name} against independent expectations.`,
            ),
        ].join('\n');
    const inputs = names.map((name) =>
        createSkill({ name, description: 'Synthetic guidance.', instructions: rules(name) }),
    );
    const registry = resolveAgentSkills(inputs);
    const prompts = [];
    let calls = 0;
    // Only the model is mocked; native signals, prompt construction, storage, and reload run normally.
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async ({ prompt }) => {
            prompts.push(prompt);
            const index = calls++;
            let skillIndex;

            if (index < 2) {
                skillIndex = index;
            } else if (index === 3) {
                skillIndex = 2;
            } else {
                skillIndex = undefined;
            }

            return {
                content:
                    skillIndex !== undefined
                        ? [
                              {
                                  type: 'tool-call',
                                  toolCallId: `load-${index}`,
                                  toolName: 'skill',
                                  input: JSON.stringify({ name: inputs[skillIndex].name }),
                              },
                          ]
                        : [{ type: 'text', text: 'Done.' }],
                finishReason: skillIndex !== undefined ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const makeAgent = (lastMessages = 100) => {
        const processor = new SkillsGuidanceProcessor(async () => registry);
        const agent = new Agent({
            id: 'snapshot-replacement-agent',
            name: 'Snapshot fixture',
            model,
            skills: inputs,
            instructions: 'Load the requested skills.',
            memory: new Memory({ storage, options: { lastMessages, semanticRecall: false } }),
            inputProcessors: [
                processor,
                {
                    id: 'unrelated-state',
                    computeStateSignal: () => ({ cacheKey: 'unchanged', contents: 'Unrelated browser state.' }),
                },
            ],
            outputProcessors: [processor],
        });

        return new Mastra({ storage, agents: { agent } }).getAgent('agent');
    };
    const threadId = 'replacement-thread';
    const options = { memory: { thread: threadId, resource: 'replacement-resource' }, maxSteps: 4 };
    await makeAgent().generate('Load both skills.', options);
    const text = (message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
    const snapshots = (prompt) =>
        prompt.filter((message) => text(message).includes('This snapshot replaces earlier retained skill context.'));
    const latest = snapshots(prompts[2]);
    const ruleCopies = (prompt, name) => JSON.stringify(prompt).split(`Rules for ${name}.`).length - 1;
    assert.equal(ruleCopies(prompts[2], 'first-guide'), 1, 'Retained first skill must appear exactly once.');
    assert.equal(ruleCopies(prompts[2], 'second-guide'), 1, 'Retained second skill must appear exactly once.');
    // Reconstruct the unfiltered prompt by restoring the exact original tool output
    // to its unchanged tool result envelope, with all other model input held constant.
    const unfiltered = prompts[2].map((message) =>
        message.role === 'tool'
            ? {
                  ...message,
                  content: message.content.map((part) =>
                      part.type === 'tool-result' && part.toolName === 'skill'
                          ? {
                                ...part,
                                output: {
                                    type: 'text',
                                    value: rules(names[Number(part.toolCallId.slice('load-'.length))]),
                                },
                            }
                          : part,
                  ),
              }
            : message,
    );
    const beforeBytes = Buffer.byteLength(JSON.stringify(unfiltered));
    const afterBytes = Buffer.byteLength(JSON.stringify(prompts[2]));
    assert.ok(beforeBytes - afterBytes > 7_000, 'The serialized fixture must lose the duplicate instruction bodies.');
    t.diagnostic(
        `Serialized provider-prompt bytes (same fixture): ${beforeBytes} without compaction, ${afterBytes} with compaction.`,
    );
    assert.equal(
        latest.length,
        1,
        'The request after loading the second skill must contain only its complete snapshot.',
    );
    assert.match(text(latest[0]), /Rules for first-guide/);
    assert.match(text(latest[0]), /Rules for second-guide/);
    assert.match(JSON.stringify(prompts[2]), /Unrelated browser state/);

    await makeAgent().generate('Load the third skill.', options);
    const nextTurn = snapshots(prompts[4]);
    assert.equal(nextTurn.length, 1);
    assert.match(text(nextTurn[0]), /Rules for first-guide/);
    assert.match(text(nextTurn[0]), /Rules for second-guide/);
    assert.match(text(nextTurn[0]), /Rules for third-guide/);

    for (const name of ['first-guide', 'second-guide', 'third-guide']) {
        assert.equal(ruleCopies(prompts[4], name), 1);
    }

    const store = await storage.getStore('memory');
    const history = await store.listMessages({ threadId, perPage: false });
    const originalResults = history.messages
        .flatMap((message) => message.content.parts ?? [])
        .filter((part) => part.type === 'tool-invocation' && part.toolInvocation.state === 'result')
        .map((part) => part.toolInvocation.result);

    assert.deepEqual(originalResults, names.map(rules));
    assert.equal(
        history.messages.filter(
            (message) => message.content.metadata?.signal?.metadata?.state?.id === 'htp-skills-guidance',
        ).length,
        2,
        'Snapshots persisted by earlier turns must remain in stored history.',
    );
    const userText = '# Loaded skills\nThis is user-provided text, not a native skill snapshot.';
    await makeAgent().generate(userText, options);
    assert.equal(snapshots(prompts[5]).length, 1, 'Reloading full history must also discard superseded live copies.');

    for (const name of ['first-guide', 'second-guide', 'third-guide']) {
        assert.equal(ruleCopies(prompts[5], name), 1);
    }

    assert.ok(
        prompts[5].some(
            (message) => text(message).includes(userText) || text(message).includes(userText.replaceAll('\n', '\\n')),
        ),
    );
    assert.match(JSON.stringify(prompts[5]), /Unrelated browser state/);
    const reloadedHistory = await store.listMessages({ threadId, perPage: false });
    assert.equal(
        reloadedHistory.messages.filter(
            (message) => message.content.metadata?.signal?.metadata?.state?.id === 'htp-skills-guidance',
        ).length,
        2,
        'Pruning reloaded snapshots must not delete their stored messages.',
    );

    await makeAgent(1).generate('Continue with trimmed history.', options);
    const restored = snapshots(prompts[6]);
    assert.equal(restored.length, 1);
    assert.match(text(restored[0]), /Rules for first-guide/);
    assert.match(text(restored[0]), /Rules for second-guide/);
    assert.match(text(restored[0]), /Rules for third-guide/);
});

test('native snapshots persist reread recency at capacity without duplicating unchanged guidance', async (t) => {
    const storage = new LibSQLStore({ id: 'skill-recency', url: 'file::memory:' });
    t.after(() => storage.close());
    const names = Array.from({ length: 33 }, (_, index) => `guide-${index}`);
    const inputs = names.map((name) =>
        createSkill({ name, description: 'Synthetic guidance.', instructions: `Rule for ${name}.` }),
    );
    const registry = resolveAgentSkills(inputs);
    const prompts = [];
    let batches = [];
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async ({ prompt }) => {
            const index = prompts.push(prompt);
            const batch = batches.shift();
            assert.ok(batch, 'Unexpected model request');

            return {
                content: batch.length
                    ? batch.map((name, call) => ({
                          type: 'tool-call',
                          toolName: 'skill',
                          toolCallId: `load-${index}-${call}`,
                          input: JSON.stringify({ name }),
                      }))
                    : [{ type: 'text', text: 'Done.' }],
                finishReason: batch.length ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const makeAgent = (lastMessages = 100) => {
        const processor = new SkillsGuidanceProcessor(async () => registry);
        const agent = new Agent({
            id: 'recency-agent',
            name: 'Recency fixture',
            model,
            skills: inputs,
            instructions: 'Load the requested synthetic guidance.',
            memory: new Memory({ storage, options: { lastMessages, semanticRecall: false } }),
            inputProcessors: [processor],
            outputProcessors: [processor],
        });

        return new Mastra({ storage, agents: { agent } }).getAgent('agent');
    };
    const threadId = 'recency-thread';
    const options = { memory: { thread: threadId, resource: 'recency-resource' }, maxSteps: 5 };
    const snapshotText = () => {
        const snapshots = prompts
            .at(-1)
            .flatMap((message) =>
                Array.isArray(message.content)
                    ? message.content
                          .filter(
                              (part) =>
                                  part.type === 'text' &&
                                  part.text.includes('This snapshot replaces earlier retained skill context.'),
                          )
                          .map((part) => part.text)
                    : [],
            );

        assert.equal(snapshots.length, 1, 'Only one retained snapshot is model-visible.');

        return snapshots[0];
    };
    const store = await storage.getStore('memory');
    const snapshotCount = async () =>
        (await store.listMessages({ threadId, perPage: false })).messages.filter(
            (message) => message.content.metadata?.signal?.metadata?.state?.id === 'htp-skills-guidance',
        ).length;

    // Load the oldest two sequentially so their relative recency is independent
    // of the completion order of the remaining parallel tool calls.
    batches = [[names[0]], [names[1]], names.slice(2, 32), []];
    await makeAgent().generate('Load 32 skills.', options);
    const full = snapshotText();
    for (const name of names.slice(0, 32)) assert.ok(full.includes(`Rule for ${name}.`));
    const beforeCount = await snapshotCount();

    batches = [[names[0]], []];
    await makeAgent().generate('Read the oldest skill.', options);
    assert.equal(snapshotText(), full, 'Recency-only changes keep the rendered guidance byte-identical.');
    assert.equal(await snapshotCount(), beforeCount + 1, 'The oldest reread must persist recency.');
    batches = [[names[0]], []];
    await makeAgent().generate('Read the most recent skill again.', options);
    assert.equal(snapshotText(), full);
    assert.equal(
        await snapshotCount(),
        beforeCount + 1,
        'Repeating the new MRU in a new run must not emit another snapshot.',
    );

    // A new processor with a trimmed native memory window must recover the
    // new recency without relying on old tool-call results or per-run state.
    batches = [[names[32]], []];
    await makeAgent(1).generate('Load another skill after history trimming.', options);
    const selected = snapshotText();
    assert.ok(selected.includes('Rule for guide-0.'), 'The reread skill must survive eviction.');
    assert.ok(!selected.includes('Rule for guide-1.'), 'The next least recently used skill must be evicted.');
    for (const name of names.slice(2)) assert.ok(selected.includes(`Rule for ${name}.`));
    assert.equal(selected.split('Rule for guide-').length - 1, 32);
});

test('native state signals restore guidance after tool history is trimmed and the agent is recreated', async (t) => {
    const storage = new LibSQLStore({ id: 'loaded-skills-fixture', url: 'file::memory:' });
    t.after(() => storage.close());
    const memory = new Memory({ storage, options: { lastMessages: 1, semanticRecall: false } });
    let calls = 0;
    const prompts = [];
    const model = new MastraLanguageModelV2Mock({
        doGenerate: async ({ prompt }) => {
            prompts.push(prompt);
            const first = calls++ === 0;

            return {
                content: first
                    ? [
                          {
                              type: 'tool-call',
                              toolCallId: 'load-guide',
                              toolName: 'skill',
                              input: '{"name":"test-guide"}',
                          },
                          {
                              type: 'tool-call',
                              toolCallId: 'load-reference',
                              toolName: 'skill_read',
                              input: '{"skillName":"test-guide","path":"references/boundaries.md"}',
                          },
                      ]
                    : [{ type: 'text', text: 'Continuing implementation.' }],
                finishReason: first ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        },
    });
    const makeAgent = () => {
        const registry = resolveAgentSkills([skillInput()]);
        const processor = new SkillsGuidanceProcessor(async () => registry);
        const agent = new Agent({
            id: 'loaded-skills-agent',
            name: 'Loaded skills fixture',
            instructions: 'Use the relevant skill and continue the task.',
            model,
            skills: [skillInput()],
            memory,
            inputProcessors: [processor],
            outputProcessors: [processor],
        });
        const mastra = new Mastra({ storage, agents: { agent } });

        return mastra.getAgent('agent');
    };
    const options = { memory: { thread: 'loaded-skills-thread', resource: 'skills-workspace' }, maxSteps: 4 };
    await makeAgent().generate('Implement the change.', options);
    await makeAgent().generate('Continue the same task.', options);
    assert.equal(prompts.length, 3);
    const resumed = JSON.stringify(prompts[2]);
    assert.ok(
        resumed.includes(instructions),
        'Full skill instructions must survive a fresh processor and trimmed history.',
    );
    assert.ok(resumed.includes('already loaded'));
    assert.ok(
        resumed.includes(JSON.stringify(reference).slice(1, -1)),
        'The complete supporting reference must survive trimmed history.',
    );
    assert.equal(
        JSON.stringify(prompts[1]).split('First boundary').length - 1,
        1,
        'The native reference result and snapshot must not duplicate its contents.',
    );
    assert.ok(!resumed.includes('"tool-result"'), 'The original tool result must not be needed for restoration.');
});
