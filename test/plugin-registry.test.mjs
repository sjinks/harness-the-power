import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectModelGateways } from '../dist/runtime/plugins/registry.js';

function gateway(id) {
    return {
        id,
        name: id,
        fetchProviders: assert.fail,
        getApiKey: assert.fail,
        resolveLanguageModel: assert.fail,
    };
}

test('the built-in plugin registry preserves gateway identity and registration order without discovery', () => {
    const first = gateway('first');
    const second = gateway('second');
    const third = gateway('third');
    const plugins = [
        { id: 'htp.first', modelGateways: [first, second] },
        { id: 'htp.second', modelGateways: [third] },
    ];

    const registered = collectModelGateways(plugins);

    assert.equal(registered.length, 3);
    assert.equal(registered[0], first);
    assert.equal(registered[1], second);
    assert.equal(registered[2], third);
    registered.pop();
    assert.deepEqual(collectModelGateways(plugins), [first, second, third]);
});

test('duplicate plugin IDs are rejected even when the model gateways do not collide', () => {
    assert.throws(
        () =>
            collectModelGateways([
                { id: 'htp.duplicate', modelGateways: [gateway('first')] },
                { id: 'htp.duplicate', modelGateways: [gateway('second')] },
            ]),
        /Duplicate built-in plugin ID: htp\.duplicate/u,
    );
});

test('duplicate SDK gateway IDs cannot silently override model resolution across plugins', () => {
    assert.throws(
        () =>
            collectModelGateways([
                { id: 'htp.first', modelGateways: [gateway('duplicate')] },
                { id: 'htp.second', modelGateways: [gateway('duplicate')] },
            ]),
        /Duplicate model gateway ID "duplicate": htp\.first\/model-gateway\/duplicate and htp\.second\/model-gateway\/duplicate/u,
    );
});

test('the SDK legacy getId hook cannot make distinct declared IDs collide', () => {
    const first = gateway('first');
    const second = { ...gateway('second'), getId: () => 'first' };

    assert.throws(
        () =>
            collectModelGateways([
                { id: 'htp.first', modelGateways: [first] },
                { id: 'htp.second', modelGateways: [second] },
            ]),
        /Conflicting model gateway IDs in plugin htp\.second/u,
    );
});

test('legacy gateway IDs must agree with the declared ID and cannot bypass its validation', (t) => {
    const same = {
        ...gateway('fixture'),
        getId() {
            return this.id;
        },
    };
    const getId = t.mock.method(same, 'getId');
    const absent = { ...gateway('optional'), getId: () => undefined };
    const nullish = { ...gateway('nullish'), getId: () => null };
    const plugin = { id: 'htp.fixture', modelGateways: [same, absent, nullish] };

    assert.deepEqual(collectModelGateways([plugin]), [same, absent, nullish]);
    assert.equal(getId.mock.callCount(), 1);

    for (const effectiveId of ['', 'fixture\n', 'fixture\u0000']) {
        assert.throws(
            () =>
                collectModelGateways([
                    { id: 'htp.fixture', modelGateways: [{ ...gateway('fixture'), getId: () => effectiveId }] },
                ]),
            /Invalid effective model gateway ID in plugin htp\.fixture/u,
        );
    }
});

test('duplicate contributions are also rejected within a plugin', () => {
    assert.throws(
        () => collectModelGateways([{ id: 'htp.first', modelGateways: [gateway('duplicate'), gateway('duplicate')] }]),
        /Duplicate model gateway ID "duplicate"/u,
    );
});

test('only valid namespaced plugin IDs and unambiguous SDK gateway IDs are registered', () => {
    for (const id of [
        '',
        'vireonix',
        'htp..vireonix',
        'htp.vireonix/subplugin',
        'htp.vireonix\n',
        'htp.vireonix\u0000',
        'htp.vireonix\u2028',
    ]) {
        assert.throws(
            () => collectModelGateways([{ id, modelGateways: [gateway('fixture')] }]),
            /Invalid built-in plugin ID/u,
        );
    }

    for (const id of [
        '',
        ' fixture',
        'two words',
        'gateway/model',
        'gateway\n',
        'gateway\u0000',
        'gateway\u007f',
        'gateway\u0085',
        'gateway\u2028',
    ]) {
        assert.throws(
            () => collectModelGateways([{ id: 'htp.fixture', modelGateways: [gateway(id)] }]),
            /Invalid model gateway ID/u,
        );
    }

    assert.deepEqual(collectModelGateways([]), []);
});
