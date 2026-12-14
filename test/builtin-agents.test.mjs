import assert from 'node:assert/strict';
import test from 'node:test';
import { BUILTIN_AGENTS } from '../dist/runtime/prompts/builtin-agents.js';
import { PLANNING_TOOLS, READ_ONLY_TOOLS, TOOL } from '../dist/runtime/tools.js';

test('bundled built-in agent files retain mode and subagent instructions', () => {
    assert.equal(BUILTIN_AGENTS.agent.name, 'Agent');
    assert.match(BUILTIN_AGENTS.ask.instructions, /cannot create, modify or delete files/);
    assert.match(BUILTIN_AGENTS.plan.instructions, /submit_plan/);
    assert.match(BUILTIN_AGENTS.explorer.instructions, /Do not edit files or run commands/);
    assert.match(BUILTIN_AGENTS.generic.instructions, /Preserve concurrent edits/);
    assert.equal(BUILTIN_AGENTS.generic.tools, undefined);
});

test('built-in agent files retain their tool restrictions', () => {
    const sorted = (items) => [...new Set(items)].sort();
    assert.deepEqual(sorted(BUILTIN_AGENTS.ask.tools), sorted([...READ_ONLY_TOOLS, TOOL.readExternalFile]));
    assert.deepEqual(sorted(BUILTIN_AGENTS.plan.tools), sorted([...PLANNING_TOOLS, TOOL.readExternalFile]));
    assert.deepEqual(
        sorted(BUILTIN_AGENTS.explorer.tools),
        sorted([TOOL.view, TOOL.findFiles, TOOL.searchContent, TOOL.fileInfo, TOOL.lspInspect]),
    );
});
