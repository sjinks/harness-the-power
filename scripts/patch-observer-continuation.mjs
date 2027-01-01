// @mastra/memory 1.45.0 clears continuation fields when beforeObservation skips
// the model with an empty message list. Preserve omitted values at the native
// commit, rather than restoring stale metadata after the commit. Remove this
// compatibility patch when the synchronous snapshot-only regression passes upstream.
import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

const packageUrl = new URL('../package.json', import.meta.resolve('@mastra/memory'));
const { version } = JSON.parse(await readFile(packageUrl, 'utf8'));

if (version !== '1.45.0') {
    throw new Error(`Revalidate the Observer continuation compatibility patch for @mastra/memory ${version}.`);
}

const directory = new URL('./dist/', packageUrl);
const fields = [
    ['suggestedResponse', 'suggestedContinuation'],
    ['currentTask', 'currentTask'],
    ['threadTitle', 'threadTitle'],
];
const patches = [];

for (const name of (await readdir(directory)).sort()) {
    if (!/^src-.*\.(?:js|cjs)$/.test(name)) continue;
    const file = new URL(name, directory);
    const source = await readFile(file, 'utf8');
    if (!source.includes('var SyncObservationStrategy = class')) continue;
    let patched = source;

    for (const [field, result] of fields) {
        const original = `${field}: metadataUpdate.${field} ?? processed.${result},`;
        const replacement = `${field}: metadataUpdate.${field} ?? processed.${result} ?? previousOmMetadata?.${field},`;
        const originals = patched.split(original).length - 1;
        const replacements = patched.split(replacement).length - 1;
        if (originals + replacements !== 1) throw new Error(`Unexpected Observer continuation layout in ${name}.`);
        patched = patched.replace(original, replacement);
    }

    patches.push({ file, source, patched });
}

// Validate both shipped formats before writing either. Re-running is a no-op.
if (patches.length !== 2) throw new Error('Expected ESM and CommonJS Observer implementations.');

for (const { file, source, patched } of patches) {
    if (source === patched) continue;
    const temporary = new URL(`.${file.pathname.split('/').at(-1)}.${randomUUID()}.tmp`, directory);

    try {
        await writeFile(temporary, patched, { flag: 'wx' });
        await rename(temporary, file);
    } finally {
        await rm(temporary, { force: true });
    }
}

console.log('Verified @mastra/memory 1.45.0 Observer continuation compatibility patch.');
