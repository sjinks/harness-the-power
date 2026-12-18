import type { SessionAction } from '../state/app';

export const sessionActionLabel: Record<SessionAction, string> = {
    archive: 'Marking as done…',
    restore: 'Moving back to chats…',
    delete: 'Deleting…',
};
