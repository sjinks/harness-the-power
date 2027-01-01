import assert from 'node:assert/strict';
import test from 'node:test';
import { ScriptedMockGateway } from '../dist/runtime/mock-model.js';

test('mock streaming keeps UTF-16 chunk boundaries when a surrogate pair crosses one', async () => {
    const gateway = new ScriptedMockGateway();
    const model = await gateway.resolveLanguageModel();
    const prompt = [{ role: 'user', content: [{ type: 'text', text: 'xxxxxxxxxxxx😀' }] }];
    const { stream } = await model.doStream({ prompt });
    const deltas = [];

    for await (const part of stream) {
        if (part.type === 'text-delta') {
            deltas.push(part.delta);
        }
    }

    assert.equal(deltas[0], 'You said: *xxxxxxxxxxxx\ud83d');
    assert.equal(deltas[1][0], '\ude00');
    assert.equal(
        deltas.join(''),
        'You said: *xxxxxxxxxxxx😀*\n\nAdd a directive such as `[mock:files]`, `[mock:write]`, `[mock:command]`, `[mock:ask]` or `[mock:plan]` to see the scripted tool flows.',
    );
});
