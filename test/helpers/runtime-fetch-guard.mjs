import { guardFetch } from './guarded-fetch.mjs';

globalThis.fetch = guardFetch(globalThis.fetch, (message) => process.stderr.write(`${message}\n`));
