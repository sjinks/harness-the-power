// Exercise the native no-replace binding inside Electron, not just the Node test runner.
const assert = require('node:assert/strict');
const console = require('node:console');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app } = require('electron');

const directory = mkdtempSync(join(tmpdir(), 'htp-native-rename-'));
app.setPath('userData', join(directory, 'profile'));

async function run() {
    await app.whenReady();
    const { renameNoReplace } = await import('../dist/runtime/rename-no-replace.js');
    const { renameEntry } = await import('../dist/runtime/files.js');
    const source = join(directory, 'source α.txt');
    const target = join(directory, 'target β.txt');
    writeFileSync(source, 'SOURCE');
    writeFileSync(target, 'DESTINATION');
    assert.throws(() => renameNoReplace(source, target), { status: 409 });
    assert.equal(readFileSync(source, 'utf8'), 'SOURCE');
    assert.equal(readFileSync(target, 'utf8'), 'DESTINATION');
    const moved = join(directory, 'moved γ.txt');
    renameNoReplace(source, moved);
    assert.equal(readFileSync(moved, 'utf8'), 'SOURCE');
    const folder = join(directory, 'source folder');
    const occupied = join(directory, 'occupied folder');
    mkdirSync(folder);
    mkdirSync(occupied);
    writeFileSync(join(folder, 'child.txt'), 'CHILD');
    const inode = statSync(occupied).ino;
    assert.throws(() => renameNoReplace(folder, occupied), { status: 409 });
    assert.equal(statSync(occupied).ino, inode);
    assert.deepEqual(readdirSync(occupied), []);
    const renamed = join(directory, 'renamed folder');
    renameNoReplace(folder, renamed);
    assert.equal(readFileSync(join(renamed, 'child.txt'), 'utf8'), 'CHILD');
    const capitalizedFile = join(directory, 'Moved γ.txt');
    renameEntry(moved, capitalizedFile);
    assert.equal(readFileSync(capitalizedFile, 'utf8'), 'SOURCE');
    assert.equal(readdirSync(directory).includes('Moved γ.txt'), true);
    assert.equal(readdirSync(directory).includes('moved γ.txt'), false);
    const capitalizedFolder = join(directory, 'Renamed Folder');
    renameEntry(renamed, capitalizedFolder);
    assert.equal(readFileSync(join(capitalizedFolder, 'child.txt'), 'utf8'), 'CHILD');
    assert.equal(readdirSync(directory).includes('Renamed Folder'), true);
    assert.equal(readdirSync(directory).includes('renamed folder'), false);
    console.log('Native Electron moves preserve collisions, Unicode contents and case-only file/folder renames');
}

function finish(code) {
    rmSync(directory, { recursive: true, force: true });
    app.exit(code);
}
run().then(
    () => finish(0),
    (error) => {
        console.error(error);
        finish(1);
    },
);
