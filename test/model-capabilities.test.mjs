import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startRuntime } from './helpers/runtime.mjs';

const endpoint = '/htp/settings/model-capabilities';
const modelId = 'mock/scripted';

function settings(overrides) {
    return JSON.stringify({ models: { [modelId]: overrides } }, null, 4);
}

test('saved capabilities update an existing session budget and reject unsupported images', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-model-capabilities-home-'));
    const runtime = await startRuntime({ env: { HOME: home, COPILOT_HOME: join(home, '.copilot') } });
    t.after(async () => {
        await runtime.stop();
        await rm(home, { recursive: true, force: true });
    });
    const { call, dataDir } = runtime;
    const { id } = await call('POST', '/htp/sessions', { modelId });
    const session = `/htp/sessions/${id}`;
    const initial = await call('GET', endpoint);
    assert.deepEqual(JSON.parse(initial.text), { models: {} });
    assert.equal((await call('GET', `${session}/context-window`)).limitSource, 'fallback');
    const text = settings({ contextWindowTokens: 32_768, maxOutputTokens: 4_096, inputModalities: ['text'] });
    assert.deepEqual(await call('PUT', endpoint, { text, expectedText: initial.text }), { text });
    assert.equal(await readFile(join(dataDir, 'models.json'), 'utf8'), text);

    const usage = await call('GET', `${session}/context-window`);
    assert.equal(usage.limitSource, 'override');
    assert.equal(usage.contextWindowTokens, 32_768);
    assert.equal(usage.workingContextTokens, 24_371);
    const { models } = await call('GET', '/htp/models');
    assert.deepEqual(models.find((model) => model.id === modelId).inputModalities, ['text']);

    const rejected = await call(
        'POST',
        `${session}/messages`,
        {
            content: 'Attached pixel',
            images: [
                {
                    filename: 'pixel.png',
                    mediaType: 'image/png',
                    data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
                },
            ],
        },
        { raw: true },
    );

    assert.equal(rejected.status, 400);
    assert.match(JSON.stringify(rejected.body), /configured for text input only/u);
    assert.deepEqual((await call('GET', `${session}/context`)).messages, []);

    const external = settings({ contextWindowTokens: 16_384 });
    await writeFile(join(dataDir, 'models.json'), external);
    const stale = await call('PUT', endpoint, { text: initial.text, expectedText: text }, { raw: true });
    assert.equal(stale.status, 409);
    assert.equal((await call('GET', `${session}/context-window`)).contextWindowTokens, 16_384);

    const invalid = settings({ contextWindowTokens: 8_192, maxOutputTokens: 8_192 });
    assert.equal((await call('PUT', endpoint, { text: invalid, expectedText: external }, { raw: true })).status, 400);
    assert.equal(await readFile(join(dataDir, 'models.json'), 'utf8'), external);
    await writeFile(join(dataDir, 'models.json'), 'invalid');
    assert.match((await call('GET', endpoint)).error, /invalid JSON/u);
    assert.equal((await call('GET', `${session}/context-window`)).contextWindowTokens, 16_384);
});

test('DeepSeek router eligibility uses effective reasoning capabilities', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'htp-deepseek-router-'));
    const routers = join(home, '.agents', 'model-routers');
    await mkdir(routers, { recursive: true });
    const deepseek = 'deepseek/deepseek-v4-pro';
    await writeFile(
        join(routers, 'deepseek.model-router.yaml'),
        `version: 1\ndisplay-name: DeepSeek\nroutes:\n  - name: fast\n    model: ${deepseek}\n    effort: disabled\n`,
    );
    const runtime = await startRuntime({
        env: { HOME: home, COPILOT_HOME: join(home, '.copilot'), DEEPSEEK_API_KEY: 'fixture-key' },
    });

    t.after(async () => {
        await runtime.stop();
        await rm(home, { recursive: true, force: true });
    });
    const { call } = runtime;
    const create = () =>
        call('POST', '/htp/sessions', { selection: { kind: 'router', routerId: 'router:deepseek' } }, { raw: true });
    const listedEfforts = async () =>
        (await call('GET', '/htp/models')).models.find(({ id }) => id === deepseek).reasoningEfforts;

    assert.ok((await listedEfforts()).includes('disabled'));
    assert.equal((await create()).status, 200);

    const { text: initial } = await call('GET', endpoint);
    const save = (id, reasoningEfforts, expectedText) =>
        call(
            'PUT',
            endpoint,
            { text: JSON.stringify({ models: { [id]: { reasoningEfforts } } }), expectedText },
            { raw: true },
        );
    const enabled = await save(deepseek, ['enabled'], initial);
    assert.equal(enabled.status, 200);
    assert.deepEqual(await listedEfforts(), ['enabled']);
    assert.equal((await create()).status, 400, 'the explicit override excludes disabled');

    const disabled = await save(deepseek, ['low', 'disabled'], enabled.body.text);
    assert.equal(disabled.status, 200);
    assert.deepEqual(await listedEfforts(), ['low', 'disabled']);
    assert.equal((await create()).status, 200);

    const unsupported = await save('ollama/fixture', ['low'], disabled.body.text);
    assert.equal(unsupported.status, 400);
    assert.match(JSON.stringify(unsupported.body), /reasoningEfforts is unsupported for this provider/u);
    assert.deepEqual(await listedEfforts(), ['low', 'disabled']);
});
