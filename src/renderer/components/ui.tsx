import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { renderIcon } from 'cybercore-css/icons';

/** Cybercore ships its icons as SVG strings; they come from the stylesheet package, never from user content. */
export function Icon({
    name,
    size = 16,
    label,
    className,
}: {
    readonly name: string;
    readonly size?: number;
    readonly label?: string;
    readonly className?: string;
}): React.ReactNode {
    const html = renderIcon(name, {
        size: size as 16 | 20 | 24,
        'aria-label': label,
        'aria-hidden': label === undefined,
    });
    return (
        <span
            className={`htp-icon ${className ?? ''}`}
            style={{ fontSize: size }}
            dangerouslySetInnerHTML={{ __html: html }}
        />
    );
}

export function Spinner({
    size = 14,
    className,
}: {
    readonly size?: number;
    readonly className?: string;
}): React.ReactNode {
    return (
        <span
            className={`cyber-spinner cyber-spinner--xs htp-spinner ${className ?? ''}`}
            style={{ width: size, height: size }}
            aria-label="Working"
        />
    );
}

interface IconButtonProps {
    readonly icon: string;
    readonly label: string;
    readonly onClick: (event: React.MouseEvent) => void;
    readonly disabled?: boolean;
    readonly active?: boolean;
    readonly className?: string;
    readonly size?: number;

    readonly buttonRef?: RefObject<HTMLButtonElement | null>;
}

/** Borderless square button with a hover tooltip, used throughout the dense panels. */
export function IconButton({
    icon,
    label,
    onClick,
    disabled,
    active,
    className,
    size,
    buttonRef,
}: IconButtonProps): React.ReactNode {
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
    readonly label: ReactNode;
    /** Menu content; receives a function that closes the menu. */
    readonly children: (close: () => void) => ReactNode;
    readonly align?: 'start' | 'end';
    readonly up?: boolean;
    readonly className?: string;
    readonly triggerClass?: string;
    readonly triggerTitle?: string;
    readonly disabled?: boolean;
}

/** Cybercore dropdown in its scripted form: the page toggles `cyber-dropdown--open` and closes on outside click or Escape. */
export function Dropdown({
    label,
    children,
    align = 'start',
    up,
    className,
    triggerClass,
    triggerTitle,
    disabled,
}: DropdownProps): React.ReactNode {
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

export function DropdownHeader({ children }: { readonly children: ReactNode }): React.ReactNode {
    return <li className="cyber-dropdown__header">{children}</li>;
}

export function DropdownDivider(): React.ReactNode {
    return <li className="cyber-dropdown__divider" role="separator" />;
}

interface DropdownItemProps {
    readonly children: ReactNode;
    readonly onSelect: () => void;
    readonly icon?: string;
    readonly active?: boolean;
    readonly danger?: boolean;
    readonly disabled?: boolean;
    readonly detail?: ReactNode;
    readonly shortcut?: string;
}

export function DropdownItem({
    children,
    onSelect,
    icon,
    active,
    danger,
    disabled,
    detail,
    shortcut,
}: DropdownItemProps): React.ReactNode {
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

export function Badge({
    children,
    tone,
    title,
}: {
    readonly children: ReactNode;
    readonly tone?: 'green' | 'yellow' | 'magenta' | 'chrome';
    readonly title?: string;
}): React.ReactNode {
    return (
        <span className={`cyber-badge cyber-badge--sm ${tone ? `cyber-badge--${tone}` : ''}`} title={title}>
            {children}
        </span>
    );
}

/** Inline alert that can be dismissed; used for errors and configuration hints. */
export function Alert({
    tone = 'info',
    title,
    children,
    onClose,
}: {
    readonly tone?: 'info' | 'success' | 'warning' | 'error';
    readonly title?: ReactNode;
    readonly children?: ReactNode;
    readonly onClose?: () => void;
}): React.ReactNode {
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
