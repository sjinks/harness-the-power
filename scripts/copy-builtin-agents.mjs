import { cpSync, mkdirSync } from 'node:fs';

mkdirSync(new URL('../dist/runtime/prompts/', import.meta.url), { recursive: true });
cpSync(
    new URL('../src/runtime/prompts/agents/', import.meta.url),
    new URL('../dist/runtime/prompts/agents/', import.meta.url),
    { recursive: true },
);
