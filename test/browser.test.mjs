import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserAddress } from '../dist/shared/browser.js';

for (const [input, expected] of [
    ['https://example.com/path?q=1#part', 'https://example.com/path?q=1#part'],
    ['example.com', 'https://example.com/'],
    ['localhost:3000/preview', 'http://localhost:3000/preview'],
    ['localhost:3000?preview=1#part', 'http://localhost:3000/?preview=1#part'],
    ['example.com:8080?preview=1', 'https://example.com:8080/?preview=1'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080/'],
    ['[::1]:9000/test', 'http://[::1]:9000/test'],
    [' http://localhost:4000 ', 'http://localhost:4000/'],
    ['K://example.com', 'https://k//example.com'],
    ['ſ://example.com', 'https://s//example.com'],
    ['localhoſt:3000', 'https://localhost:3000/'],
]) {
    test(`browser address ${input} resolves to an explicit web URL`, () => {
        assert.equal(browserAddress(input), expected);
    });
}

for (const input of [
    '',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'app://harness',
    'data:text/html,test',
    'https://user:password@example.com/',
    'https://',
    'x'.repeat(4097),
]) {
    test(`browser rejects ${input.length > 100 ? 'an oversized address' : JSON.stringify(input)}`, () => {
        assert.throws(() => browserAddress(input));
    });
}
