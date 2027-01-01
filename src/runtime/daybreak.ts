import type { createOpenAI } from '@ai-sdk/openai';
import { recordResponsesRequest } from './responses-request-diagnostics.js';

export const DAYBREAK_SETTING = 'htpDaybreakBlueModelId';
const DAYBREAK_HEADER = 'x-htp-daybreak-blue';
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';

type OpenAIModel = ReturnType<ReturnType<typeof createOpenAI>['responses']>;
type OpenAICallOptions = Parameters<OpenAIModel['doStream']>[0];

export function daybreakCallOptions(options: OpenAICallOptions): OpenAICallOptions {
    const providerOptions: Partial<NonNullable<OpenAICallOptions['providerOptions']>> | undefined =
        options.providerOptions;

    if (providerOptions?.htp?.daybreakBlue !== true) {
        return options;
    }

    return { ...options, headers: { ...options.headers, [DAYBREAK_HEADER]: '1' } };
}

/** Consume the internal per-turn marker at the OpenAI transport boundary. */
export const fetchWithDaybreak: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);

    if (headers.get(DAYBREAK_HEADER) !== '1') {
        recordResponsesRequest(input, init);

        return fetch(input, init);
    }

    let url;

    if (typeof input === 'string') {
        url = input;
    } else if (input instanceof URL) {
        url = input.href;
    } else {
        url = input.url;
    }

    if (url !== OPENAI_RESPONSES_URL || typeof init?.body !== 'string') {
        throw new Error('Daybreak Blue requires the official OpenAI Responses endpoint.');
    }

    headers.delete(DAYBREAK_HEADER);
    const payload: unknown = JSON.parse(init.body);

    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        throw new Error('Expected an OpenAI Responses request body.');
    }

    const request = {
        ...init,
        headers,
        body: JSON.stringify({ ...payload, access_programs: { cyber: 'daybreak_blue' } }),
        redirect: 'error' as const,
    };

    recordResponsesRequest(input, request);

    return fetch(input, request);
};
