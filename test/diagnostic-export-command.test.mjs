import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { runSessionCommand } = await server.ssrLoadModule('/src/renderer/lib/session-commands.ts');
const { AppController } = await server.ssrLoadModule('/src/renderer/state/controller.ts');
const bundle = {
    format: 'htp-session-diagnostics',
    version: 1,
    sessions: [
        {
            messages: [
                {
                    id: 'tool-only',
                    content: {
                        parts: [{ type: 'tool-invocation', args: { path: 'source.ts' }, result: { error: 'Failed' } }],
                    },
                },
            ],
        },
    ],
    completeness: [{ code: 'tracing-disabled' }],
};

function fixture(t) {
    const app = new AppController();
    const response = Promise.withResolvers();
    const requested = Promise.withResolvers();
    const saved = [];
    let requests = 0;
    const api = {
        sessionDiagnostics: () => {
            requests += 1;
            requested.resolve();

            return response.promise;
        },
    };

    Object.defineProperty(app, 'api', { value: api });
    const previous = globalThis.window;
    // Replace only HTTP and the native save-dialog boundary; command guards/store/dialogs run unchanged.
    globalThis.window = {
        htp: {
            saveTranscript: async (filename, content) => {
                saved.push({ filename, content });

                return true;
            },
        },
    };
    t.after(() => {
        if (previous === undefined) {
            delete globalThis.window;
        } else {
            globalThis.window = previous;
        }
    });
    const session = {
        threadId: 'thread',
        workspacePath: '/workspace',
        view: { state: { routing: {} } },
        history: async () => assert.fail('Debug export must not use rendered history'),
    };

    return { app, api, response, requested, session, saved, requests: () => requests };
}

test('diagnostic export immediately reports progress, warns about sensitivity and saves raw portable JSON once', async (t) => {
    const f = fixture(t);
    const command = runSessionCommand(f.app, f.session, '/export', 'debug');
    assert.equal(f.app.state.commandProgress.get('thread'), 'Preparing conversation export…');
    assert.match(f.app.state.dialogs[0].title, /sensitive session diagnostics/);
    assert.match(f.app.state.dialogs[0].message, /credentials or other sensitive information/);
    assert.equal(f.requests(), 0, 'sensitive data must not be fetched before consent');
    f.app.answerDialog(true);
    await f.requested.promise;
    await runSessionCommand(f.app, f.session, '/export', 'debug');
    assert.equal(f.requests(), 1);
    assert.equal(f.saved.length, 0);
    f.response.resolve(bundle);
    await command;
    assert.equal(f.saved[0].filename, 'session-thread-debug.json');
    assert.deepEqual(JSON.parse(f.saved[0].content), bundle);
    assert.equal(f.app.state.commandProgress.size, 0);
});

test('declining diagnostic export does not read history, request diagnostics or save content', async (t) => {
    const f = fixture(t);
    const command = runSessionCommand(f.app, f.session, '/export', 'debug');
    f.app.answerDialog(false);
    await command;
    assert.equal(f.requests(), 0);
    assert.equal(f.saved.length, 0);
    assert.equal(f.app.state.commandProgress.size, 0);
});

test('existing JSONL and Markdown exports keep their text projection and file formats', async (t) => {
    const f = fixture(t);
    const createdAt = '2026-01-01T00:00:00.000Z';
    f.api.recordedSystemPrompt = async () => [{ role: 'system', content: 'Historic system', createdAt }];
    f.session.history = async () => [
        { role: 'user', createdAt, content: { format: 2, parts: [{ type: 'text', text: 'Hello' }] } },
        {
            role: 'assistant',
            createdAt,
            content: { format: 2, parts: [{ type: 'tool-invocation', toolInvocation: { toolCallId: 'call' } }] },
        },
        { role: 'assistant', createdAt, content: { format: 2, parts: [{ type: 'text', text: 'Reply' }] } },
    ];
    await runSessionCommand(f.app, f.session, '/export', 'notes.jsonl');
    assert.equal(f.saved[0].filename, 'notes.jsonl');
    assert.deepEqual(
        f.saved[0].content
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
        [
            { role: 'system', content: 'Historic system', createdAt },
            { role: 'user', content: 'Hello', createdAt },
            { role: 'assistant', content: 'Reply', createdAt },
        ],
    );
    await runSessionCommand(f.app, f.session, '/export', 'notes.md');
    assert.equal(f.saved[1].filename, 'notes.md');
    assert.equal(f.saved[1].content, '# Conversation\n\n## User\n\nHello\n\n## Assistant\n\nReply\n');
    assert.equal(f.requests(), 0);
});

for (const failure of ['network', 'save']) {
    test(`${failure} failure releases diagnostic export progress and permits retry`, async (t) => {
        const f = fixture(t);

        if (failure === 'save') {
            globalThis.window.htp.saveTranscript = async () => {
                throw new Error('Export failed');
            };
        }

        const command = runSessionCommand(f.app, f.session, '/export', 'debug');
        const rejected = assert.rejects(command, /Export failed/);
        f.app.answerDialog(true);
        await f.requested.promise;

        if (failure === 'network') {
            f.response.reject(new Error('Export failed'));
        } else {
            f.response.resolve(bundle);
        }

        await rejected;
        assert.equal(f.saved.length, 0);
        assert.equal(f.app.state.commandProgress.size, 0);
        f.api.sessionDiagnostics = async () => bundle;

        globalThis.window.htp.saveTranscript = async (filename, content) => {
            f.saved.push({ filename, content });

            return true;
        };

        const retried = runSessionCommand(f.app, f.session, '/export', 'debug');
        f.app.answerDialog(true);
        await retried;
        assert.deepEqual(JSON.parse(f.saved[0].content), bundle);
        assert.equal(f.app.state.commandProgress.size, 0);
    });
}
