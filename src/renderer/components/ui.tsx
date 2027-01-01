import {
    type ReactNode,
    type RefObject,
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';
import { createPortal } from 'react-dom';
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

interface DropdownProps {
    /** Trigger content. */
    readonly label: ReactNode;
    /** Menu content; closing can hand menu focus to a different target if the trigger is about to disappear. */
    readonly children: (close: (focusTarget?: HTMLElement | null) => void) => ReactNode;
    readonly align?: 'start' | 'end';
    /** Opens over the trigger when there is room for it there, which matters for a menu right above an input. */
    readonly up?: boolean;
    readonly className?: string;
    readonly triggerClass?: string;
    readonly triggerTitle?: string;
    readonly disabled?: boolean;
}

/** Space between a trigger and its menu, and between a menu and the edge of the window. */
const MENU_GAP = 4;
const WINDOW_MARGIN = 8;
/** What a menu shows at the very least, when the window is too crowded to give it more room. */
const MIN_MENU_HEIGHT = 96;

type MenuSide = 'below' | 'above';

/**
 * Puts a menu next to its trigger: on the side it prefers, or on the other side when that one has no room for it.
 * A menu that does not fit in the room it has becomes shorter and scrolls. The trigger's rectangle is relative to
 * the window, and so is a menu in the layer of its own that `Dropdown` draws it in.
 */
function placeMenu(
    trigger: DOMRect,
    menu: HTMLElement,
    { cap, prefer, align }: { cap: number; prefer: MenuSide; align: 'start' | 'end' },
): void {
    const windowHeight = window.innerHeight;
    const windowWidth = document.documentElement.clientWidth;
    const room: Record<MenuSide, number> = {
        below: windowHeight - trigger.bottom - MENU_GAP - WINDOW_MARGIN,
        above: trigger.top - MENU_GAP - WINDOW_MARGIN,
    };
    // What the menu wants is the height of its content. The box it is shown in may be shorter and scrolled, and
    // lifting its limit to measure it would scroll it back to the top.
    const frame = getComputedStyle(menu);
    const wanted =
        menu.scrollHeight +
        (Number.parseFloat(frame.borderTopWidth) || 0) +
        (Number.parseFloat(frame.borderBottomWidth) || 0);
    const other: MenuSide = prefer === 'below' ? 'above' : 'below';
    const side = room[prefer] >= wanted || room[prefer] >= room[other] ? prefer : other;
    menu.style.maxHeight = `${Math.max(Math.min(wanted, cap, room[side]), MIN_MENU_HEIGHT)}px`;
    menu.style.top = side === 'below' ? `${trigger.bottom + MENU_GAP}px` : 'auto';
    menu.style.bottom = side === 'above' ? `${windowHeight - trigger.top + MENU_GAP}px` : 'auto';
    const left = align === 'end' ? trigger.right - menu.offsetWidth : trigger.left;
    const furthest = Math.max(windowWidth - menu.offsetWidth - WINDOW_MARGIN, WINDOW_MARGIN);
    menu.style.left = `${Math.min(Math.max(left, WINDOW_MARGIN), furthest)}px`;
}

/** What the keyboard can reach in a menu. */
function menuStops(menu: HTMLElement): HTMLElement[] {
    return [
        ...menu.querySelectorAll<HTMLElement>(
            'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
    ].filter((element) => element.tabIndex >= 0 && !element.closest('[hidden], [inert]'));
}

/**
 * The keyboard stays in an open menu, which is drawn at the end of the page and so is not next to its trigger in
 * the order of the page: the arrow keys move between its stops, and Tab turns around at both ends of the menu.
 */
function onMenuKeyDown(event: React.KeyboardEvent<HTMLUListElement>): void {
    const stops = menuStops(event.currentTarget);
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const atEnd = event.shiftKey ? at === 0 : at === stops.length - 1;
    const turns = at !== -1 && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (event.key === 'Tab' && atEnd));

    if (!turns) {
        return;
    }

    event.preventDefault();
    const step = event.key === 'ArrowUp' || event.shiftKey ? -1 : 1;
    stops[(at + step + stops.length) % stops.length]?.focus();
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
    const [expanded, setExpanded] = useState(false);
    const open = expanded && !disabled;
    const wrapper = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLUListElement>(null);
    const menuId = useId();
    /** Set by the menu's own focus events, so that closing it can give the keyboard back to its trigger. */
    const focusIsInMenu = useRef(false);
    const close = useCallback((focusTarget?: HTMLElement | null): void => {
        if (focusTarget && menu.current?.contains(document.activeElement)) {
            focusTarget.focus();
        }

        setExpanded(false);
    }, []);

    useLayoutEffect(() => {
        if (disabled) {
            close();
        }
    }, [disabled, close]);

    useEffect(() => {
        if (!open) {
            return undefined;
        }

        const onPointerDown = (event: PointerEvent): void => {
            const target = event.target;

            if (!(target instanceof Node) || wrapper.current?.contains(target) || menu.current?.contains(target)) {
                return;
            }

            // Whatever was pressed takes the focus, if it wants it; the trigger must not pull it back.
            focusIsInMenu.current = false;
            close();
        };
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                // The key closed this menu, and nothing else may act on it: not the stop of a running agent, which
                // listens on the whole window.
                event.preventDefault();
                close();
            }
        };

        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);

        return (): void => {
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [open, close]);

    useLayoutEffect(() => {
        const list = menu.current;
        const button = trigger.current;

        if (!open || !list || !button) {
            return undefined;
        }

        const position = {
            cap: Number.parseFloat(getComputedStyle(list).maxHeight) || Number.POSITIVE_INFINITY,
            prefer: up ? ('above' as const) : ('below' as const),
            align,
        };
        const place = (): void => placeMenu(button.getBoundingClientRect(), list, position);
        place();
        // The menu has focus from the start, so that the keyboard reaches it: in its own layer it is not next to
        // its trigger in the order of the page.
        menuStops(list)[0]?.focus();
        // The menu follows its trigger wherever that goes: the window is resized, something scrolls, a panel
        // is dragged, a list above it changes. Setting a style to the value it already has draws nothing.
        let frame = requestAnimationFrame(function follow(): void {
            place();
            frame = requestAnimationFrame(follow);
        });

        return (): void => {
            cancelAnimationFrame(frame);
            // Closing the menu, or choosing from it, hands the keyboard back to the trigger, unless something else
            // has taken the focus. The browser has already dropped the focus with the removed menu by now, which is
            // why the menu's own focus events are tracked.
            const wasInMenu = focusIsInMenu.current;
            focusIsInMenu.current = false;

            if (wasInMenu && document.activeElement === document.body) {
                button.focus();
            }
        };
    }, [open, up, align]);

    return (
        <>
            <div ref={wrapper} className={`cyber-dropdown ${open ? 'cyber-dropdown--open' : ''} ${className ?? ''}`}>
                <button
                    ref={trigger}
                    type="button"
                    className={`cyber-dropdown__trigger ${triggerClass ?? ''}`}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    aria-controls={open ? menuId : undefined}
                    title={triggerTitle}
                    disabled={disabled}
                    onClick={() => setExpanded((current) => !current)}
                >
                    {label}
                </button>
            </div>
            {open &&
                createPortal(
                    // In a layer of its own: a prompt box with a cut corner, a scrolling list or a panel edge must
                    // not cut the menu off. `placeMenu` positions it next to its trigger.
                    <ul
                        ref={menu}
                        id={menuId}
                        className="cyber-dropdown__menu htp-menu htp-menu--floating"
                        role="menu"
                        onKeyDown={onMenuKeyDown}
                        onFocus={() => {
                            focusIsInMenu.current = true;
                        }}
                        onBlur={() => {
                            focusIsInMenu.current = false;
                        }}
                    >
                        {children(close)}
                    </ul>,
                    document.body,
                )}
        </>
    );
}

export interface ContextMenuAnchor {
    x: number;
    y: number;
    target: HTMLElement;
}

/** Pointer- or keyboard-opened menu using the same focus stops and viewport placement as dropdowns. */
export function ContextMenu({
    anchor,
    label,
    onClose,
    children,
}: {
    readonly anchor: ContextMenuAnchor;
    readonly label: string;
    readonly onClose: () => void;
    readonly children: ReactNode;
}): React.ReactNode {
    const menu = useRef<HTMLUListElement>(null);
    useLayoutEffect(() => {
        const list = menu.current;

        if (!list) {
            return undefined;
        }

        const x = Math.max(0, Math.min(anchor.x, document.documentElement.clientWidth));
        const y = Math.max(0, Math.min(anchor.y, window.innerHeight));
        placeMenu(new DOMRect(x, y, 0, 0), list, {
            cap: Number.parseFloat(getComputedStyle(list).maxHeight) || Number.POSITIVE_INFINITY,
            prefer: 'below',
            align: 'start',
        });
        menuStops(list)[0]?.focus();
        let restore = true;
        const pointer = (event: PointerEvent): void => {
            if (event.target instanceof Node && !list.contains(event.target)) {
                restore = false;
                onClose();
            }
        };
        const keyboard = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' || event.key === 'Tab') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };
        const scroll = (event: Event): void => {
            if (!(event.target instanceof Node) || !list.contains(event.target)) {
                onClose();
            }
        };
        const blur = (): void => {
            restore = false;
            onClose();
        };

        document.addEventListener('pointerdown', pointer, true);
        document.addEventListener('keydown', keyboard, true);
        window.addEventListener('resize', onClose);
        window.addEventListener('scroll', scroll, true);
        window.addEventListener('blur', blur);

        return (): void => {
            document.removeEventListener('pointerdown', pointer, true);
            document.removeEventListener('keydown', keyboard, true);
            window.removeEventListener('resize', onClose);
            window.removeEventListener('scroll', scroll, true);
            window.removeEventListener('blur', blur);

            if (
                restore &&
                anchor.target.isConnected &&
                (list.contains(document.activeElement) || document.activeElement === document.body)
            ) {
                anchor.target.focus();
            }
        };
    }, [anchor, onClose]);

    return createPortal(
        <ul
            ref={menu}
            className="cyber-dropdown__menu htp-menu htp-menu--floating"
            role="menu"
            aria-label={label}
            onKeyDown={(event) => {
                if (event.key === 'Home' || event.key === 'End') {
                    event.preventDefault();
                    const stops = menuStops(event.currentTarget);
                    (event.key === 'Home' ? stops[0] : stops.at(-1))?.focus();
                } else {
                    onMenuKeyDown(event);
                }
            }}
        >
            {children}
        </ul>,
        document.body,
    );
}

export function DropdownHeader({
    children,
    className,
}: {
    readonly children: ReactNode;
    readonly className?: string;
}): React.ReactNode {
    return <li className={`cyber-dropdown__header ${className ?? ''}`}>{children}</li>;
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
    const modifier = tone ? `cyber-badge--${tone}` : '';

    return (
        <span className={`cyber-badge cyber-badge--sm ${modifier}`} title={title}>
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
