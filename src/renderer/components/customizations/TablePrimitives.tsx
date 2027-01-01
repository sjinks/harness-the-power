import { type ReactNode, useState } from 'react';
import type { CustomizationToggle, Customizations } from '../../../shared/protocol';
import { homeRelative, truncate } from '../../lib/format';
import type { AppController } from '../../state/controller';
import { Icon } from '../ui';
import type { Scope } from './catalog';

export interface ViewProps {
    readonly app: AppController;
    readonly view: Customizations;
    readonly home: string | undefined;
    readonly open: (path: string) => void;
}

export function Badge({
    tone,
    children,
    title,
}: {
    readonly tone: string;
    readonly children: ReactNode;
    readonly title?: string;
}): React.ReactNode {
    return (
        <span className={`cyber-badge cyber-badge--sm cyber-badge--${tone}`} title={title}>
            {children}
        </span>
    );
}

export function ScopeBadge({ scope }: { readonly scope: Scope }): React.ReactNode {
    return <Badge tone={scope === 'workspace' ? 'cyan' : 'chrome'}>{scope}</Badge>;
}

export function NameCell({ name, detail }: { readonly name: string; readonly detail?: string }): React.ReactNode {
    return (
        <span className="htp-cell">
            <span className="htp-truncate" title={name}>
                {name}
            </span>
            {detail && (
                <span className="htp-text-muted htp-cell__detail" title={detail}>
                    {truncate(detail, 160)}
                </span>
            )}
        </span>
    );
}

export function FileLink({
    path,
    home,
    onOpen,
}: {
    readonly path: string;
    readonly onOpen: (path: string) => void;
    readonly home?: string;
}): React.ReactNode {
    return (
        <button type="button" className="htp-link htp-truncate" title={`Open ${path}`} onClick={() => onOpen(path)}>
            <Icon name="file-code" size={13} />
            {homeRelative(path, home)}
        </button>
    );
}

export function Table({
    head,
    children,
    className,
}: {
    readonly head: string[];
    readonly children: ReactNode;
    /** For a table whose columns are laid out differently from the usual file, scope, status and path. */
    readonly className?: string;
}): React.ReactNode {
    return (
        <table className={`cyber-table cyber-table--compact cyber-table--bordered htp-table ${className ?? ''}`}>
            <thead>
                <tr>
                    {head.map((title) => (
                        <th key={title}>{title}</th>
                    ))}
                </tr>
            </thead>
            <tbody>{children}</tbody>
        </table>
    );
}

export function EnabledCell({
    app,
    workspacePath,
    item,
    name,
    locked = false,
}: {
    readonly app: AppController;
    readonly workspacePath: string;
    readonly item: CustomizationToggle;
    readonly name: string;
    readonly locked?: boolean;
}): React.ReactNode {
    const [pending, setPending] = useState<boolean>();
    const setEnabled = async (enabled: boolean): Promise<void> => {
        if (!item.toggleId) {
            return;
        }

        setPending(enabled);

        try {
            await app.api.setCustomizationEnabled(workspacePath, item.toggleId, enabled);
            await app.loadCustomizations();
        } catch (error) {
            app.fail(error, 'Saving customization');
        } finally {
            setPending(undefined);
        }
    };

    return (
        <td className="htp-customization-enabled">
            <label className="cyber-checkbox">
                <input
                    type="checkbox"
                    aria-label={`Enable ${name}`}
                    checked={pending ?? (!item.disabledByUser && !locked)}
                    disabled={pending !== undefined || locked || !item.toggleId}
                    onChange={(event) => {
                        void setEnabled(event.currentTarget.checked);
                    }}
                />
                <span className="cyber-checkbox__box" aria-hidden="true" />
            </label>
        </td>
    );
}
