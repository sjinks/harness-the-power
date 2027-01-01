import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextMenuItems } from '../dist/electron/context-menu.js';
import { fileLinkHref, parseFileLink, resolveFileLinkPath } from '../dist/shared/file-links.js';

test('Markdown file links resolve paths, line numbers, and columns', () => {
    assert.deepEqual(parseFileLink('readme.txt:35'), { path: 'readme.txt', position: { line: 35, column: undefined } });
    assert.deepEqual(parseFileLink('src/main.ts:35:7'), { path: 'src/main.ts', position: { line: 35, column: 7 } });
    assert.deepEqual(parseFileLink('file:///repo/My%20Notes.md#L4C3-L8'), {
        path: '/repo/My Notes.md',
        position: { line: 4, column: 3 },
    });
    assert.equal(resolveFileLinkPath('./docs/../readme.txt', '/repo'), '/repo/readme.txt');
});

test('web URLs, invalid locations, and relative links escaping the workspace do not resolve as files', () => {
    for (const location of [
        'https://example.com/page#L3',
        '//example.com/README',
        'javascript:123',
        '#heading',
        'file://remote/readme.txt',
        'readme.txt:0',
    ]) {
        assert.equal(parseFileLink(location), undefined, location);
    }

    assert.equal(resolveFileLinkPath('../readme.txt', '/repo'), undefined);
    assert.equal(resolveFileLinkPath('readme.txt'), undefined);
});

test('the link context menu copies a local file target or an external URL verbatim', () => {
    const renderer = 'app://harness';

    for (const [linkURL, expected] of [
        [renderer + '/' + fileLinkHref('readme.txt:35'), 'readme.txt:35'],
        ['https://example.com/' + fileLinkHref('readme.txt:35'), 'https://example.com/#htp-file=readme.txt%3A35'],
    ]) {
        let copied;
        const [action] = contextMenuItems({ linkURL, isEditable: false, editFlags: {} }, renderer, (text) => {
            copied = text;
        });

        assert.equal(action.label, 'Copy Link Location');
        action.click();
        assert.equal(copied, expected);
    }
});

test('the editable context menu offers native clipboard roles using Chromium edit flags', () => {
    const items = contextMenuItems(
        { linkURL: '', isEditable: true, editFlags: { canCut: false, canCopy: false, canPaste: true } },
        'app://harness',
        () => assert.fail('edit commands use native roles'),
    );
    const enabled = (role) => items.find((item) => item.role === role)?.enabled;
    assert.equal(enabled('cut'), false);
    assert.equal(enabled('copy'), false);
    assert.equal(enabled('paste'), true);
});
