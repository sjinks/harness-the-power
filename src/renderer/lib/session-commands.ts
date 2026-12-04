import type { MastraDBMessage } from '@mastra/client-js';
import { marked } from 'marked';
import type { SessionConnection } from '../hooks/useSession';
import type { AppController } from '../state/controller';
import { isUserMessage, userMessageTextParts } from './messages';

export const SESSION_COMMANDS = [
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
        detail: 'Export the conversation as Markdown',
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
    const [verb] = args.split(/\s/, 1);
    const action = /^(edit|status|pause|resume|clear)$/i.test(verb) ? verb.toLowerCase() : 'set';
    const value = action === 'set' ? args : args.slice(verb.length).trim();
    if (action !== 'set' && action !== 'edit' && value) {
        app.toast('info', `/goal ${action} takes no arguments.`);
        return;
    }
    const current = session && (await app.api.goal(session.threadId, session.workspacePath));
    if (action === 'status' || (!args && current)) {
        if (current) {
            await app.confirm({
                title: `Goal ${current.status === 'done' ? 'completed' : current.status}`,
                message: [
                    current.objective,
                    `${current.runsUsed} of ${current.maxRuns} evaluations`,
                    current.pausedReason,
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
        app.toast(
            'success',
            goal
                ? goal.status === 'paused'
                    ? 'Goal paused'
                    : goal.status === 'done'
                      ? 'Goal already completed'
                      : 'Goal resumed'
                : 'Goal cleared',
        );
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
    if (threadId) {
        const goal = await app.api.goal(threadId, session?.workspacePath ?? created?.workspacePath, {
            action: action === 'edit' ? 'edit' : 'set',
            objective,
        });
        session?.view.set({ goal });
        app.toast('success', action === 'edit' ? 'Goal updated' : 'Goal started');
    }
}

function markdownTurns(messages: MastraDBMessage[]): { role: 'User' | 'Assistant'; text: string }[] {
    const turns: { role: 'User' | 'Assistant'; text: string }[] = [];
    for (const message of messages) {
        if (isUserMessage(message)) {
            turns.push({ role: 'User', text: userMessageTextParts(message).join('\n\n') });
        } else if (message.role === 'assistant') {
            const text = message.content.parts
                .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                .join('\n\n');
            if (text.trim()) {
                const previous = turns.at(-1);
                if (previous?.role === 'Assistant') {
                    previous.text += `\n\n${text}`;
                } else {
                    turns.push({ role: 'Assistant', text });
                }
            }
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

async function saveMarkdown(filename: string, markdown: string): Promise<boolean> {
    if (window.htp) {
        return window.htp.saveTranscript(filename, markdown);
    }
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
}

export async function runSessionCommand(
    app: AppController,
    session: SessionConnection,
    name: (typeof SESSION_COMMANDS)[number]['id'],
    filenameHint: string,
): Promise<void> {
    const { threadId, workspacePath } = session;
    if (name === '/goal') {
        await runGoalCommand(app, session, filenameHint);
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
    const turns = markdownTurns(await session.history());
    if (name === '/copy') {
        const reply = turns.findLast((turn) => turn.role === 'Assistant');
        if (!reply) {
            app.toast('info', 'There is no completed response to copy');
            return;
        }
        await copyResponse(app, reply.text);
        return;
    }
    const title =
        app.state.sessions.find(({ id }) => id === threadId)?.title.replace(/[\r\n]+/g, ' ') ?? 'Conversation';
    const markdown = `${[`# ${title}`, ...turns.map(({ role, text }) => `## ${role}\n\n${text}`)].join('\n\n')}\n`;
    const choice = filenameHint
        ? 'save'
        : await app.choose({
              title: 'Export conversation',
              choices: [
                  { value: 'copy', label: 'Copy to clipboard' },
                  { value: 'save', label: 'Save to file' },
              ],
          });
    if (choice === 'copy') {
        await copyText(markdown);
        app.toast('success', 'Conversation copied to clipboard');
    } else if (choice === 'save') {
        const filename = (filenameHint || title).replace(/[<>:"/\\|?*]/g, '-').slice(0, 120);
        if (await saveMarkdown(/\.md$/i.test(filename) ? filename : `${filename}.md`, markdown)) {
            app.toast('success', 'Conversation exported');
        }
    }
}
