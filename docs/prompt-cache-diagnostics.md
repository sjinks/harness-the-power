# Prompt cache diagnostics

Enable **Settings → Conversation tracing** before a run, then export that session's diagnostics.
`responsesRequests` contains `openai-responses-wire` records captured immediately before fetch, after
SDK serialization, ChatGPT field filtering, namespacing and Daybreak transformation. Existing
`promptCache` records remain explicitly labelled inference previews; their arrays can be truncated.

Capture currently covers ChatGPT plan requests and the OpenAI Responses models routed through
the Daybreak-capable saved-key gateway. It requires a sampled native span with resource and thread
identity. Other provider/gateway paths and older sessions have no wire records.

Each record includes a full serialized-body fingerprint and separate input, top-level instructions,
tools and remaining-settings fingerprints. Instructions serialized as developer input items belong
to the **input** fingerprint. Settings include the model, reasoning, formatting and cache options.
Tool order and input item order matter. Exact byte equality is stricter than semantic equivalence.

`previousSequence` identifies the preceding captured dispatch in the same scope, even across runs.
`commonInputPrefix.items` counts identical complete input items; it does not measure provider tokens
or shared bytes inside the first differing item. `appendOnly` describes input items alone: also check
instructions, tools and settings. Concurrent requests compare dispatch order, not completion order.
Match these events to their parent trace spans for inference usage; do not add overlapping model-step
and inference usage totals. A dispatch record does not prove the provider received or completed it.

Fingerprints use a random secret HMAC key, scoped by resource, thread, credential and explicit
OpenAI organization/project headers. Raw prompts,
credentials and scope identifiers are not copied into these records. Credential rotation starts a
new comparison scope. Restarting the process changes `epoch` and all fingerprints. The recorder
retains at most 64 prior scopes and 2,048 input item hashes per scope, with no raw request retention.
Beyond that item bound, a matching prefix is explicitly a lower bound (`bounded: true`), and
`appendOnly` is unknown. Full body/component fingerprints still cover the complete request. Eviction
removes the previous-request comparison. Export failures or malformed diagnostic inputs do not block
inference. Existing conversation traces still contain their usual sensitive content: handle exports accordingly.

Stable wire fingerprints establish application-side continuity, not provider cache eligibility or a
guaranteed hit. Provider routing, expiry and cache-affecting settings need separate evidence.

ChatGPT worker requests also carry a scoped, opaque `session-id` cache-affinity hint, independently of
tracing. It stays stable for a stored conversation; fresh/forked child runs use their own identities.
It does not load earlier responses or change the stateless request body. Calls without trusted run
context keep the existing behavior. The JSON body fingerprints do not cover this transport header.
See the [GPT-6-Luna pilot](benchmarks/2026-12-11-chatgpt-cache.md) for measured reuse and limitations.

## Bounded comparison

Build the Node output, then run the default offline fixture:

```sh
npm run build:node
node scripts/prompt-cache-compare.mjs
```

Offline mode never uses credentials or makes HTTP requests. Its usage and response IDs are synthetic.
Four sequential controls send **A, A, A + suffix, A + suffix** through the installed Responses SDK.
The synthetic prefix contains 160 distinct policy lines; its actual cacheable token count must be
confirmed from live provider usage. No historical session, task, tool or private workspace data is replayed.

Live mode requires explicit model and total **reported input + output** token stopping threshold:

```sh
node scripts/prompt-cache-compare.mjs --live --provider openai --model MODEL_ID --token-budget 20000 --requests 4
```

Use `OPENAI_API_KEY` from the environment for the official API. OpenAI API results do not establish
ChatGPT plan behavior. `--provider chatgpt` instead uses the actual ChatGPT gateway and requires an
explicitly provisioned `HTP_CHATGPT_ACCESS_TOKEN` and `HTP_CHATGPT_ACCOUNT_ID` in the environment.
The runner does not open, decrypt or modify the desktop account store, refresh tokens or change app settings.
Do not put credentials in command arguments or committed files.

Requests are serial, have a 60-second timeout and never retry. `--requests` accepts 2–20 (default 4).
The runner stops before the next dispatch once the reported-token threshold is reached; **one in-flight
request can overshoot**. OpenAI receives a 64-token output limit; the ChatGPT plan gateway removes that
unsupported limit, so its timeout and request ceiling also matter. This is a stopping threshold, not a
strict billing cap. Cached input is already included in reported input, and is never added again.
Cache reads and writes are reported separately; no provider pricing assumptions or cost estimates are made.
Missing usage and provider/stream failures stop immediately. `usageComplete: false` means
`reportedTokens` sums only known completed usage and undercounts possible billed work. Partial reports
are retained; error text and raw SDK errors are omitted. Failure or unavailable usage exits nonzero.

Add `--provider-comparison` only for a separately authorized capability probe. The installed SDK sends
the previous completed response ID as `prompt_cache_options.comparison_response_id` and preserves an
allowlist of diagnostic types/reasons and numeric counts. No `previous_response_id` is sent; conversation
state stays explicit. Comparison IDs change request/settings fingerprints, so run without this flag when
testing exact wire equality. Unsupported parameters fail the probe without retry or silent fallback;
missing response IDs and incomplete responses stop comparison. Absent diagnostics remain absent.

[OpenAI's diagnostic contract](https://developers.openai.com/api/docs/guides/prompt-caching/diagnostics)
documents model support and the distinction between comparison diagnostics and actual cached-token usage.
ChatGPT plan acceptance of this optional parameter needs a live probe; offline success does not establish it.
