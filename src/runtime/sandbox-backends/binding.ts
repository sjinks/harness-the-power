import { callLifecycle } from '@mastra/core/workspace';
import type { SandboxBinding } from './registry.js';

/** The host owns disposal of resolver-created bindings; static SDK workspaces own their providers. */
export function createSandboxBinding(binding: Omit<SandboxBinding, 'dispose'>): SandboxBinding {
    let disposal: Promise<void> | undefined;

    return {
        ...binding,
        dispose: () => {
            binding.revoke();
            disposal ??= (async () => {
                const failures: unknown[] = [];
                await callLifecycle(binding.sandbox, 'destroy').catch((error: unknown) => failures.push(error));
                await callLifecycle(binding.filesystem, 'destroy').catch((error: unknown) => failures.push(error));

                if (failures.length) {
                    throw new AggregateError(failures, `Could not dispose sandbox ${binding.sandbox.id}.`);
                }
            })();

            return disposal;
        },
    };
}
