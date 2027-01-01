import { cpSync, createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Connect, type Plugin, defineConfig } from 'vite';
import { MONACO_URL_PREFIX } from './src/shared/constants.ts';

const projectRoot = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** Walks up from a resolved entry file to the directory holding the package's `package.json`. */
function findPackageRoot(entry: string, name: string): string {
    let dir = dirname(entry);

    for (;;) {
        try {
            const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string };

            if (manifest.name === name) {
                return dir;
            }
        } catch {
            // Not a package directory; keep walking.
        }

        const parent = dirname(dir);

        if (parent === dir) {
            throw new Error(`Could not locate the ${name} package root above ${entry}`);
        }

        dir = parent;
    }
}

const monacoVsDir = join(findPackageRoot(require.resolve('monaco-editor'), 'monaco-editor'), 'min', 'vs');

const MIME_TYPES: Record<string, string> = {
    '.css': 'text/css',
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.json': 'application/json',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
};

/**
 * Serves Monaco's prebuilt AMD distribution as-is in dev and copies it into the build output,
 * so the bundler never has to transform it.
 */
function monaco(): Plugin {
    const serve: Connect.NextHandleFunction = (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');

        if (!url.pathname.startsWith(`/${MONACO_URL_PREFIX}/`)) {
            next();

            return;
        }

        const relative = decodeURIComponent(url.pathname.slice(MONACO_URL_PREFIX.length + 2));
        const file = normalize(join(monacoVsDir, relative));

        if (!file.startsWith(monacoVsDir + sep) || !existsSync(file) || !statSync(file).isFile()) {
            res.statusCode = 404;
            res.end();

            return;
        }

        res.setHeader('Content-Type', MIME_TYPES[extname(file)] ?? 'application/octet-stream');
        createReadStream(file).pipe(res);
    };

    return {
        name: 'htp:monaco',
        configureServer(server) {
            server.middlewares.use(serve);
        },
        closeBundle() {
            const target = join(projectRoot, 'ui', MONACO_URL_PREFIX, 'vs');
            mkdirSync(dirname(target), { recursive: true });
            cpSync(monacoVsDir, target, { recursive: true });
        },
    };
}

export default defineConfig({
    root: join(projectRoot, 'src', 'renderer'),
    base: './',
    publicDir: join(projectRoot, 'src', 'renderer', 'public'),
    clearScreen: false,
    build: {
        outDir: join(projectRoot, 'ui'),
        emptyOutDir: true,
        target: 'esnext',
        sourcemap: false,
    },
    server: {
        port: 5173,
        strictPort: true,
    },
    plugins: [monaco()],
});
