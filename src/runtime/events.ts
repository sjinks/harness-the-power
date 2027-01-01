import type { RuntimeEvent } from '../shared/protocol.js';

type Listener = (event: RuntimeEvent) => void;

/** Process-wide bus that fans runtime events out to the renderer's SSE stream and to in-process listeners. */
class RuntimeEvents {
    readonly #listeners = new Set<Listener>();
    readonly #history: RuntimeEvent[] = [];

    public on(listener: Listener): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    public emit(event: RuntimeEvent): void {
        if (event.type === 'log') {
            this.#history.push(event);

            if (this.#history.length > 500) {
                this.#history.shift();
            }
        }

        for (const listener of this.#listeners) {
            try {
                listener(event);
            } catch {
                // A failing subscriber must not stop the others.
            }
        }
    }

    public recentLog(): RuntimeEvent[] {
        return this.#history;
    }
}

export const runtimeEvents = new RuntimeEvents();
