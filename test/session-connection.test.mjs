import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

// Load the renderer through its production TypeScript resolver rather than duplicating its state logic.
const server = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => server.close());
const { SessionConnection } = await server.ssrLoadModule('/src/renderer/hooks/useSession.ts');

test(
    'end-of-turn reload prevents an older context refresh from replacing newer usage',
    { timeout: 10000 },
    async (t) => {
        const staleContext = Promise.withResolvers();
        const reloadContext = Promise.withResolvers();
        const reloadStarted = Promise.withResolvers();
        const reloadApplied = Promise.withResolvers();
        const initial = { estimatedTokens: 100, contextWindowTokens: 32000 };
        const older = { estimatedTokens: 200, contextWindowTokens: 32000 };
        const latest = { estimatedTokens: 300, contextWindowTokens: 32000 };
        let onEvent;
        let contextCalls = 0;
        // Only the API boundary is faked: deferred responses control request ordering without sleeps.
        const session = {
            state: async () => ({}),
            listMessages: async () => ({ messages: [] }),
            getPermissions: async () => ({}),
            subscribe: async (options) => {
                onEvent = options.onEvent;
                return { unsubscribe() {} };
            },
        };
        const api = {
            mastra: { getAgentController: () => ({ session: () => session }) },
            resumeSession: async () => undefined,
            runStatus: async () => ({ version: 1, current: null, stops: [] }),
            goal: async () => null,
            sessionRouting: async () => ({ turns: [] }),
            contextWindow: () => {
                switch (++contextCalls) {
                    case 1:
                    case 2:
                        // Opening reads the initial snapshot and reloads after subscribing.
                        return Promise.resolve(initial);
                    case 3:
                        return staleContext.promise;
                    case 4:
                        reloadStarted.resolve();
                        return reloadContext.promise;
                    default:
                        throw new Error('Unexpected context request');
                }
            },
        };
        const connection = new SessionConnection(api, {
            controllerId: 'controller',
            threadId: 'thread',
            onChanged() {},
            onError(error) {
                assert.fail(error);
            },
        });
        t.after(() => connection.close());
        await connection.open();
        const unsubscribe = connection.view.subscribe(() => {
            if (connection.view.state.contextWindow?.estimatedTokens === 300) {
                reloadApplied.resolve();
            }
        });
        t.after(unsubscribe);
        const refresh = connection.refreshContextWindow();
        onEvent({ type: 'agent_end' });
        await reloadStarted.promise;
        reloadContext.resolve(latest);
        await reloadApplied.promise;
        assert.deepEqual(connection.view.state.contextWindow, latest);
        staleContext.resolve(older);
        await refresh;
        assert.deepEqual(connection.view.state.contextWindow, latest);
    },
);
