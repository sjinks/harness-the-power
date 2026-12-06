import assert from 'node:assert/strict';
import { test } from 'node:test';

test('intentional CI unit failure propagation probe', () => {
    assert.fail('Intentional CI failure probe; this branch must not be merged.');
});
