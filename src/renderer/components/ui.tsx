import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { renderIcon } from 'cybercore-css/icons';

/** Cybercore ships its icons as SVG strings; they come from the stylesheet package, never from user content. */
export function Icon({ name, size = 16, label, className }: { name: string; size?: number; label?: string; className?: string }): React.ReactNode {
    const html = renderIcon(name, { size: size as 16 | 20 | 24, 'aria-label': label, 'aria-hidden': label === undefined });
    return <span className={`htp-icon ${className ?? ''}`} style={{ fontSize: size }} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function Spinner({ size = 14, className }: { size?: number; className?: string }): React.ReactNode {
    return <span className={`cyber-spinner cyber-spinner--xs htp-spinner ${className ?? ''}`} style={{ width: size, height: size }} aria-label="Working" />;
}

interface IconButtonProps {
    icon: string;
    label: string;
    onClick: (event: React.MouseEvent) => void;
    disabled?: boolean;
    active?: boolean;
    className?: string;
    size?: number;
    // eslint-disable-next-line react-hooks/refs -- the sidebar rows scroll themselves into view
    buttonRef?: RefObject<HTMLButtonElement | null>;
}

/** Borderless square button with a hover tooltip, used throughout the dense panels. */
export function IconButton({ icon, label, onClick, disabled, active, className, size, buttonRef }: IconButtonProps): React.ReactNode {
    return (
        <button
            ref={buttonRef}
            type="button"
            className={`htp-icon-button ${active ? 'htp-icon-button--active' : ''} ${className ?? ''}`}
            aria-label={label}
            data-tooltip={label}
            disabled={disabled}
            onClick={onClick}
        >
            <Icon name={icon} size={size} />
        </button>
    );
}

function useOutsideClose(ref: RefObject<HTMLElement | null>, open: boolean, onClose: () => void): void {
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const onPointerDown = (event: PointerEvent): void => {
            if (ref.current && event.target instanceof Node && !ref.current.contains(event.target)) {
                onClose();
            }
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                onClose();
            }
        };
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return (): void => {
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [ref, open, onClose]);
}

interface DropdownProps {
    /** Trigger content. */
    label: ReactNode;
    /** Menu content; receives a function that closes the menu. */
    children: (close: () => void) => ReactNode;
    align?: 'start' | 'end';
    up?: boolean;
    className?: string;
    triggerClass?: string;
    triggerTitle?: string;
    disabled?: boolean;
}

/** Cybercore dropdown in its scripted form: the page toggles `cyber-dropdown--open` and closes on outside click or Escape. */
export function Dropdown({ label, children, align = 'start', up, className, triggerClass, triggerTitle, disabled }: DropdownProps): React.ReactNode {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    const close = (): void => setOpen(false);
    useOutsideClose(ref, open, close);
    return (
        <div
            ref={ref}
            className={`cyber-dropdown ${open ? 'cyber-dropdown--open' : ''} ${align === 'end' ? 'cyber-dropdown--end' : ''} ${up ? 'cyber-dropdown--up' : ''} ${className ?? ''}`}
        >
            <button
                type="button"
                className={`cyber-dropdown__trigger ${triggerClass ?? ''}`}
                aria-haspopup="menu"
                aria-expanded={open}
                title={triggerTitle}
                disabled={disabled}
                onClick={() => setOpen((current) => !current)}
            >
                {label}
            </button>
            {open && (
                <ul className="cyber-dropdown__menu htp-menu" role="menu">
                    {children(close)}
                </ul>
            )}
        </div>
    );
}

export function DropdownHeader({ children }: { children: ReactNode }): React.ReactNode {
    return <li className="cyber-dropdown__header">{children}</li>;
}

export function DropdownDivider(): React.ReactNode {
    return <li className="cyber-dropdown__divider" role="separator" />;
}

interface DropdownItemProps {
    children: ReactNode;
    onSelect: () => void;
    icon?: string;
    active?: boolean;
    danger?: boolean;
    disabled?: boolean;
    detail?: ReactNode;
    shortcut?: string;
}

export function DropdownItem({ children, onSelect, icon, active, danger, disabled, detail, shortcut }: DropdownItemProps): React.ReactNode {
    return (
        <li>
            <button
                type="button"
                role="menuitem"
                aria-checked={active}
                className={`cyber-dropdown__item htp-menu__item ${active ? 'cyber-dropdown__item--active' : ''} ${danger ? 'cyber-dropdown__item--danger' : ''}`}
                disabled={disabled}
                onClick={onSelect}
            >
                {icon && <Icon name={icon} size={15} />}
                <span className="htp-menu__label">
                    <span className="htp-truncate">{children}</span>
                    {detail && <span className="htp-menu__detail">{detail}</span>}
                </span>
                {shortcut && <span className="htp-menu__shortcut">{shortcut}</span>}
            </button>
        </li>
    );
}

export function Badge({ children, tone, title }: { children: ReactNode; tone?: 'green' | 'yellow' | 'magenta' | 'chrome'; title?: string }): React.ReactNode {
    return (
        <span className={`cyber-badge cyber-badge--sm ${tone ? `cyber-badge--${tone}` : ''}`} title={title}>
            {children}
        </span>
    );
}

/** Inline alert that can be dismissed; used for errors and configuration hints. */
export function Alert({ tone = 'info', title, children, onClose }: { tone?: 'info' | 'success' | 'warning' | 'error'; title?: ReactNode; children?: ReactNode; onClose?: () => void }): React.ReactNode {
    return (
        <div className={`cyber-alert cyber-alert--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
            <div className="cyber-alert__body">
                {title && <div className="cyber-alert__title">{title}</div>}
                {children}
            </div>
            {onClose && (
                <div className="cyber-alert__actions">
                    <button type="button" className="cyber-btn cyber-btn--ghost cyber-btn--sm" onClick={onClose}>
                        Dismiss
                    </button>
                </div>
            )}
        </div>
    );
}

/** Spinner inside the trigger of a long-running action, so the click visibly did something. */
export function useBusy(): [boolean, <T>(action: () => Promise<T>) => Promise<T | undefined>] {
    const [busy, setBusy] = useState(false);
    const run = async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
        if (busy) {
            return undefined;
        }
        setBusy(true);
        try {
            return await action();
        } finally {
            setBusy(false);
        }
    };
    return [busy, run];
}
