import { z } from 'zod';

/** A shell executable, not a command line. Empty selects the platform default. */
export const terminalShell = z
    .string()
    .trim()
    .max(4096)
    .refine((value) => !value.includes('\0'));

export const terminalSettingsSchema = z.object({
    terminalIgnoreBracketedPasteMode: z.boolean(),
    terminalDefaultShell: terminalShell,
    terminalInheritEnvironment: z.boolean(),
    terminalCopyOnSelection: z.boolean(),
});

export type TerminalSettings = z.infer<typeof terminalSettingsSchema>;

export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
    terminalIgnoreBracketedPasteMode: false,
    terminalDefaultShell: '',
    terminalInheritEnvironment: true,
    terminalCopyOnSelection: false,
};
