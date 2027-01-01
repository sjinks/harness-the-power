import type { MastraDBMessage } from '@mastra/client-js';
import { marked } from 'marked';
import type { SessionConnection } from '../hooks/useSession';
import type { AppController } from '../state/controller';
import { isUserMessage, userMessageTextParts } from './messages';

export const SESSION_COMMANDS = [
    {
        id: '/context',
        detail: 'Inspect retained context; /context copy or /context save exports JSON',
        icon: 'file',
        progress: 'Reading context…',
    },
    {
        id: '/compact',
        detail: 'Compact the context used for future turns',
        icon: 'zap',
        progress: 'Compacting conversation…',
    },
    { id: '/recap', detail: 'Summarize the conversation so far', icon: 'zap', progress: 'Generating recap…' },
    {
        id: '/copy',
        detail: 'Copy the latest response, a code block, or a quote',
        icon: 'copy',
        progress: 'Preparing response to copy…',
    },
    {
        id: '/export',
        detail: 'Export as Markdown, /export jsonl, or /export debug diagnostics',
        icon: 'file',
        progress: 'Preparing conversation export…',
    },
    { id: '/daybreak', detail: 'Turn Daybreak Blue on or off', icon: 'shield', progress: 'Updating Daybreak Blue…' },
    { id: '/goal', detail: 'Start or manage a persistent objective', icon: 'flag', progress: 'Updating goal…' },
] as const;

export async function runGoalCommand(
    app: AppController,
    session: SessionConnection | undefined,
    args: string,
): Promise<void> {
    const [verb] = args.split(/\s/u, 1);
    const lowerVerb = verb.toLowerCase();
    const action = /^(edit|status|pause|resume|clear)$/u.test(lowerVerb) ? lowerVerb : 'set';
    const value = action === 'set' ? args : args.slice(verb.length).trim();

    if (action !== 'set' && action !== 'edit' && value) {
        app.toast('info', `/goal ${action} takes no arguments.`);

        return;
    }

    if (session && args && action !== 'status' && app.state.sessionActions.has(session.threadId)) {
        return;
    }

    const current = session && (await app.api.goal(session.threadId, session.workspacePath));

    if (action === 'status' || (!args && current)) {
        if (current) {
            await app.confirm({
                title: `Goal ${current.status === 'done' ? 'completed' : current.status}`,
                message: [
                    current.objective,
                    current.maxRuns === 0
                        ? `${current.runsUsed} evaluations (limit disabled)`
                        : `${current.runsUsed} of ${current.maxRuns} evaluations`,
                    current.pausedReason,
                    current.checkpoint?.nextTaskId &&
                        `Next required task: ${current.checkpoint.criteria.find((task) => task.id === current.checkpoint?.nextTaskId)?.content ?? current.checkpoint.nextTaskId}`,
                    ...(current.checkpoint?.criteria
                        .filter((task) => task.status !== 'completed' && task.blocker)
                        .slice(0, 3)
                        .map((task) => `Blocker claim (${task.id}): ${task.blocker}`) ?? []),
                ]
                    .filter(Boolean)
                    .join('\n\n'),
                confirmLabel: 'Close',
            });
        } else {
            app.toast('info', 'This conversation has no goal.');
        }

        return;
    }

    // The initial read can outlive the start of an archive, restore, or delete action.
    if (session && app.state.sessionActions.has(session.threadId)) {
        return;
    }

    if (action !== 'set' && !current) {
        app.toast('info', 'This conversation has no goal.');

        return;
    }

    if (action === 'pause' || action === 'resume' || action === 'clear') {
        if (!session) {
            return;
        }

        const goal = await app.api.goal(session.threadId, session.workspacePath, { action });
        session.view.set({ goal });
        let message = 'Goal cleared';

        if (goal?.status === 'paused') {
            message = 'Goal paused';
        } else if (goal?.status === 'done') {
            message = 'Goal already completed';
        } else if (goal) {
            message = 'Goal resumed';
        }

        app.toast('success', message);

        return;
    }

    const objective =
        value ||
        (await app.askText({
            title: action === 'edit' ? 'Edit goal' : 'Start a goal',
            label: 'Objective',
            multiline: true,
            value: action === 'edit' ? current?.objective : undefined,
            confirmLabel: action === 'edit' ? 'Save' : 'Start',
        }));

    if (!objective) {
        return;
    }

    if (objective.length > 4000) {
        app.toast('info', 'A goal cannot exceed 4000 characters.');

        return;
    }

    const created = session ? undefined : await app.newSession();
    const threadId = session?.threadId ?? created?.id;

    if (threadId && !app.state.sessionActions.has(threadId)) {
        const goal = await app.api.goal(threadId, session?.workspacePath ?? created?.workspacePath, {
            action: action === 'edit' ? 'edit' : 'set',
            objective,
        });

        session?.view.set({ goal });
        app.toast('success', action === 'edit' ? 'Goal updated' : 'Goal started');
    }
}

interface ConversationMessage {
    role: 'user' | 'assistant';
    content: string;
    createdAt: MastraDBMessage['createdAt'];
}

function conversationMessages(messages: MastraDBMessage[]): ConversationMessage[] {
    return messages.flatMap<ConversationMessage>((message) => {
        if (isUserMessage(message)) {
            return [
                { role: 'user', content: userMessageTextParts(message).join('\n\n'), createdAt: message.createdAt },
            ];
        }

        if (message.role === 'assistant') {
            const content = message.content.parts
                .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                .join('\n\n');

            if (content.trim()) {
                return [{ role: 'assistant', content, createdAt: message.createdAt }];
            }
        }

        return [];
    });
}

function markdownTurns(messages: ConversationMessage[]): { role: 'User' | 'Assistant'; text: string }[] {
    const turns: { role: 'User' | 'Assistant'; text: string }[] = [];

    for (const message of messages) {
        const role = message.role === 'user' ? 'User' : 'Assistant';
        const previous = turns.at(-1);

        if (role === 'Assistant' && previous?.role === 'Assistant') {
            previous.text += `\n\n${message.content}`;
        } else {
            turns.push({ role, text: message.content });
        }
    }

    return turns;
}

async function copyText(text: string): Promise<void> {
    await (window.htp ? window.htp.copyText(text) : navigator.clipboard.writeText(text));
}

async function copyResponse(app: AppController, response: string): Promise<void> {
    const parts = [response];
    const choices = [{ value: '0', label: 'Whole response' }];
    void marked.walkTokens(marked.lexer(response), (token) => {
        if (token.type === 'code' || token.type === 'blockquote') {
            const text: unknown = token.text;

            if (typeof text !== 'string') {
                return;
            }

            const value = String(parts.length);
            parts.push(text);
            choices.push({
                value,
                label: `${token.type === 'code' ? 'Code block' : 'Quote'} — ${text.trim().split('\n')[0].slice(0, 80)}`,
            });
        }
    });
    const choice = choices.length === 1 ? '0' : await app.choose({ title: 'Copy response', choices });

    if (choice !== undefined) {
        await copyText(parts[Number(choice)]);
        app.toast('success', 'Copied to clipboard');
    }
}

async function saveTranscript(filename: string, content: string, format: 'md' | 'jsonl' | 'json'): Promise<boolean> {
    if (window.htp) {
        return window.htp.saveTranscript(filename, content);
    }

    let type;

    if (format === 'json') {
        type = 'application/json;charset=utf-8';
    } else if (format === 'jsonl') {
        type = 'application/jsonl;charset=utf-8';
    } else {
        type = 'text/markdown;charset=utf-8';
    }

    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    return true;
}

const pendingCommands = new WeakMap<AppController, Set<string>>();

function clearCommandProgress(app: AppController, threadId: string): void {
    app.set((state) => {
        const commandProgress = new Map(state.commandProgress);
        commandProgress.delete(threadId);

        return { commandProgress };
    });
}

async function executeSessionCommand(
    app: AppController,
    session: SessionConnection,
    name: (typeof SESSION_COMMANDS)[number]['id'],
    args: string,
): Promise<void> {
    const { threadId, workspacePath } = session;

    if (name === '/context') {
        const action = args.toLowerCase();

        if (action && action !== 'copy' && action !== 'save') {
            app.toast('info', 'Use /context, /context copy, or /context save.');

            return;
        }

        const snapshot = await app.api.contextSnapshot(threadId, workspacePath);
        clearCommandProgress(app, threadId);

        if (!app.state.sessionActions.has(threadId)) {
            void session.refreshContextWindow();
        }

        const json = `${JSON.stringify(snapshot, null, 2)}\n`;

        if (action === 'save') {
            if (await saveTranscript(`context-${threadId}.json`, json, 'json')) {
                app.toast('success', 'Context exported');
            }

            return;
        }

        if (
            action === 'copy' ||
            (await app.confirm({
                title: 'Retained context',
                description:
                    'Current stored messages and compaction summaries. Estimates exclude agent instructions, tool definitions and in-flight changes. A last recorded model request is included only when conversation tracing already captured one.',
                message: json,
                monospace: true,
                confirmLabel: 'Copy JSON',
                cancelLabel: 'Close',
            }))
        ) {
            await copyText(json);
            app.toast('success', 'Context copied as JSON');
        }

        return;
    }

    if (name === '/goal') {
        await runGoalCommand(app, session, args);

        return;
    }

    if (name === '/daybreak') {
        const { enabled, modelId } = await app.api.toggleDaybreak(threadId, workspacePath);
        app.set((state) => ({
            sessions: state.sessions.map((summary) =>
                summary.id === threadId ? { ...summary, daybreakModelId: enabled ? modelId : undefined } : summary,
            ),
        }));
        app.toast('success', enabled ? 'Daybreak Blue on' : 'Daybreak Blue off');

        return;
    }

    if (name === '/compact') {
        const { compacted } = await app.api.compactConversation(threadId, workspacePath);

        if (!app.state.sessionActions.has(threadId)) {
            await session.refreshContextWindow();
        }

        app.toast('success', compacted ? 'Conversation compacted' : 'No new context to compact');

        return;
    }

    if (name === '/recap') {
        const { summary } = await app.api.recapConversation(threadId, workspacePath);

        if (!summary.trim()) {
            app.toast('info', 'There is no conversation to summarize');

            return;
        }

        if (
            await app.confirm({
                title: 'Conversation recap',
                message: summary,
                confirmLabel: 'Copy recap',
                cancelLabel: 'Close',
            })
        ) {
            await copyText(summary);
            app.toast('success', 'Recap copied to clipboard');
        }

        return;
    }

    if (name === '/export' && /^debug$/iu.test(args)) {
        const consent = await app.confirm({
            title: 'Export sensitive session diagnostics?',
            message:
                'This portable JSON bundle includes complete persisted messages, tool arguments/results, recorded model inputs and linked subagent data. Conversation content, attachments and tool output may contain credentials or other sensitive information. Application credential/settings stores and unrelated sessions are excluded. Review the bundle before sharing it.',
            confirmLabel: 'Export diagnostics',
            cancelLabel: 'Cancel',
        });

        if (!consent) {
            return;
        }

        const bundle = await app.api.sessionDiagnostics(threadId, workspacePath);
        const content = `${JSON.stringify(bundle, null, 2)}\n`;
        const filename = `session-${threadId.replace(/[^a-zA-Z0-9_-]/gu, (match) => '-'.repeat(match.length)).slice(0, 80)}-debug.json`;

        if (await saveTranscript(filename, content, 'json')) {
            app.toast(
                'success',
                'Session diagnostics exported',
                'The bundle includes a completeness report. Review sensitive content before sharing.',
            );
        }

        return;
    }

    const messages = conversationMessages(await session.history());

    if (name === '/copy') {
        const reply = markdownTurns(messages).findLast((turn) => turn.role === 'Assistant');

        if (!reply) {
            app.toast('info', 'There is no completed response to copy');

            return;
        }

        await copyResponse(app, reply.text);

        return;
    }

    const title =
        app.state.sessions.find(({ id }) => id === threadId)?.title.replace(/[\r\n]+/gu, ' ') ?? 'Conversation';
    const selectJsonl = args.toLowerCase() === 'jsonl';
    const filenameHint = selectJsonl ? '' : args;
    const format = selectJsonl || filenameHint.toLowerCase().endsWith('.jsonl') ? 'jsonl' : 'md';
    const system = format === 'jsonl' ? await app.api.recordedSystemPrompt(threadId, workspacePath) : [];
    let content;

    if (format === 'jsonl') {
        content = [...system, ...messages].map((message) => `${JSON.stringify(message)}\n`).join('');
    } else {
        const heading = `# ${title}`;
        const turns = markdownTurns(messages).map(({ role, text }) => `## ${role}\n\n${text}`);
        content = `${[heading, ...turns].join('\n\n')}\n`;
    }

    const choice = filenameHint
        ? 'save'
        : await app.choose({
              title: format === 'jsonl' ? 'Export conversation as JSON Lines' : 'Export conversation',
              choices: [
                  { value: 'copy', label: 'Copy to clipboard' },
                  { value: 'save', label: 'Save to file' },
              ],
          });
    const detail =
        format === 'jsonl' && !system.length ? 'No system prompt was recorded for this conversation.' : undefined;

    if (choice === 'copy') {
        await copyText(content);
        app.toast('success', 'Conversation copied to clipboard', detail);
    } else if (choice === 'save') {
        const filename = (filenameHint || title).replace(/[<>:"/\\|?*]/gu, '-').slice(0, 120);
        const extension = `.${format}`;
        const suggestedName = filename.toLowerCase().endsWith(extension) ? filename : `${filename}${extension}`;

        if (await saveTranscript(suggestedName, content, format)) {
            app.toast('success', 'Conversation exported', detail);
        }
    }
}

/** Shared by slash commands and direct controls, including duplicate suppression while a result dialog is open. */
export async function runSessionCommand(
    app: AppController,
    session: SessionConnection,
    name: (typeof SESSION_COMMANDS)[number]['id'],
    args: string,
): Promise<void> {
    // Recap also reserves the conversation for model work. Snapshot and export reads do not.
    if (
        app.state.sessionActions.has(session.threadId) &&
        (name === '/compact' || name === '/recap' || name === '/daybreak')
    ) {
        return;
    }

    let pending = pendingCommands.get(app);

    if (!pending) {
        pending = new Set();
        pendingCommands.set(app, pending);
    }

    if (pending.has(session.threadId)) {
        return;
    }

    pending.add(session.threadId);
    const progress = SESSION_COMMANDS.find((command) => command.id === name)!.progress;
    app.set((state) => ({ commandProgress: new Map(state.commandProgress).set(session.threadId, progress) }));

    try {
        await executeSessionCommand(app, session, name, args);
    } finally {
        pending.delete(session.threadId);
        clearCommandProgress(app, session.threadId);
    }
}
