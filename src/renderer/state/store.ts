import { useSyncExternalStore } from 'react';

/** Minimal observable store: state is replaced on every update, subscribers are notified synchronously. */
export class Store<T extends object> {
    #state: T;
    readonly #listeners = new Set<() => void>();

    constructor(initial: T) {
        this.#state = initial;
    }

    get state(): T {
        return this.#state;
    }

    set(patch: Partial<T> | ((current: T) => Partial<T>)): void {
        const update = typeof patch === 'function' ? patch(this.#state) : patch;
        this.#state = { ...this.#state, ...update };
        for (const listener of this.#listeners) {
            listener();
        }
    }

    subscribe = (listener: () => void): (() => void) => {
        this.#listeners.add(listener);
        return (): void => {
            this.#listeners.delete(listener);
        };
    };
}

export function useStore<T extends object>(store: Store<T>): T {
    return useSyncExternalStore(
        store.subscribe,
        () => store.state,
        () => store.state,
    );
}
