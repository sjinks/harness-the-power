import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const mainUrl = new URL('../dist/runtime/main.js', import.meta.url).href;
const runtimeUrl = new URL('../dist/runtime/runtime.js', import.meta.url).href;

async function runShutdown(trigger, fail, duplicate = false) {
    // Substitute only the runtime dependency: exercise the real entrypoint and real process.exit in a child.
    // A live interval ensures a missing explicit exit cannot pass through natural process termination.
    const script = `
        import { registerHooks } from 'node:module';
        import { EventEmitter } from 'node:events';
        const parent = new EventEmitter();
        parent.postMessage = () => {};
        process.parentPort = parent;
        setInterval(() => {}, 1000);
        registerHooks({
            load(url, context, nextLoad) {
                if (url === ${JSON.stringify(runtimeUrl)}) {
                    return {
                        format: 'module',
                        shortCircuit: true,
                        source: ${JSON.stringify(`
                            export async function startRuntime() {
                                return {
                                    port: 1234,
                                    url: 'http://127.0.0.1:1234',
                                    async shutdown() {
                                        console.log('shutdown-started');
                                        await new Promise((resolve) => setTimeout(resolve, 30));
                                        console.log('shutdown-completed');
                                        ${fail ? "throw new AggregateError([new Error('fixture cleanup failure')], 'fixture shutdown failure');" : ''}
                                    },
                                };
                            }
                        `)},
                    };
                }
                return nextLoad(url, context);
            },
        });
        await import(${JSON.stringify(mainUrl)});
        function trigger() {
            const kind = ${JSON.stringify(trigger)};
            if (kind === 'message') {
                parent.emit('message', { data: { type: 'shutdown' } });
            } else if (kind === 'disconnect') {
                parent.emit('disconnect');
            } else {
                process.emit(kind);
            }
        }
        trigger();
        ${duplicate ? "parent.emit('message', { data: { type: 'shutdown' } }); parent.emit('disconnect'); process.emit('SIGTERM');" : ''}
    `;

    try {
        const result = await execute(process.execPath, ['--input-type=module', '--eval', script], {
            timeout: 10000,
            killSignal: 'SIGKILL',
        });

        return { ...result, code: 0 };
    } catch (error) {
        if (error.killed || typeof error.code !== 'number') {
            throw error;
        }

        return error;
    }
}

for (const trigger of ['message', 'disconnect', 'SIGINT', 'SIGTERM']) {
    for (const fail of [false, true]) {
        // Regression 4960539373: every exit path waits for cleanup and handles rejection explicitly.
        test(`main ${trigger} exits ${fail ? '1 after failed' : '0 after successful'} shutdown`, async () => {
            const result = await runShutdown(trigger, fail);
            assert.equal(result.code, fail ? 1 : 0);
            assert.equal(result.stdout.match(/shutdown-started/gu)?.length, 1);
            assert.match(result.stdout, /shutdown-completed/u);

            if (fail) {
                assert.match(result.stderr, /Runtime shutdown failed/u);
                assert.match(result.stderr, /fixture shutdown failure/u);
                assert.match(result.stderr, /fixture cleanup failure/u);
            } else {
                assert.equal(result.stderr, '');
            }

            assert.doesNotMatch(result.stderr, /Unhandled rejection/u);
        });
    }
}

// Duplicate lifecycle events must share one shutdown attempt and preserve its terminal result.
test('main coalesces shutdown message, disconnect and signal', async () => {
    const result = await runShutdown('message', true, true);
    assert.equal(result.code, 1);
    assert.equal(result.stdout.match(/shutdown-started/gu)?.length, 1);
    assert.equal(result.stderr.match(/Runtime shutdown failed/gu)?.length, 1);
});
