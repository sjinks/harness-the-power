import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { WebContents } from 'electron';
import type { IPty } from 'node-pty';
import { z } from 'zod';
import type { TerminalEvent, TerminalRequest } from '../shared/bridge.js';
import { terminalShell } from '../shared/terminal-settings.js';

const require = createRequire(import.meta.url);
const id = z.uuid();
const dimension = z.int().positive().max(4096);
const size = { cols: dimension, rows: dimension };
const terminalRequest: z.ZodType<TerminalRequest> = z.discriminatedUnion('type', [
    z.object({
        id,
        type: z.literal('start'),
        cwd: z.string().optional(),
        shell: terminalShell.optional(),
        inheritEnvironment: z.boolean().optional(),
        ...size,
    }),
    z.object({ id, type: z.literal('resize'), ...size }),
    z.object({ id, type: z.literal('input'), data: z.string() }),
    z.object({ id, type: z.literal('close') }),
]);

/** The renderer can use its own shells through this IPC surface. All processes belong to their window. */
export class TerminalSessions {
    readonly #sessions = new Map<string, { owner: number; pty: IPty }>();

    public handle(sender: WebContents, payload: unknown): void {
        const request = terminalRequest.parse(payload);
        const session = this.#sessions.get(request.id);

        if (request.type === 'start') {
            if (session) {
                throw new Error('This terminal is already open.');
            }

            this.#start(sender, request);
        } else if (session?.owner === sender.id) {
            const { pty } = session;

            if (request.type === 'input') {
                pty.write(request.data);
            } else if (request.type === 'resize') {
                pty.resize(request.cols, request.rows);
            } else {
                this.#sessions.delete(request.id);
                pty.kill();
            }
        }
    }

    public closeFor(owner: number): void {
        for (const [id, session] of this.#sessions) {
            if (session.owner === owner) {
                this.#sessions.delete(id);
                session.pty.kill();
            }
        }
    }

    #start(sender: WebContents, request: Extract<TerminalRequest, { type: 'start' }>): void {
        const cwd = request.cwd ?? homedir();

        if (!isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
            throw new Error('The terminal working directory is unavailable.');
        }

        const env: NodeJS.ProcessEnv = request.inheritEnvironment === false ? {} : { ...process.env };

        // Windows requires this OS location even when application environment inheritance is disabled.
        if (process.platform === 'win32' && process.env.SystemRoot) {
            env.SystemRoot = process.env.SystemRoot;
        }

        env.COLORTERM = 'truecolor';
        env.TERM_PROGRAM = 'Harness the Power';
        delete env.ELECTRON_RUN_AS_NODE;
        const platformShell =
            process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : (process.env.SHELL ?? '/bin/sh');
        const shell = request.shell === undefined || request.shell === '' ? platformShell : request.shell;
        // Load the native module only when opening a terminal, so a missing build is reported in its tab.
        const { spawn } = require('node-pty') as typeof import('node-pty');
        const { id, cols, rows } = request;
        const pty = spawn(shell, [], { name: 'xterm-256color', cwd, cols, rows, env });
        this.#sessions.set(id, { owner: sender.id, pty });

        const send = (event: TerminalEvent): void => {
            if (!sender.isDestroyed()) {
                sender.send('htp:terminal-event', event);
            }
        };

        pty.onData((data) => {
            if (this.#sessions.get(id)?.pty === pty) {
                send({ id, type: 'data', data });
            }
        });
        pty.onExit(({ exitCode }) => {
            if (this.#sessions.get(id)?.pty === pty) {
                this.#sessions.delete(id);
                send({ id, type: 'exit', exitCode });
            }
        });
    }
}
