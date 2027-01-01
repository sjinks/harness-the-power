// @mastra/core 1.91.0's native inspect and automatic edit diagnostics fall
// back to host paths when a filesystem has no mapping. Let Harness supply
// a request-aware mapping, without changing ordinary SDK workspaces.
import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

const packageUrl = new URL('../package.json', import.meta.resolve('@mastra/core'));
const { version } = JSON.parse(await readFile(packageUrl, 'utf8'));

if (version !== '1.91.0') {
    throw new Error('Revalidate the workspace host LSP compatibility patch for @mastra/core ' + version + '.');
}

const directory = new URL('./dist/', packageUrl);
const formats = [
    { extension: 'js', pathModule: 'path', writePath: 'path$1' },
    { extension: 'cjs', pathModule: 'path.default', writePath: 'path$5' },
];
const files = (await readdir(directory)).sort();
const patches = [];

for (const { extension, pathModule, writePath } of formats) {
    const candidates = files.filter((name) => name.startsWith('workspace-') && name.endsWith('.' + extension));
    const matching = [];
    const editPath =
        'workspace.filesystem?.resolveAbsolutePath?.(filePath) ?? (isWindowsRoot ? ' +
        pathModule +
        '.win32.resolve(lspManager.root, filePath.replace(/^\\/+/, "")) : ' +
        pathModule +
        '.posix.resolve(lspManager.root, filePath.replace(/^\\/+/, "")))';
    const inspectPath =
        'getAbsolutePath(filePath, lspManager.root, workspace.filesystem?.resolveAbsolutePath?.bind(workspace.filesystem))';
    const replacements = [
        [
            'async function getEditDiagnosticsText(workspace, filePath, content) {',
            'async function getEditDiagnosticsText(workspace, filePath, content, requestContext) {',
        ],
        [
            'const absolutePath = ' + editPath + ';',
            'const absolutePath = typeof workspace.resolveHostLspPath === "function" ? await workspace.resolveHostLspPath(filePath, requestContext) : (' +
                editPath +
                ');\n\t\tif (!absolutePath) return "";',
        ],
        ...['path, modifiedContent', 'path, result.content', writePath + ', content'].map((args) => [
            'output += await getEditDiagnosticsText(workspace, ' + args + ');',
            'output += await getEditDiagnosticsText(workspace, ' + args + ', context?.requestContext);',
        ]),
        [
            'const absolutePath = ' + inspectPath + ';',
            [
                'let absolutePath;',
                'if (typeof workspace.resolveHostLspPath === "function") {',
                '\ttry {',
                '\t\tabsolutePath = await workspace.resolveHostLspPath(filePath, context?.requestContext);',
                '\t\tif (!absolutePath) throw new Error("No mapped host path for language servers");',
                '\t} catch (err) {',
                '\t\tspan.end({ success: false });',
                '\t\treturn { error: "Could not read file: " + filePath + " (" + (err instanceof Error ? err.message : String(err)) + ")" };',
                '\t}',
                '} else absolutePath = ' + inspectPath + ';',
            ].join('\n\t\t'),
        ],
    ];

    for (const name of candidates) {
        const file = new URL(name, directory);
        const source = await readFile(file, 'utf8');

        if (!source.includes('async function getEditDiagnosticsText(')) {
            continue;
        }

        let patched = source;

        for (const [original, replacement] of replacements) {
            const originals = source.split(original).length - 1;
            const existing = source.split(replacement).length - 1;

            if (originals + existing !== 1) {
                throw new Error('Unexpected workspace host LSP layout in ' + name + '.');
            }

            patched = patched.replace(original, replacement);
        }

        matching.push({ file, source, patched });
    }

    if (matching.length !== 1) {
        throw new Error('Expected one ' + extension + ' workspace host LSP implementation.');
    }

    patches.push(matching[0]);
}

// Validate both shipped formats before writing either. Re-running is a no-op.
for (const { file, source, patched } of patches) {
    if (source === patched) {
        continue;
    }

    const temporary = new URL('.' + file.pathname.split('/').at(-1) + '.' + randomUUID() + '.tmp', directory);

    try {
        await writeFile(temporary, patched, { flag: 'wx' });
        await rename(temporary, file);
    } finally {
        await rm(temporary, { force: true });
    }
}

console.log('Verified @mastra/core 1.91.0 workspace host LSP compatibility patch.');
