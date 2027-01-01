import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { currentRunStop } from '../dist/shared/run-status.js';
import { observe, startRuntime } from './helpers/runtime.mjs';

test(
    'terminal provider rejection persists across restart without a final model response',
    { timeout: 90000 },
    async (t) => {
        const home = await mkdtemp(join(tmpdir(), 'htp-terminal-provider-'));
        const requests = [];
        // Replace only the provider HTTP boundary; inference and any memory-model requests stay on loopback.
        const provider = createServer((req, res) => {
            requests.push(req.url);
            req.resume();
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
                JSON.stringify({
                    error: {
                        message: 'Fixture provider rejected this request',
                        type: 'invalid_request_error',
                        code: 'fixture_terminal',
                    },
                }),
            );
        });

        await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
        const env = {
            HOME: home,
            COPILOT_HOME: join(home, 'copilot'),
            HTP_APP_ROOT: home,
            HTP_DATA_DIR: join(home, 'data'),
            HTP_MOCK_MODEL: '0',
            OPENAI_API_KEY: 'fixture-not-a-credential',
            OPENAI_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
            OLLAMA_HOST: 'http://127.0.0.1:1',
        };
        let runtime;
        t.after(async () => {
            await runtime?.stop();
            provider.closeAllConnections();
            await new Promise((resolve) => provider.close(resolve));
            await rm(home, { recursive: true, force: true });
        });
        runtime = await startRuntime({ env });
        const { models } = await runtime.call('GET', '/htp/models');
        const model = models.find(
            (entry) =>
                entry.id.startsWith('openai/gpt-') &&
                !entry.id.includes('image') &&
                !entry.id.includes('audio') &&
                entry.hasApiKey,
        );

        assert.ok(model, 'the configured provider must offer a text model');
        const created = await runtime.call('POST', '/htp/sessions', { modelId: model.id });
        const observed = observe(runtime.client, 'quick', created.id);

        try {
            await runtime.call('POST', `/htp/sessions/${created.id}/messages`, {
                content: 'Trigger the provider rejection',
            });
            const ended = await observed.waitFor((event) => event.type === 'agent_end', {
                label: 'terminal provider failure',
            });

            assert.equal(ended.reason, 'error');
        } finally {
            observed.close();
        }

        const path = `/htp/sessions/${created.id}/run-status`;
        const status = await runtime.call('GET', path);
        assert.equal(status.stops.length, 1);
        assert.equal(currentRunStop(status).kind, 'failed');
        assert.equal(currentRunStop(status).recoverable, false);
        assert.match(status.stops[0].reason, /Fixture provider rejected this request/);
        assert.ok(
            requests.some((url) => /responses|completions/.test(url)),
            'failure must come from inference, not model setup',
        );
        await runtime.stop();
        runtime = undefined;
        runtime = await startRuntime({ env });
        assert.deepEqual(
            (await runtime.call('GET', path)).stops,
            status.stops,
            'late teardown errors must not replace the original persisted cause',
        );
    },
);
