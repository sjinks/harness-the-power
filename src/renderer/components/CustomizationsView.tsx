import { useId, useState } from 'react';
import type { Customizations } from '../../shared/protocol';
import type { ModelRouterDefinition } from '../../shared/model-router';
import { workspaceName } from '../state/app';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { ModelRouterEditor } from './ModelRouterEditor';
import { Dropdown, DropdownItem, Icon, IconButton } from './ui';
import { SECTIONS, type Section } from './customizations/catalog';
import { type CreationScope, TEMPLATES, createFromTemplate } from './customizations/templates';
import type { ViewProps } from './customizations/TablePrimitives';
import { CustomizationTabs } from './customizations/CustomizationTabs';
import { AgentsTable, InstructionsTable, PersonalitiesTable, SkillsTable } from './customizations/FileTables';
import { HooksTable } from './customizations/HooksTable';
import { ModelRoutersTable } from './customizations/ModelRoutersTable';
import { LspTable, McpTable } from './customizations/ServerTables';
import { ToolsTable } from './customizations/ToolsTable';

interface RouterEditorSession {
    router: ModelRouterDefinition | null;
    key: number;
}

function emptyView(): Customizations {
    return {
        workspacePath: '',
        instructions: [],
        skills: [],
        agents: [],
        personalities: [],
        modelRouters: [],
        modelRouterIssues: [],
        mcpServers: [],
        lspServers: [],
        hooks: [],
        hookIssues: [],
        toolListing: { ok: false, reason: 'failed', detail: 'Loading…' },
    };
}

/** Everything the harness picked up for a workspace, and where it came from, one click away from editing. */
export function CustomizationsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [section, setSection] = useState<Section>('instructions');
    const tabsId = useId();
    const [preferredScope, setPreferredScope] = useState<CreationScope>('workspace');
    const [routerEditor, setRouterEditor] = useState<RouterEditorSession>();
    const view = state.customizations;
    const workspacePath = state.customizationsWorkspacePath;
    const home = state.runtime?.homeDir;
    const scope = workspacePath ? preferredScope : 'global';
    const creationRoot = scope === 'workspace' ? workspacePath : state.runtime?.dataDir;
    const open = (path: string): void => {
        void app.revealFile(path, 1);
    };
    const reload = (): void => {
        void app
            .refreshWorkspaceCustomizations(workspacePath)
            .then(() => app.toast('success', 'Customizations reloaded'))
            .catch((error: unknown) => app.fail(error, 'Reloading customizations'));
    };
    const props: ViewProps = { app, view: view ?? emptyView(), home, open };

    function editRouter(router: ModelRouterDefinition | null): void {
        setRouterEditor((current) => ({ router, key: (current?.key ?? 0) + 1 }));
    }

    function createRouter(): void {
        setSection('routers');
        editRouter(null);
    }

    function routerSaved(path: string): void {
        setRouterEditor((current) => (current === routerEditor ? undefined : current));
        app.filesChanged();
        app.toast('success', 'Model router saved', path);
        void app
            .refreshWorkspaceCustomizations(workspacePath, { force: false })
            .catch((error: unknown) => app.fail(error, 'Router saved; refreshing customizations'));
    }

    function renderRouters(): React.ReactNode {
        if (routerEditor !== undefined) {
            return (
                <ModelRouterEditor
                    key={routerEditor.key}
                    app={app}
                    router={routerEditor.router}
                    onSaved={routerSaved}
                    onCancel={() => setRouterEditor(undefined)}
                />
            );
        }

        return (
            <ModelRoutersTable
                {...props}
                view={{ ...props.view, modelRouterIssues: state.modelRouterIssues ?? props.view.modelRouterIssues }}
                onCreate={createRouter}
                onEdit={editRouter}
            />
        );
    }

    function renderSection(): React.ReactNode {
        if (!view) {
            return <p className="htp-text-muted">Loading…</p>;
        }

        switch (section) {
            case 'instructions':
                return <InstructionsTable {...props} />;
            case 'skills':
                return <SkillsTable {...props} />;
            case 'agents':
                return <AgentsTable {...props} />;
            case 'personalities':
                return <PersonalitiesTable {...props} />;
            case 'routers':
                return null;
            case 'mcp':
                return <McpTable {...props} />;
            case 'hooks':
                return <HooksTable {...props} />;
            case 'tools':
                return <ToolsTable view={view} />;
            default:
                return <LspTable {...props} />;
        }
    }

    return (
        <div className="htp-view">
            <header className="htp-view__header">
                <h2 className="htp-view__title">Customizations</h2>
                <span className="htp-text-muted">
                    {workspacePath ? workspaceName(workspacePath) : 'Quick chats use personal customizations only'}
                </span>
                <span className="htp-grow" />
                <IconButton icon="refresh" label="Rescan customizations" onClick={reload} />
                <select
                    aria-label="New customization scope"
                    className="cyber-select cyber-select--sm"
                    value={scope}
                    onChange={(event) => setPreferredScope(event.target.value === 'global' ? 'global' : 'workspace')}
                >
                    {workspacePath && <option value="workspace">Workspace</option>}
                    <option value="global">Global</option>
                </select>
                <Dropdown
                    align="end"
                    triggerClass="cyber-btn cyber-btn--sm"
                    label={
                        <>
                            <Icon name="plus" size={14} /> New
                        </>
                    }
                >
                    {(close) => (
                        <>
                            <DropdownItem
                                icon="git-branch"
                                onSelect={() => {
                                    close();
                                    createRouter();
                                }}
                            >
                                Model router (personal)
                            </DropdownItem>
                            {creationRoot &&
                                TEMPLATES.map((template) => (
                                    <DropdownItem
                                        key={template.title}
                                        icon={template.icon}
                                        onSelect={() => {
                                            close();
                                            void createFromTemplate(app, template, {
                                                root: creationRoot,
                                                scope,
                                                workspacePath,
                                            });
                                        }}
                                    >
                                        {template.title}
                                    </DropdownItem>
                                ))}
                        </>
                    )}
                </Dropdown>
            </header>
            <p className="htp-view__intro">Changes apply on the agent’s next turn.</p>
            <CustomizationTabs section={section} setSection={setSection} tabsId={tabsId} view={view} />
            {SECTIONS.map(({ id }) => (
                <div
                    key={id}
                    id={`${tabsId}-${id}-panel`}
                    className="htp-view__body"
                    role="tabpanel"
                    aria-labelledby={`${tabsId}-${id}-tab`}
                    hidden={section !== id}
                    tabIndex={0}
                >
                    {/* Keep the router editor mounted so switching sections never discards its draft. */}
                    {id === 'routers' && view ? <div>{renderRouters()}</div> : section === id && renderSection()}
                </div>
            ))}
        </div>
    );
}
