// @mastra/core 1.91.0 uses the host absolute path for both the write receipt and
// LSP. Only the receipt needs the agent-visible Docker path. Preserve the native
// tool's hooks, read tracker, lock, and diagnostics behavior by changing that line.
import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

const packageUrl = new URL('../package.json', import.meta.resolve('@mastra/core'));
const { version } = JSON.parse(await readFile(packageUrl, 'utf8'));

if (version !== '1.91.0') {
    throw new Error(`Revalidate the workspace model path compatibility patch for @mastra/core ${version}.`);
}

const directory = new URL('./dist/', packageUrl);
const formats = [
    {
        extension: 'js',
        pathModule: 'path',
        pathArgument: 'path$1',
        toolDeclaration: 'const writeFileTool = createTool({',
    },
    {
        extension: 'cjs',
        pathModule: 'path.default',
        pathArgument: 'path$5',
        toolDeclaration: 'const writeFileTool = require_tool.createTool({',
    },
];
const files = (await readdir(directory)).sort();
const patches = [];

for (const { extension, pathModule, pathArgument, toolDeclaration } of formats) {
    const candidates = files.filter((name) => name.startsWith('workspace-') && name.endsWith(`.${extension}`));
    const original = `const resolvedPath = ${pathModule}.isAbsolute(${pathArgument}) ? filesystem.resolveAbsolutePath?.(${pathArgument}) : void 0;`;
    const replacement = `const resolvedPath = ${pathModule}.isAbsolute(${pathArgument}) ? (typeof filesystem.resolveModelPath === "function" ? filesystem.resolveModelPath(${pathArgument}) : filesystem.resolveAbsolutePath?.(${pathArgument})) : void 0;`;
    const matching = [];

    for (const name of candidates) {
        const file = new URL(name, directory);
        const source = await readFile(file, 'utf8');
        if (!source.includes(toolDeclaration)) continue;
        const originals = source.split(original).length - 1;
        const replacements = source.split(replacement).length - 1;
        if (originals + replacements !== 1) throw new Error(`Unexpected workspace write receipt layout in ${name}.`);
        matching.push({ file, source, patched: source.replace(original, replacement) });
    }

    if (matching.length !== 1) throw new Error(`Expected one ${extension} workspace write receipt implementation.`);
    patches.push(matching[0]);
}

// Validate both shipped formats before writing either. Re-running is a no-op.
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

console.log('Verified @mastra/core 1.91.0 workspace model path compatibility patch.');
