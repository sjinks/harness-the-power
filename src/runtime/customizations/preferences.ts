import type { CustomizationToggle } from '../../shared/protocol.js';

export function customizationToggle(
    disabled: ReadonlySet<string>,
    kind: 'instruction' | 'skill' | 'agent' | 'mcp' | 'lsp' | 'hook',
    file: string,
    entry?: string,
): Required<CustomizationToggle> {
    const toggleId = JSON.stringify([kind, file, entry]);

    return { toggleId, disabledByUser: disabled.has(toggleId) };
}
