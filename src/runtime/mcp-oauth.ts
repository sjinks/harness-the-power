import {
    InMemoryOAuthStorage,
    MCPOAuthClientProvider,
    type OAuthStorage,
    createOAuthCallbackServer,
} from '@mastra/mcp';
import {
    type OAuthClientInformation,
    type OAuthClientMetadata,
    auth,
    discoverOAuthServerInfo,
    registerClient,
} from '@modelcontextprotocol/client';
import { randomUUID } from 'node:crypto';

const AUTH_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const REGISTRATION_KEY = 'registration';

export interface McpOAuthChallenge {
    resourceMetadataUrl?: URL;
    scope?: string;
}

interface OAuthIdentity {
    redirectUrl: string;
    clientInformation?: OAuthClientInformation;
    clientMetadataUrl?: string;
}

function clientMetadata(redirectUrl: string): OAuthClientMetadata {
    return {
        client_name: 'Harness the Power',
        redirect_uris: [redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
    };
}

export function isOAuthUrl(url: URL): boolean {
    return (
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
    );
}

export function createOAuthProvider(identity: OAuthIdentity, storage: OAuthStorage): MCPOAuthClientProvider {
    return new MCPOAuthClientProvider({
        ...identity,
        clientMetadata: clientMetadata(identity.redirectUrl),
        storage,
        onRedirectToAuthorization: () => undefined,
    });
}

export function readOAuthRegistration(storage: OAuthStorage): Promise<OAuthIdentity | undefined> {
    return Promise.resolve(storage.get(REGISTRATION_KEY)).then((stored) =>
        stored ? (JSON.parse(stored) as OAuthIdentity) : undefined,
    );
}

export async function authorizeMcp(options: {
    serverUrl: URL;
    identity: OAuthIdentity;
    storage: OAuthStorage;
    challenge?: McpOAuthChallenge;
    signal: AbortSignal;
    onAuthUrl: (url: string) => void;
}): Promise<void> {
    const { serverUrl, storage, challenge, signal } = options;
    const dynamic = !options.identity.clientInformation && !options.identity.clientMetadataUrl;
    const state = randomUUID();
    const callback = await createOAuthCallbackServer({ redirectUrl: options.identity.redirectUrl, state });
    const close = (): void => {
        void callback.close().catch(() => undefined);
    };

    signal.addEventListener('abort', close, { once: true });

    try {
        signal.throwIfAborted();
        const redirectUrl = callback.url.toString();
        const authOptions = {
            serverUrl,
            resourceMetadataUrl: challenge?.resourceMetadataUrl,
            scope: challenge?.scope,
            fetchFn: (url: string | URL, init?: RequestInit): Promise<Response> => {
                if (!isOAuthUrl(new URL(url))) {
                    throw new Error('OAuth endpoints must use HTTPS or a loopback address');
                }

                return fetch(url, {
                    ...init,
                    signal: AbortSignal.any([
                        signal,
                        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                        ...(init?.signal ? [init.signal] : []),
                    ]),
                });
            },
        };
        const discovery = await discoverOAuthServerInfo(serverUrl, authOptions);
        const metadata = discovery.authorizationServerMetadata;
        let identity = { ...options.identity, redirectUrl };

        if (dynamic) {
            if (!metadata?.registration_endpoint) {
                throw new Error(
                    'This server does not advertise OAuth client registration. Configure an OAuth client ID for this server.',
                );
            }

            // Linear and other existing MCP servers still advertise Dynamic Client Registration.
            // eslint-disable-next-line @typescript-eslint/no-deprecated
            const registered = await registerClient(discovery.authorizationServerUrl, {
                metadata,
                clientMetadata: clientMetadata(redirectUrl),
                scope: challenge?.scope,
                fetchFn: authOptions.fetchFn,
            });

            identity = { redirectUrl, clientInformation: { ...registered, issuer: metadata.issuer } };
        }

        // Keep discovery and PKCE state local to this attempt. Replace saved credentials only after consent succeeds.
        const provider = new MCPOAuthClientProvider({
            ...identity,
            clientMetadata: clientMetadata(redirectUrl),
            storage: new InMemoryOAuthStorage(),
            stateGenerator: () => state,
            onRedirectToAuthorization: (url) => {
                signal.throwIfAborted();

                if (!isOAuthUrl(url)) {
                    throw new Error('The browser sign-in URL must use HTTPS or a loopback address');
                }

                options.onAuthUrl(url.toString());
            },
        });
        const discoveryState = {
            ...discovery,
            resourceMetadataUrl: challenge?.resourceMetadataUrl?.toString(),
        };

        await provider.saveDiscoveryState(discoveryState);

        if ((await auth(provider, authOptions)) !== 'REDIRECT') {
            throw new Error('OAuth did not request browser sign-in');
        }

        const { code, iss } = await callback.waitForCode({ timeoutMs: AUTH_TIMEOUT_MS });
        await auth(provider, { ...authOptions, authorizationCode: code, iss });
        const tokens = await provider.tokens();

        if (!tokens) {
            throw new Error('OAuth did not return credentials');
        }

        signal.throwIfAborted();
        const persistent = createOAuthProvider(identity, storage);
        await persistent.saveDiscoveryState(discoveryState);
        await persistent.saveTokens(tokens, { issuer: metadata?.issuer ?? discovery.authorizationServerUrl });

        if (dynamic) {
            await storage.set(REGISTRATION_KEY, JSON.stringify(identity));
        }
    } finally {
        signal.removeEventListener('abort', close);
        await callback.close();
    }
}
