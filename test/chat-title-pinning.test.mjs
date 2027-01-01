import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { delay, observe, startRuntime } from './helpers/runtime.mjs';

test('a manual rename wins while the automatic title is in flight', { timeout: 30000 }, async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-title-pinning-'));
    const signal = (name) => join(home, name);
    const preload = `
        import { existsSync, writeFileSync } from 'node:fs';
        import { setTimeout as delay } from 'node:timers/promises';
        import { Agent } from ${JSON.stringify(import.meta.resolve('@mastra/core/agent'))};
        import { AgentController } from ${JSON.stringify(import.meta.resolve('@mastra/core/agent-controller'))};

        // Delay only the title model result. The real runtime still reads and writes the thread.
        let resultReady = false;
        Agent.prototype.generateTitleFromUserMessage = async function () {
            writeFileSync(${JSON.stringify(signal('generating'))}, '');
            while (!existsSync(${JSON.stringify(signal('release'))})) await delay(10);
            resultReady = true;
            return 'Late automatic title';
        };
        const query = AgentController.prototype.queryThreadById;
        AgentController.prototype.queryThreadById = async function (options) {
            const thread = await query.call(this, options);
            if (resultReady && thread) writeFileSync(${JSON.stringify(signal('read-after-generation'))}, '');
            return thread;
        };
    `;
    let runtime;
    t.after(async () => {
        await writeFile(signal('release'), '');
        await runtime?.stop();
        await rm(home, { recursive: true, force: true });
    });
    runtime = await startRuntime({
        env: { HOME: home, COPILOT_HOME: join(home, 'copilot') },
        nodeArgs: ['--import', `data:text/javascript,${encodeURIComponent(preload)}`],
    });

    const waitForSignal = async (name) => {
        const { existsSync } = await import('node:fs');

        for (let attempt = 0; attempt < 200; attempt++) {
            if (existsSync(signal(name))) return;
            await delay(25);
        }

        assert.fail(`Timed out waiting for ${name}`);
    };
    const { id } = await runtime.call('POST', '/htp/sessions', { modelId: 'mock/scripted' });
    const observed = observe(runtime.client, 'quick', id);

    try {
        await runtime.call('POST', `/htp/sessions/${id}/messages`, { content: 'Suggest a test plan.' });
        await observed.waitFor((event) => event.type === 'agent_end' && event.reason === 'complete');
        await waitForSignal('generating');
        const renamed = await runtime.call(
            'PUT',
            `/htp/sessions/${id}/title`,
            { title: 'My test plan' },
            { raw: true },
        );

        assert.equal(renamed.status, 200);
        await writeFile(signal('release'), '');
        await waitForSignal('read-after-generation');
        // This read shares the per-thread lock with the generated-title commit.
        const queued = await runtime.call('GET', `/htp/sessions/${id}/queued-messages`, undefined, { raw: true });
        assert.equal(queued.status, 200);
        const sessions = await runtime.call('GET', '/htp/sessions');
        assert.equal(sessions.find((session) => session.id === id).title, 'My test plan');
    } finally {
        observed.close();
    }
});
