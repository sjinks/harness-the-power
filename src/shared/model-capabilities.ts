export interface ModelCapabilities {
    contextWindowTokens?: number;
    maxOutputTokens?: number;
    reasoningEfforts?: string[];
    inputModalities?: ('text' | 'image')[];
}

export interface ModelCapabilitiesFile {
    text: string;
    error?: string;
}
