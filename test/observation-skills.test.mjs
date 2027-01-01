import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { projectObservationSkills as project, observationSkillsProjection } from '../dist/runtime/skills-guidance.js';

const instructions = 'FULL_VERIFIED_SKILL_INSTRUCTIONS';
const reference = 'FULL_VERIFIED_REFERENCE_CONTENT';
const digest = (text) => createHash('sha256').update(text).digest('hex');
const metadata = {
    type: 'state',
    metadata: {
        state: { id: 'htp-skills-guidance', mode: 'snapshot' },
        loadedSkills: {
            entries: [
                { name: '/guide/SKILL.md', aliases: ['guide'], digests: [digest(instructions)] },
                { name: '/guide/SKILL.md', aliases: ['guide'], path: 'reference.md', digests: [digest(reference)] },
            ],
        },
    },
};
const projectObservationSkills = (input, selection = metadata.metadata.loadedSkills) => project(input, selection);

function message(id, role, parts, signal) {
    return {
        id,
        role,
        threadId: 'projection',
        resourceId: 'projection',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        content: { format: 2, parts, ...(signal ? { metadata: { signal } } : {}) },
    };
}

const text = (id, role, value, signal) => message(id, role, [{ type: 'text', text: value }], signal);
const snapshot = () => text('skills', 'signal', `${instructions}\n${reference}`, structuredClone(metadata));

function part(name, args, result) {
    return {
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolCallId: `call-${name}`, toolName: name, args, result },
        providerMetadata: { mastra: { modelOutput: result }, fixture: 'keep metadata' },
    };
}

const main = () => part('skill', { name: 'guide' }, instructions);
const ref = () => part('skill_read', { skillName: 'guide', path: 'reference.md' }, reference);

test('Observer projection omits proof-backed skill bodies but preserves facts, identities and history', () => {
    const input = [
        text('user', 'signal', 'USER_FACT: release requires approval', { type: 'user' }),
        message('loads', 'assistant', [main(), ref()]),
        snapshot(),
        text('browser', 'signal', 'BROWSER_FACT: approval page open', {
            ...metadata,
            metadata: { ...metadata.metadata, state: { id: 'browser', mode: 'snapshot' } },
        }),
        message('check', 'assistant', [part('execute_command', { command: 'test' }, 'CHECK_FAILED: approval missing')]),
    ];
    const original = structuredClone(input);
    const projected = projectObservationSkills({ messages: input }).messages;
    assert.deepEqual(
        projected.map((entry) => entry.id),
        ['user', 'loads', 'browser', 'check'],
    );
    for (const body of [instructions, reference]) assert.equal(JSON.stringify(projected).includes(body), false);
    for (const fact of ['USER_FACT', 'BROWSER_FACT', 'CHECK_FAILED'])
        assert.ok(JSON.stringify(projected).includes(fact));
    assert.deepEqual(
        projected[1].content.parts.map((entry) => ({ ...entry.toolInvocation, result: undefined })),
        input[1].content.parts.map((entry) => ({ ...entry.toolInvocation, result: undefined })),
    );
    assert.deepEqual(input, original, 'stored/worker message objects are not modified');
});

test('Observer projection preserves failures, refusals, searches and unproven reads in mixed messages', () => {
    const preserved = [
        part('skill', { name: 'missing' }, 'Skill "missing" not found.'),
        part('skill_read', { skillName: 'guide', path: 'missing' }, 'File "missing" not found in skill "guide".'),
        part('skill', { name: 'denied' }, 'Denied by user: this skill cannot be loaded.'),
        part('skill_read', { skillName: 'guide', path: 'other' }, 'UNRETAINED_REFERENCE_FACT'),
        part('skill_search', { skillName: 'guide', pattern: 'approval' }, 'SEARCH_FACT: approval is in reference.md'),
        part('execute_command', { command: 'fixture' }, instructions),
    ];
    const input = [snapshot(), message('mixed', 'assistant', [main(), ...preserved])];
    const original = structuredClone(input);
    const result = projectObservationSkills({ messages: input }).messages;
    assert.equal(result.length, 1);
    assert.equal(JSON.stringify(result[0].content.parts[0]).includes(instructions), false);
    assert.deepEqual(result[0].content.parts.slice(1), preserved);
    assert.deepEqual(input, original);
});

test('Observer projection redacts eligible legacy and model-output copies without hiding mixed failures', () => {
    const failed = part('skill', { name: 'missing' }, 'Skill "missing" not found.');
    const providerOnly = main();
    providerOnly.toolInvocation.result = undefined;
    const loaded = message('legacy', 'assistant', [main(), failed, providerOnly]);
    loaded.content.toolInvocations = [main().toolInvocation, failed.toolInvocation];
    const input = [snapshot(), loaded];
    const original = structuredClone(input);
    const result = projectObservationSkills({ messages: input }).messages[0];
    assert.equal(JSON.stringify(result.content.parts[0]).includes(instructions), false);
    assert.equal(JSON.stringify(result.content.toolInvocations[0]).includes(instructions), false);
    assert.equal(JSON.stringify(result.content.parts[2]).includes(instructions), false);
    assert.equal(result.content.toolInvocations[0].toolCallId, 'call-skill');
    assert.deepEqual(result.content.parts[1], failed);
    assert.deepEqual(result.content.toolInvocations[1], failed.toolInvocation);
    assert.deepEqual(input, original);
    const legacyOnly = structuredClone(loaded);
    delete legacyOnly.content.parts;
    const only = projectObservationSkills({ messages: [snapshot(), legacyOnly] }).messages[0];
    assert.equal(JSON.stringify(only).includes(instructions), false);
    assert.deepEqual(only.content.toolInvocations[1], failed.toolInvocation);
    assert.equal(legacyOnly.content.toolInvocations[0].result, instructions);
});

test('Observer projection requires retained digest proofs and never treats user/unknown state as a skill snapshot', () => {
    const input = [
        text('user', 'user', 'USER_FACT', metadata),
        text('signal-user', 'signal', 'USER_SIGNAL_FACT', { ...metadata, type: 'user' }),
        text('patch', 'signal', 'PATCH_FACT', {
            ...metadata,
            metadata: { ...metadata.metadata, state: { id: 'htp-skills-guidance', mode: 'patch' } },
        }),
        text('missing', 'signal', 'UNRECOGNIZED_STATE', { type: 'state', metadata: null }),
        message('unproven', 'assistant', [main(), ref()]),
    ];

    assert.deepEqual(project({ messages: input }).messages, input);
    const noProof = snapshot();
    for (const entry of noProof.content.metadata.signal.metadata.loadedSkills.entries) entry.digests = [];
    assert.deepEqual(
        project({ messages: [noProof, input.at(-1)] }, noProof.content.metadata.signal.metadata.loadedSkills).messages,
        [input.at(-1)],
    );
    const invalid = snapshot();
    invalid.content.metadata.signal.metadata.loadedSkills.entries[0].digests = ['invalid'];
    assert.deepEqual(
        project({ messages: [invalid, input.at(-1)] }, invalid.content.metadata.signal.metadata.loadedSkills).messages,
        [invalid, input.at(-1)],
    );
});

test('Observer projection is idempotent and handles empty and snapshot-only inputs', () => {
    const input = [snapshot(), message('loads', 'assistant', [main(), ref()])];
    const once = projectObservationSkills({ messages: input }).messages;
    assert.deepEqual(projectObservationSkills({ messages: once }).messages, once);
    assert.deepEqual(projectObservationSkills({ messages: [] }).messages, []);
    assert.deepEqual(projectObservationSkills({ messages: [snapshot()] }).messages, []);
});

test('current empty or evicted selections cannot reuse historical digest proofs', () => {
    const removed = snapshot();
    const empty = snapshot();
    empty.id = 'empty';
    empty.content.metadata.signal.metadata.loadedSkills.entries = [];
    const input = [message('loads', 'assistant', [main()]), removed, empty];
    const result = project({ messages: input }, { entries: [] }).messages;
    assert.deepEqual(result, input.slice(0, -1), 'removed instructions and their results remain observable');
    const different = { entries: [{ name: '/other/SKILL.md', digests: [digest('OTHER')] }] };
    assert.deepEqual(project({ messages: input }, different).messages, input.slice(0, -1));

    for (const selection of [undefined, null, { entries: 'invalid' }]) {
        assert.deepEqual(project({ messages: input }, selection).messages, input, 'unknown selection is passthrough');
    }
});

test('every present payload needs proof before a whole part is redacted', () => {
    const cases = [
        [instructions, 'UNRETAINED_PROVIDER_FACT'],
        ['UNRETAINED_RESULT_FACT', instructions],
        [instructions, { type: 'text', value: 'STRUCTURED_PROVIDER_FACT' }],
        [instructions, null],
    ];

    for (const [result, modelOutput] of cases) {
        const divergent = main();
        divergent.toolInvocation.result = result;
        divergent.providerMetadata.mastra.modelOutput = modelOutput;
        const input = message('divergent', 'assistant', [divergent, main()]);
        const output = projectObservationSkills({ messages: [snapshot(), input] }).messages[0];
        assert.deepEqual(output.content.parts[0], divergent);
        assert.equal(JSON.stringify(output.content.parts[1]).includes(instructions), false);
    }
});

test('retaining a main does not retain the historical proof of an evicted reference', () => {
    const loads = message('loads', 'assistant', [main(), ref()]);
    const old = snapshot();
    const selection = { entries: [metadata.metadata.loadedSkills.entries[0]] };
    const result = project({ messages: [old, loads] }, selection).messages;
    assert.deepEqual(result[0], old, 'a mixed historical snapshot still contains unretained instructions');
    assert.equal(result[1].content.parts[0].toolInvocation.result, '[tool result omitted]');
    assert.deepEqual(result[1].content.parts[1], loads.content.parts[1]);
});

test('identical bytes cannot authorize redaction of an evicted skill, reference or range', () => {
    const selected = {
        name: '/guide/SKILL.md',
        aliases: ['guide'],
        path: 'kept.md',
        startLine: 1,
        endLine: 2,
        digests: [digest(reference)],
    };
    const cases = [
        { skillName: 'other', path: 'kept.md', startLine: 1, endLine: 2 },
        { skillName: 'guide', path: 'evicted.md', startLine: 1, endLine: 2 },
        { skillName: 'guide', path: 'kept.md', startLine: 3, endLine: 4 },
        { skillName: 'guide', path: 'kept.md', startLine: 1 },
        { skillName: 'unknown', path: 'kept.md', startLine: 1, endLine: 2 },
    ];
    const retained = part('skill_read', { skillName: 'guide', path: 'kept.md', startLine: 1, endLine: 2 }, reference);

    for (const args of cases) {
        const evicted = part('skill_read', args, reference);
        const input = message('same-bytes', 'assistant', [retained, evicted]);
        input.content.toolInvocations = [retained.toolInvocation, evicted.toolInvocation];
        const output = project({ messages: [input] }, { entries: [selected] }).messages[0];
        assert.equal(output.content.parts[0].toolInvocation.result, '[tool result omitted]');
        assert.deepEqual(output.content.parts[1], evicted);
        assert.deepEqual(output.content.toolInvocations[1], evicted.toolInvocation);
    }
});

test('canonical reads remain provable without aliases and ambiguous aliases remain observable', () => {
    const selected = { name: '/guide/SKILL.md', aliases: ['shared'], digests: [digest(instructions)] };
    const old = snapshot();
    old.content.metadata.signal.metadata.loadedSkills.entries = [{ ...selected, name: '/removed/SKILL.md' }];
    const canonical = part('skill', { name: '/guide/SKILL.md' }, instructions);
    const ambiguous = part('skill', { name: 'shared' }, instructions);
    const unknown = part('skill', { name: 'unknown' }, instructions);
    const input = message('aliases', 'assistant', [canonical, ambiguous, unknown]);
    const result = project({ messages: [old, input] }, { entries: [selected] }).messages;
    assert.equal(result[1].content.parts[0].toolInvocation.result, '[tool result omitted]');
    assert.deepEqual(result[1].content.parts.slice(1), [ambiguous, unknown]);
    const legacy = project(
        { messages: [input] },
        { entries: [{ name: selected.name, digests: selected.digests }] },
    ).messages;

    assert.equal(legacy[0].content.parts[0].toolInvocation.result, '[tool result omitted]');
    assert.deepEqual(legacy[0].content.parts.slice(1), [ambiguous, unknown]);
});

test('alias ambiguity across mains, references and ranges preserves unretained equal-byte reads', () => {
    for (const selectedScope of [{}, { path: 'reference.md', startLine: 1, endLine: 2 }]) {
        const selected = {
            name: '/a/SKILL.md',
            aliases: ['shared', 'only-a'],
            ...selectedScope,
            digests: [digest(reference)],
        };
        const cases = [
            {},
            { path: 'other.md', startLine: 1, endLine: 2 },
            { path: 'reference.md', startLine: 10, endLine: 20 },
        ];

        for (const scope of cases) {
            const old = snapshot();
            old.content.metadata.signal.metadata.loadedSkills.entries = [
                { name: '/b/SKILL.md', aliases: ['shared'], ...scope, digests: [digest(instructions)] },
            ];

            const read = (name) => {
                const loaded = selected.path
                    ? part('skill_read', { skillName: name, ...selectedScope }, reference)
                    : part('skill', { name }, reference);

                loaded.toolInvocation.toolCallId = `load-${name}`;

                return loaded;
            };
            const ambiguous = read('shared');
            const providerOnly = read('shared');
            providerOnly.toolInvocation.toolCallId = 'provider-only';
            delete providerOnly.toolInvocation.result;
            const input = message('cross-scope', 'assistant', [
                ambiguous,
                providerOnly,
                read('/a/SKILL.md'),
                read('only-a'),
            ]);

            input.content.toolInvocations = input.content.parts.map((entry) => entry.toolInvocation);
            const original = structuredClone([old, input]);
            const projected = project({ messages: [old, input] }, { entries: [selected] }).messages;
            const output = projected.find((entry) => entry.id === 'cross-scope');
            assert.deepEqual(output.content.parts.slice(0, 2), [ambiguous, providerOnly]);
            assert.deepEqual(output.content.toolInvocations.slice(0, 2), input.content.toolInvocations.slice(0, 2));

            for (const index of [2, 3]) {
                assert.equal(output.content.parts[index].toolInvocation.result, '[tool result omitted]');
                assert.equal(output.content.toolInvocations[index].result, '[tool result omitted]');
            }

            assert.deepEqual([old, input], original);
        }
    }
});

test('durable selection lookup distinguishes absent tracking from a failed read', async () => {
    const input = {
        messages: [snapshot(), message('loads', 'assistant', [main()])],
        threadId: 'projection',
        resourceId: 'projection',
    };
    const absent = observationSkillsProjection({
        getStore: async () => ({ getThreadById: async () => ({ metadata: {} }) }),
    });

    assert.deepEqual(await absent(input), { messages: input.messages });
    const failed = observationSkillsProjection({
        getStore: async () => {
            throw new Error('storage unavailable');
        },
    });

    await assert.rejects(failed(input), /storage unavailable/);
});

test('a changed durable selection or foreign snapshot cannot authorize redaction', async () => {
    const input = {
        messages: [snapshot(), message('loads', 'assistant', [main()])],
        threadId: 'projection',
        resourceId: 'projection',
    };
    const tracking = (id) => ({
        metadata: {
            mastra: { stateSignals: { 'htp-skills-guidance': { currentMode: 'snapshot', lastSnapshotSignalId: id } } },
        },
    });

    for (const invalid of ['changed', 'missing', 'thread', 'resource']) {
        let reads = 0;
        const current = snapshot();
        if (invalid === 'thread') current.threadId = 'other-thread';
        if (invalid === 'resource') current.resourceId = 'other-resource';
        const hook = observationSkillsProjection({
            getStore: async () => ({
                getThreadById: async () => tracking(++reads > 1 && invalid === 'changed' ? 'new-selection' : 'skills'),
                listMessagesById: async () => ({ messages: invalid === 'missing' ? [] : [current] }),
            }),
        });

        assert.deepEqual(await hook(input), { messages: input.messages }, invalid);
    }
});
