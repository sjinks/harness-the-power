import { createHash, randomBytes } from 'node:crypto';
import { type ServerResponse, createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';

const ISSUER = 'https://auth.openai.com';
const ACCOUNTS = `${ISSUER}/api/accounts`;
const RESOURCE = 'https://api.openai.com/v1';
const REGISTRATION_CLIENT = 'dynamic_agent_client';
const CALLBACK = '/auth/callback';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', PLAN_SCOPE];
const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`));

export const chatGptTokens = z.object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1).optional(),
    idToken: z.string().min(1),
    expiresAt: z.number(),
    scopes: z.array(z.string()),
});
type Tokens = z.infer<typeof chatGptTokens>;

export const chatGptRegistration = z.object({
    clientId: z.string().min(1),
    subject: z.string().min(1),
    email: z.string().optional(),
    tokens: chatGptTokens.optional(),
});
export type ChatGptRegistration = z.infer<typeof chatGptRegistration>;

const tokenResponse = z.object({
    token_type: z.string().regex(/^bearer$/iu),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    id_token: z.string().min(1).optional(),
    expires_in: z.number().positive(),
    scope: z.string().optional(),
});

export class ChatGptReauthorizationRequired extends Error {}

async function exchange(params: Record<string, string>, signal?: AbortSignal): Promise<z.infer<typeof tokenResponse>> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(`${ACCOUNTS}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...params, resource: RESOURCE }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const body: unknown = await response.json().catch(() => undefined);

    if (!response.ok) {
        const error = z.object({ error: z.string() }).safeParse(body);

        if (
            params.grant_type === 'refresh_token' &&
            error.success &&
            ['invalid_grant', 'invalid_client'].includes(error.data.error)
        ) {
            throw new ChatGptReauthorizationRequired('Sign in to ChatGPT again to renew access.');
        }

        throw new Error(`ChatGPT token exchange failed (HTTP ${response.status}).`);
    }

    const parsed = tokenResponse.safeParse(body);

    if (!parsed.success) {
        throw new Error('ChatGPT returned an invalid token response.');
    }

    return parsed.data;
}

function tokensFrom(response: z.infer<typeof tokenResponse>, idToken: string, previous?: Tokens): Tokens {
    return {
        accessToken: response.access_token,
        refreshToken: response.refresh_token ?? previous?.refreshToken,
        idToken,
        expiresAt: Date.now() + response.expires_in * 1_000,
        scopes: response.scope === undefined ? (previous?.scopes ?? []) : response.scope.split(/\s+/u),
    };
}

export function hasChatGptPlan(registration: ChatGptRegistration | undefined): boolean {
    return registration?.tokens?.scopes.includes(PLAN_SCOPE) ?? false;
}

function respond(response: ServerResponse, status: number, text: string): void {
    response.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
    });
    response.end(text);
}

export async function authorizeChatGpt(options: {
    hostId: string;
    registration?: ChatGptRegistration;
    openBrowser: (url: string) => Promise<void>;
    save: (registration: ChatGptRegistration) => Promise<void>;
    signal: AbortSignal;
}): Promise<void> {
    const { registration, openBrowser, save } = options;
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(5 * 60_000)]);
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    type Callback = { code: string; clientId: string; response: ServerResponse } | undefined;
    let complete!: (result: Callback) => void;
    const callback = new Promise<Callback>((resolve) => {
        complete = resolve;
    });
    let accepted = false;
    const server = createServer((request, response) => {
        const url = URL.parse(request.url ?? '/', 'http://127.0.0.1');

        if (request.method !== 'GET' || url?.pathname !== CALLBACK) {
            respond(response, 404, 'Not found.');

            return;
        }

        if (accepted || signal.aborted || url.searchParams.get('state') !== state) {
            respond(response, 400, 'This ChatGPT sign-in request is invalid or has expired.');

            return;
        }

        if (url.searchParams.has('error')) {
            accepted = true;
            respond(response, 400, 'ChatGPT sign-in was not completed. Return to Harness the Power.');
            complete(undefined);

            return;
        }

        const code = url.searchParams.get('code');
        const returnedClient = url.searchParams.get('client_id');
        const clientId = registration?.clientId ?? returnedClient;

        if (!code || !clientId || clientId === REGISTRATION_CLIENT || (returnedClient && returnedClient !== clientId)) {
            respond(response, 400, 'ChatGPT returned an invalid authorization response.');

            return;
        }

        accepted = true;
        complete({ code, clientId, response });
    });
    const abort = (): void => complete(undefined);
    signal.addEventListener('abort', abort, { once: true });

    try {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();

        if (!address || typeof address === 'string') {
            throw new Error('Could not start the ChatGPT callback listener.');
        }

        const redirectUri = `http://127.0.0.1:${address.port}${CALLBACK}`;
        const url = new URL(`${ACCOUNTS}/authorize`);
        url.search = new URLSearchParams({
            client_id: registration?.clientId ?? REGISTRATION_CLIENT,
            ext_agent_host_id: options.hostId,
            redirect_uri: redirectUri,
            response_type: 'code',
            scope: SCOPES.join(' '),
            resource: RESOURCE,
            state,
            nonce,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256',
        }).toString();

        if (!registration) {
            url.searchParams.set('agent_name_hint', 'Harness the Power');
        } else {
            url.searchParams.set('prompt', 'consent');

            if (registration.tokens?.idToken) {
                url.searchParams.set('id_token_hint', registration.tokens.idToken);
            }

            if (registration.email) {
                url.searchParams.set('login_hint', registration.email);
            }
        }

        signal.throwIfAborted();
        await openBrowser(url.href);
        const result = await callback;

        if (!result) {
            throw new Error(
                signal.aborted ? 'ChatGPT sign-in expired or was canceled.' : 'ChatGPT sign-in was declined.',
            );
        }

        try {
            const token = await exchange(
                {
                    grant_type: 'authorization_code',
                    client_id: result.clientId,
                    code: result.code,
                    code_verifier: verifier,
                    redirect_uri: redirectUri,
                },
                signal,
            );

            if (!token.id_token) {
                throw new Error('ChatGPT did not return an ID token.');
            }

            const { payload } = await jwtVerify(token.id_token, jwks, {
                issuer: ISSUER,
                audience: result.clientId,
                requiredClaims: ['sub', 'iat', 'exp', 'nonce'],
            }).catch(() => {
                throw new Error('Could not verify the ChatGPT ID token.');
            });
            const subject = payload.sub;

            if (!subject || payload.nonce !== nonce || (registration && subject !== registration.subject)) {
                throw new Error('The ChatGPT sign-in did not match the requested account.');
            }

            signal.throwIfAborted();
            await save({
                clientId: result.clientId,
                subject,
                email: typeof payload.email === 'string' ? payload.email : registration?.email,
                tokens: tokensFrom(token, token.id_token),
            });
            respond(result.response, 200, 'ChatGPT sign-in completed. Return to Harness the Power.');
        } catch (error) {
            respond(result.response, 400, 'ChatGPT sign-in failed. Return to Harness the Power for details.');

            throw error;
        }
    } finally {
        signal.removeEventListener('abort', abort);
        server.close();
    }
}

export async function refreshChatGpt(registration: ChatGptRegistration): Promise<Tokens> {
    const previous = registration.tokens;

    if (!previous?.refreshToken) {
        throw new ChatGptReauthorizationRequired('Sign in to ChatGPT again to renew access.');
    }

    const response = await exchange({
        grant_type: 'refresh_token',
        client_id: registration.clientId,
        refresh_token: previous.refreshToken,
    });

    return tokensFrom(response, previous.idToken, previous);
}

export async function revokeChatGpt(registration: ChatGptRegistration): Promise<boolean> {
    const token = registration.tokens?.refreshToken;

    if (!token) {
        return !registration.tokens;
    }

    for (const wait of [0, 400, 1_200]) {
        await delay(wait);
        const response = await fetch(`${ACCOUNTS}/oauth/revoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token, token_type_hint: 'refresh_token', client_id: registration.clientId }),
            redirect: 'error',
            signal: AbortSignal.timeout(4_000),
        }).catch(() => undefined);

        if (response?.ok) {
            return true;
        }

        if (response && response.status < 500) {
            break;
        }
    }

    return false;
}
