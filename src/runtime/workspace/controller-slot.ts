import type { BuiltController } from '../controller.js';
import type { HookRuntime } from '../hook-events.js';
import { RouteError } from '../util.js';

interface ControllerResources {
    built: BuiltController;
    hooks: HookRuntime;
}

type ControllerState =
    { kind: 'opening' | 'rebuilding' | 'failed' | 'closing' } | { kind: 'ready'; resources: ControllerResources };

/** A controller and its hooks are published and retired as one unit. Construction owns partial resources. */
export class ControllerSlot {
    #state: ControllerState = { kind: 'opening' };

    public get current(): ControllerResources | undefined {
        return this.#state.kind === 'ready' ? this.#state.resources : undefined;
    }

    public require(): ControllerResources {
        const current = this.current;

        if (!current) {
            throw new RouteError('The workspace controller is not ready. Refresh the workspace and try again.', 409);
        }

        return current;
    }

    public publish(resources: ControllerResources): void {
        this.#state = { kind: 'ready', resources };
    }

    public detach(kind: 'rebuilding' | 'failed' | 'closing'): ControllerResources | undefined {
        const current = this.current;
        this.#state = { kind };

        return current;
    }
}
