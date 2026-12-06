import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SpanType } from '@mastra/core/observability';
import { observe, startRuntime } from './helpers/runtime.mjs';

test('diagnostic endpoint exports a real tool conversation with native recorded inputs and enforces workspace ownership', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-diagnostic-api-'));
    let runtime;
    let observed;
    t.after(async () => {
        observed?.close();
        await runtime?.stop();
        await rm(home, { recursive: true, force: true });
    });
    const workspace = join(home, 'workspace');
    await mkdir(join(workspace, 'src/feature'), { recursive: true });
    await writeFile(join(workspace, 'src/feature/feature.ts'), 'export const value = 1;');
    runtime = await startRuntime({ env: { HOME: home, COPILOT_HOME: join(home, '.copilot') } });
    await runtime.call('PUT', '/htp/settings', { conversationTracing: true });
    const info = await runtime.call('POST', '/htp/workspaces/open', { path: workspace });
    const session = await runtime.call('POST', '/htp/sessions', { workspacePath: workspace, modelId: 'mock/scripted' });
    observed = observe(runtime.client, info.controllerId, session.id);
    await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
        workspacePath: workspace,
        content: 'Inspect the source [mock:inspect]',
    });
    await observed.waitFor((event) => event.type === 'agent_end', { label: 'diagnostic fixture completion' });
    const response = await runtime.call(
        'GET',
        `/htp/sessions/${session.id}/diagnostics?workspace=${encodeURIComponent(workspace)}`,
        undefined,
        { raw: true },
    );
    assert.equal(response.status, 200);
    const bundle = response.body;
    assert.equal(bundle.format, 'htp-session-diagnostics');
    assert.equal(bundle.rootThreadId, session.id);
    assert.equal(bundle.workspace.path, workspace);
    assert.equal(bundle.tracingEnabledAtExport, true);
    const history = bundle.sessions.find((saved) => saved.threadId === session.id).messages;
    assert.ok(history.some((message) => message.content.parts.some((part) => part.type === 'tool-invocation')));
    const inferences = bundle.traces
        .flatMap((trace) => trace.spans)
        .filter((span) => span.spanType === SpanType.MODEL_INFERENCE);
    assert.ok(
        inferences.some((span) => Array.isArray(span.input)),
        'actual recorded model inputs must be exported',
    );
    const wrongWorkspace = await runtime.call('GET', `/htp/sessions/${session.id}/diagnostics`, undefined, {
        raw: true,
    });
    assert.equal(wrongWorkspace.status, 404);
    await runtime.call('POST', `/htp/sessions/${session.id}/messages`, {
        workspacePath: workspace,
        content: 'Ask for a choice [mock:ask]',
    });
    await observed.waitFor((event) => event.type === 'tool_suspended', { label: 'incomplete question turn' });
    const partial = await runtime.call(
        'GET',
        `/htp/sessions/${session.id}/diagnostics?workspace=${encodeURIComponent(workspace)}`,
    );
    assert.ok(partial.runningAtStart || partial.runningAtEnd);
    assert.ok(partial.completeness.some((issue) => issue.code === 'running-turn'));
});
