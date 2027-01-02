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
const { connectorSettingsHosts } = await server.ssrLoadModule(
    '/src/renderer/components/settings/connectorSettingsHosts.ts',
);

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

test('integration pages receive only their stable connector host, never the app controller or full API', () => {
    const app = new AppController();
    const other = new AppController();
    const composition = {
        app,
        state: { ...app.state, runtime: {} },
        activeTab: 'agent',
        save: assert.fail,
        updateSettings: assert.fail,
    };
    const first = createSettingsPages(composition);
    const second = createSettingsPages({ ...composition, activeTab: 'a2a' });
    const separate = createSettingsPages({ ...composition, app: other });

    for (const id of ['a2a', 'telegram']) {
        const props = first.find((page) => page.id === id).content.props;
        const again = second.find((page) => page.id === id).content.props;
        const separateProps = separate.find((page) => page.id === id).content.props;

        assert.deepEqual(Object.keys(props).sort(), ['host', 'workspaces']);
        assert.equal(props.host, again.host);
        assert.notEqual(props.host, separateProps.host);
        assert.ok(Object.isFrozen(props.host));
        assert.equal(props.host.app, undefined);
        assert.equal(props.host.api, undefined);
        assert.equal(props.host.store, undefined);
    }

    assert.deepEqual(Object.keys(connectorSettingsHosts(app).telegram).sort(), [
        'copyReply',
        'listModes',
        'listScratchModes',
        'loadSettings',
        'reportError',
        'saveSettings',
    ]);
    assert.deepEqual(Object.keys(connectorSettingsHosts(app).a2a).sort(), [
        'issueCaller',
        'listAgents',
        'loadSettings',
        'publishAgent',
        'reportError',
        'resetStorage',
        'revokeCaller',
        'saveSettings',
        'unpublishAgent',
    ]);
});

test('connector settings hosts bind the current API lazily and return only the requested catalog data', async () => {
    const calls = [];
    const modeList = [{ id: 'ask', name: 'Ask', unrelated: 'not returned' }];
    const agentList = [
        { id: 'agent:review', name: 'Review', path: '/private/path' },
        { id: 'agent:disabled', name: 'Disabled', disabledByUser: true },
        { id: 'agent:broken', name: 'Broken', error: 'Invalid' },
    ];
    let apiReads = 0;
    let api = {
        async models(path) {
            calls.push(['models', path]);

            return { modes: modeList, unrelated: 'not returned' };
        },
        async customizations(path) {
            calls.push(['customizations', path]);

            return { agents: agentList, unrelated: 'not returned' };
        },
        async telegramScratchModes() {
            calls.push(['scratch']);

            return modeList;
        },
    };
    const app = {
        get api() {
            apiReads++;

            return api;
        },
        fail: assert.fail,
    };
    const host = connectorSettingsHosts(app);
    assert.equal(apiReads, 0, 'composition must not connect or access an API while runtime is absent');
    assert.deepEqual(await host.telegram.listModes('/workspace'), [{ id: 'ask', name: 'Ask' }]);
    assert.deepEqual(await host.telegram.listScratchModes(), [{ id: 'ask', name: 'Ask' }]);
    assert.deepEqual(await host.a2a.listAgents('/workspace'), [{ id: 'agent:review', name: 'Review' }]);
    assert.deepEqual(calls, [['models', '/workspace'], ['scratch'], ['customizations', '/workspace']]);

    api = {
        async a2aSettings() {
            return { status: 'ready' };
        },
        async telegramSettings() {
            return { status: 'polling' };
        },
    };
    assert.deepEqual(await host.a2a.loadSettings(), { status: 'ready' });
    assert.deepEqual(await host.telegram.loadSettings(), { status: 'polling' });
    assert.equal(connectorSettingsHosts(app), host);
});
