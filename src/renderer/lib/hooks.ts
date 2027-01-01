import { type DependencyList, type EffectCallback, type RefObject, useEffect, useRef } from 'react';

/** The latest value, for callbacks that must not go stale between renders. Read it in handlers and effects only. */
export function useLatest<T>(value: T): RefObject<T> {
    const ref = useRef(value);
    useEffect(() => {
        ref.current = value;
    }, [value]);

    return ref;
}

/** Runs `effect` after `delay` ms of inactivity, e.g. debounced diagnostics for an editor buffer. */
export function useDebouncedEffect(effect: EffectCallback, delay: number, dependencies: DependencyList): void {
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

/** App shortcuts run during capture, before focused controls such as Monaco handle the key. */
export function useShortcut(matches: (event: KeyboardEvent) => boolean, handler: (event: KeyboardEvent) => void): void {
    const handlerRef = useLatest(handler);
    const matchesRef = useLatest(matches);
    useEffect(() => {
        const listener = (event: KeyboardEvent): void => {
            if (matchesRef.current(event)) {
                handlerRef.current(event);
            }
        };

        window.addEventListener('keydown', listener, true);

        return (): void => window.removeEventListener('keydown', listener, true);
        // The two refs are the same objects for the life of the component, so the listener is set up once.
    }, [handlerRef, matchesRef]);
}
