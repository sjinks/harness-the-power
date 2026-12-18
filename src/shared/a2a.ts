export interface A2aPublication {
    id: string;
    workspacePath: string;
    /** Omitted to use the workspace default agent. */
    internalAgentId?: string;
    name: string;
    active: boolean;
    available: boolean;
}

export interface A2aCaller {
    id: string;
    name: string;
    agentIds: string[];
    createdAt: string;
    revoked: boolean;
}

export interface A2aStatus {
    enabled: boolean;
    requireAuthentication: boolean;
    status: 'closed' | 'error' | 'ready' | 'off';
    loopbackOnly: true;
    anonymousIdentity: { id: string; shared: true; description: string } | null;
    publications: A2aPublication[];
    callers: A2aCaller[];
    limits: Record<string, number>;
}

export interface A2aSettingsView extends A2aStatus {
    url: string | null;
    /** Storage could not initialize; local deletion is blocked until recovery. */
    storageUnavailable?: boolean;
}

export interface A2aConfiguration {
    enabled: boolean;
    requireAuthentication: boolean;
}

export interface A2aPublicationInput {
    id: string;
    workspacePath: string;
    /** Omitted to use the workspace default agent. */
    internalAgentId?: string;
    name: string;
}

export interface A2aCallerInput {
    name: string;
    agentIds: string[];
}

export interface A2aIssuedCaller {
    id: string;
    token: string;
}
