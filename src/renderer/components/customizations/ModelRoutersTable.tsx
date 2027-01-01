import type { ModelRouterDefinition } from '../../../shared/model-router';
import { Icon } from '../ui';
import { FileLink, NameCell, Table, type ViewProps } from './TablePrimitives';

export function ModelRoutersTable({
    view,
    home,
    open,
    onCreate,
    onEdit,
}: ViewProps & {
    readonly onCreate: () => void;
    readonly onEdit: (router: ModelRouterDefinition) => void;
}): React.ReactNode {
    const routers = view.modelRouters.toSorted((left, right) => left.displayName.localeCompare(right.displayName));

    return (
        <>
            <p className="htp-text-muted">
                Personal fixed-route profiles from <code>~/.agents/model-routers/</code> and the Copilot home's
                <code> model-routers/</code> folder. Editing a file affects new selections, not an existing fixed
                session.
            </p>
            <button type="button" className="cyber-btn cyber-btn--sm" onClick={onCreate}>
                <Icon name="plus" size={14} /> New model router
            </button>
            {routers.length === 0 && <p className="htp-text-muted">No valid model routers discovered.</p>}
            {routers.length > 0 && (
                <Table head={['Router', 'Routes', 'Path']}>
                    {routers.map((router) => (
                        <tr key={router.id}>
                            <td>
                                <button type="button" className="htp-router-link" onClick={() => onEdit(router)}>
                                    <NameCell name={router.displayName} detail={router.description ?? router.id} />
                                </button>
                            </td>
                            <td>{router.routes.length}</td>
                            <td>
                                <FileLink path={router.path} home={home} onOpen={open} />
                            </td>
                        </tr>
                    ))}
                </Table>
            )}
            {view.modelRouterIssues.length > 0 && (
                <>
                    <h3>Model router diagnostics</h3>
                    <Table head={['Path', 'Diagnostic']}>
                        {view.modelRouterIssues.map((issue, index) => (
                            <tr key={`${issue.path}:${index}`}>
                                <td>
                                    <FileLink path={issue.path} home={home} onOpen={open} />
                                </td>
                                <td className="cyber-text-yellow">
                                    {[issue.routeName, issue.modelId, issue.message].filter(Boolean).join(' · ')}
                                </td>
                            </tr>
                        ))}
                    </Table>
                </>
            )}
        </>
    );
}
