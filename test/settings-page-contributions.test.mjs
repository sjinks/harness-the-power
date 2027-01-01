import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
});

after(() => server.close());
const { collectSettingsPages, settingsPageContent } = await server.ssrLoadModule('/src/renderer/lib/settings-pages.ts');
const { createSettingsPages } = await server.ssrLoadModule('/src/renderer/components/settings/settingsPages.tsx');
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');

test('settings contributions retain explicit order and page identity, rejecting conflicts before rendering', () => {
    const first = { id: 'core', label: 'Core', mount: 'persistent', content: 'draft' };
    const plugin = {
        id: 'integration',
        label: 'Integration',
        pluginId: 'htp.fixture',
        mount: 'active-only',
        content: 'page',
    };
    const selected = [first, plugin];
    const pages = collectSettingsPages(selected);

    assert.deepEqual(pages, selected);
    assert.notEqual(pages, selected);
    assert.equal(pages[1], plugin);
    assert.throws(
        () => collectSettingsPages([first, { ...plugin, id: first.id }]),
        /Duplicate settings page ID: core/u,
    );

    for (const id of ['', 'with space', 'bad:id', 'core\n', 'core\u0000']) {
        assert.throws(() => collectSettingsPages([{ ...first, id }]), /Invalid settings page/u);
    }

    assert.throws(
        () => collectSettingsPages([{ ...plugin, pluginId: 'not-namespaced' }]),
        /Invalid settings page plugin ID/u,
    );
    assert.equal(settingsPageContent(first, false), 'draft');
    assert.equal(settingsPageContent(plugin, false), null);
    assert.equal(settingsPageContent(plugin, true), 'page');
});

test('the actual host composition preserves all existing settings IDs, labels and mount policies', () => {
    const app = new AppController();
    const pages = createSettingsPages({
        app,
        state: app.state,
        activeTab: 'agent',
        save: assert.fail,
        updateSettings: assert.fail,
    });

    assert.deepEqual(
        pages.map(({ id, label }) => [id, label]),
        [
            ['agent', 'Agent'],
            ['system-prompt', 'System Prompt'],
            ['compaction', 'Compaction'],
            ['models', 'Models'],
            ['telegram', 'Telegram'],
            ['a2a', 'A2A'],
            ['mergery', 'Mergery'],
            ['workspace', 'Workspace & data'],
            ['sandboxes', 'Sandboxes'],
            ['interface', 'Interface'],
        ],
    );
    assert.deepEqual(
        pages.filter(({ mount }) => mount === 'active-only').map(({ id }) => id),
        ['a2a', 'mergery'],
    );
    assert.deepEqual(
        pages.filter(({ pluginId }) => pluginId).map(({ id, pluginId }) => [id, pluginId]),
        [
            ['telegram', 'htp.telegram'],
            ['a2a', 'htp.a2a'],
            ['mergery', 'htp.mergery'],
        ],
    );
    assert.equal(settingsPageContent(pages[0], false), pages[0].content);
    assert.equal(settingsPageContent(pages[6], false), null);
});
