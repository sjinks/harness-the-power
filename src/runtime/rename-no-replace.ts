import { createRequire } from 'node:module';
import { toNamespacedPath } from 'node:path';
import { getSystemErrorMessage } from 'node:util';
import type { KoffiFunc } from 'koffi';
import { RouteError } from './util.js';

const require = createRequire(import.meta.url);
type Move = (from: string, to: string) => void;
let move: Move | undefined;

function collision(): RouteError {
    return new RouteError('An entry already exists at this path. Choose another name.', 409);
}

function nativeMove(): Move {
    // Node's rename API always permits replacement. Load the native binding only
    // when needed, so unavailable native support does not prevent app startup.
    const koffi = require('koffi') as typeof import('koffi');
    if (process.platform === 'win32') {
        const library = koffi.load('kernel32.dll');
        const rename = library.func('int __stdcall MoveFileExW(str16 from, str16 to, uint32 flags)') as KoffiFunc<
            (from: string, to: string, flags: number) => number
        >;
        const lastError = library.func('uint32 __stdcall GetLastError()') as KoffiFunc<() => number>;
        return (from, to) => {
            // Omitting MOVEFILE_REPLACE_EXISTING makes collisions fail atomically.
            if (rename(toNamespacedPath(from), toNamespacedPath(to), 0)) {
                return;
            }
            const code = lastError();
            if (code === 80 || code === 183) {
                throw collision();
            }
            throw new Error(`Could not rename entry (Windows error ${code}).`);
        };
    }
    const library = koffi.load(null);
    let rename: (from: string, to: string) => number;
    if (process.platform === 'linux') {
        const renameat2 = library.func(
            'int renameat2(int fromDir, str from, int toDir, str to, uint flags)',
        ) as KoffiFunc<(fromDir: number, from: string, toDir: number, to: string, flags: number) => number>;
        // AT_FDCWD = -100, RENAME_NOREPLACE = 1.
        rename = (from, to) => renameat2(-100, from, -100, to, 1);
    } else if (process.platform === 'darwin') {
        const renamex = library.func('int renamex_np(str from, str to, uint flags)') as KoffiFunc<
            (from: string, to: string, flags: number) => number
        >;
        // RENAME_EXCL = 4.
        rename = (from, to) => renamex(from, to, 4);
    } else {
        throw new Error('Unsupported no-replace rename platform');
    }
    return (from, to) => {
        if (rename(from, to) === 0) {
            return;
        }
        const code = koffi.errno();
        if (code === koffi.os.errno.EEXIST || code === koffi.os.errno.ENOTEMPTY) {
            throw collision();
        }
        throw new Error(`Could not rename entry: ${getSystemErrorMessage(-code)}`);
    };
}

/** A single OS no-replace move for files, symlinks and directories; never copy or fall back to rename(). */
export function renameNoReplace(from: string, to: string): void {
    if (from.includes('\0') || to.includes('\0')) {
        throw new RouteError('File paths cannot contain null bytes.', 400);
    }
    if (!move) {
        try {
            move = nativeMove();
        } catch {
            throw new RouteError('Atomic no-replace renaming is unavailable on this platform.', 501);
        }
    }
    move(from, to);
}
