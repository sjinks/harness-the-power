import { useEffect, useRef } from 'react';

export function useLatest<T>(value: T): React.RefObject<T> {
    const ref = useRef(value);
    ref.current = value;
    return ref;
}

/** Runs `effect` after `delay` ms of inactivity, e.g. debounced diagnostics for an editor buffer. */
export function useDebouncedEffect(effect: () => void | (() => void), delay: number, dependencies: React.DependencyList): void {
    useEffect(() => {
        const timer = setTimeout(() => {
            const cleanup = effect();
            if (cleanup) {
                return (): void => {
                    clearTimeout(timer);
                    cleanup();
                };
            }
            return undefined;
        }, delay);
        return (): void => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the caller decides what triggers the effect
    }, dependencies);
}

/** `Ctrl`/`Cmd` shortcuts on a window-level listener. */
export function useShortcut(matches: (event: KeyboardEvent) => boolean, handler: (event: KeyboardEvent) => void): void {
    const handlerRef = useLatest(handler);
    const matchesRef = useLatest(matches);
    useEffect(() => {
        const listener = (event: KeyboardEvent): void => {
            if (matchesRef.current(event)) {
                handlerRef.current(event);
            }
        };
        window.addEventListener('keydown', listener);
        return (): void => window.removeEventListener('keydown', listener);
    }, []);
}
