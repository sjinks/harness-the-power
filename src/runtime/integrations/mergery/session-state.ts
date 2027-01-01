import { EventEmitter } from 'node:events';
import type { BackgroundProcessExit } from '../../channel-session-hooks.js';

export interface BackgroundJobs {
    exits: Map<string, number>;
    events: EventEmitter;
}

/** In-flight Mergery state belongs to one runtime, never to the process. */
export class MergerySessionState {
    readonly #prompts = new Map<string, string>();
    readonly #conversations = new Set<string>();
    readonly #jobs = new Map<string, BackgroundJobs>();

    public reserveConversation(key: string | undefined): boolean {
        if (!key) {
            return true;
        }

        if (this.#conversations.has(key)) {
            return false;
        }

        this.#conversations.add(key);

        return true;
    }

    public releaseConversation(key: string | undefined): void {
        if (key) {
            this.#conversations.delete(key);
        }
    }

    public beginSession(sessionId: string, prompt: string): BackgroundJobs {
        const jobs = { exits: new Map<string, number>(), events: new EventEmitter() };

        this.#prompts.set(sessionId, prompt);
        this.#jobs.set(sessionId, jobs);

        return jobs;
    }

    public finishSession(sessionId: string): void {
        this.#prompts.delete(sessionId);
        this.#jobs.delete(sessionId);
    }

    public promptForSession(sessionId?: string): string | undefined {
        return sessionId ? this.#prompts.get(sessionId) : undefined;
    }

    public backgroundProcessExited({ threadId, pid, exitCode }: BackgroundProcessExit): undefined {
        const jobs = threadId ? this.#jobs.get(threadId) : undefined;

        if (jobs) {
            jobs.exits.set(pid, exitCode);
            jobs.events.emit('exit');
        }
    }
}
