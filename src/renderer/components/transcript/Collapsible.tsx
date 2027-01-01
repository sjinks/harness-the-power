import { type ReactNode, useState } from 'react';
import { Icon } from '../ui';

export function Collapsible({
    summary,
    children,
    className,
    defaultOpen = false,
}: {
    readonly summary: ReactNode;
    readonly children?: ReactNode;
    readonly className?: string;
    readonly defaultOpen?: boolean;
}): React.ReactNode {
    const [open, setOpen] = useState(defaultOpen);

    return (
        <div className={`htp-collapsible ${open ? 'htp-collapsible--open' : ''} ${className ?? ''}`}>
            <button
                type="button"
                className="htp-collapsible__summary"
                aria-expanded={open}
                onClick={() => setOpen((current) => !current)}
            >
                <Icon name="chevron-right" size={12} className="htp-collapsible__chevron" />
                {summary}
            </button>
            {open && children && <div className="htp-collapsible__content">{children}</div>}
        </div>
    );
}
