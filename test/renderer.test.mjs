// What holds for the sources of the window as a whole, and is cheapest to check by reading them.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const renderer = join(process.cwd(), 'src', 'renderer');

/** Every source file of the window, with its path and text. */
function sources(folder) {
    return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
        const path = join(folder, entry.name);

        if (entry.isDirectory()) {
            return sources(path);
        }

        if (/\.(ts|tsx)$/.test(entry.name)) {
            return [[path, readFileSync(path, 'utf8')]];
        }

        return [];
    });
}

describe('the window', () => {
    it('asks the user in a dialog of its own, never in a dialog of the browser', () => {
        // Electron has no `window.prompt`: it throws, and the code that asked for a name stopped there, with nothing
        // shown. `window.confirm` answers no without asking. Four entries of a menu did nothing at all because of it.
        const offenders = sources(renderer)
            .filter(([, text]) => /\bwindow\s*\.\s*(prompt|confirm|alert)\s*\(/.test(text))
            .map(([path]) => path.slice(renderer.length + 1));

        assert.deepEqual(offenders, [], 'these files call a dialog of the browser');
    });
});
