export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage';

export interface ChatGptAccountView {
    id: string;
    label: string;
    signedIn: boolean;
    planEnabled: boolean;
}

export interface ChatGptStatus {
    accounts: ChatGptAccountView[];
    activeId?: string;
    signingIn: boolean;
    notice?: 'plan-enabled' | 'revocation-unconfirmed' | 'reauthorize';
}

export type ChatGptAction = 'status' | 'sign-in' | 'select' | 'sign-out' | 'cancel';

/** Access tokens travel only between the main and runtime processes. */
export interface ChatGptAccess {
    accountId: string;
    accessToken: string;
}
