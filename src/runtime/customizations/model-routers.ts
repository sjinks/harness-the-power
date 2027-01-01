import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { load } from 'js-yaml';
import { modelRouterDocumentSchema as schema } from '../../shared/model-router-schema.js';
import type { ModelRouterDefinition, ModelRouterDiagnostic } from '../../shared/model-router.js';
import { displayPath } from './skills.js';

const SUFFIX = '.model-router.yaml';

export interface ModelRouterDiscovery {
    routers: ModelRouterDefinition[];
    diagnostics: ModelRouterDiagnostic[];
    /** Include every discovered file, including invalid and shadowed definitions, in the customization fingerprint. */
    files: string[];
    dirs: string[];
}

/** IDs are filename-derived and never look like a concrete provider/model ID. */
export function modelRouterId(filename: string): string {
    return `router:${filename.slice(0, -SUFFIX.length).toLowerCase()}`;
}

/** Only user-owned locations are consulted; workspace files cannot change a router. */
export function discoverModelRouters({
    home,
    copilotHome,
}: {
    home: string;
    copilotHome: string;
}): ModelRouterDiscovery {
    const dirs = [...new Set([resolve(home, '.agents', 'model-routers'), resolve(copilotHome, 'model-routers')])];
    const result: ModelRouterDiscovery = { routers: [], diagnostics: [], files: [], dirs };
    const seen = new Map<string, string>();

    for (const dir of dirs) {
        let files: string[];

        try {
            files = readdirSync(dir).sort((a, b) => Number(a > b) - Number(a < b));
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                result.diagnostics.push({ path: dir, message: `Cannot list model routers: ${String(error)}` });
            }

            continue;
        }

        for (const filename of files) {
            if (!filename.endsWith(SUFFIX)) {
                continue;
            }

            const path = join(dir, filename);
            const id = modelRouterId(filename);
            result.files.push(path);
            const report = (message: string) => result.diagnostics.push({ path, routerId: id, message });
            const winner = seen.get(id);

            if (winner !== undefined) {
                report(`Shadowed by ${winner}`);
                continue;
            }

            seen.set(id, path);

            try {
                if (!statSync(path).isFile()) {
                    report('Model router must be a file');
                    continue;
                }

                if (filename === SUFFIX) {
                    report('Model router filename must have a nonempty identity');
                    continue;
                }

                const parsed = schema.safeParse(load(readFileSync(path, 'utf8')));

                if (!parsed.success) {
                    for (const issue of parsed.error.issues) {
                        report(`${issue.path.join('.') || 'document'}: ${issue.message}`);
                    }

                    continue;
                }

                const data = parsed.data;
                result.routers.push({
                    id,
                    displayName: data['display-name'],
                    description: data.description,
                    guidance: data.guidance,
                    path,
                    relativePath: displayPath(path, home),
                    switching: data.switching,
                    routes: data.routes.map(({ model, ...properties }) => ({
                        ...properties,
                        models: typeof model === 'string' ? [model] : model,
                    })),
                });
            } catch (error) {
                report(`Cannot read model router: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    return result;
}
