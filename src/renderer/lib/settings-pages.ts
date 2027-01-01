import type { ReactNode } from 'react';

/** One explicitly composed renderer page. The host supplies its content; this is not a plugin loader. */
export interface SettingsPageContribution<Id extends string = string> {
    readonly id: Id;
    readonly label: string;
    readonly pluginId?: `${string}.${string}`;
    readonly mount: 'persistent' | 'active-only';
    readonly content: ReactNode;
}

const pageIdPattern = /^[a-z][a-z0-9-]*$/u;
const pluginIdPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;

/** Preserve host-defined order and reject a page that would overwrite another panel or tab. */
export function collectSettingsPages<const Page extends SettingsPageContribution>(
    pages: readonly Page[],
): readonly Page[] {
    const ids = new Set<string>();

    for (const page of pages) {
        if (!pageIdPattern.test(page.id) || !page.label.trim()) {
            throw new Error(`Invalid settings page: ${JSON.stringify(page.id)}`);
        }

        if (page.pluginId !== undefined && !pluginIdPattern.test(page.pluginId)) {
            throw new Error(`Invalid settings page plugin ID: ${JSON.stringify(page.pluginId)}`);
        }

        if (ids.has(page.id)) {
            throw new Error(`Duplicate settings page ID: ${page.id}`);
        }

        ids.add(page.id);
    }

    return [...pages];
}

/** Keep hidden drafts, saves and effects alive unless a page explicitly opts into active-only mounting. */
export function settingsPageContent(page: SettingsPageContribution, active: boolean): ReactNode {
    return active || page.mount === 'persistent' ? page.content : null;
}
