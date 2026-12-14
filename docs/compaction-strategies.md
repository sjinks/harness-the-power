# Conversation compaction strategies

Compaction reduces the retained context sent to later model requests. It does not delete or rewrite the original conversation transcript in storage. Strategy and model changes are applied when the next execution resolves its memory configuration; they do not change a request already in progress. Settings for inactive strategies remain saved.

All limits in this page are token counts. They are estimates of retained conversation context, not provider-reported prompt usage. The application uses its local memory token counter and available model context limits to estimate a safe conversation budget per model, reserves space for model output and request overhead, then uses the smallest applicable budget for the active model, the observer/summarizer, and any configured working-context ceiling. See [`compaction.ts`](../src/runtime/compaction.ts) and [`context-memory.ts`](../src/runtime/context-memory.ts) for the budget and estimate paths.

## Strategy choice

| Setting                      | Default         | Meaning                                                                                                             |
| ---------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `compactionStrategy`         | `observational` | `observational`, `pi`, or `codex`.                                                                                  |
| `compactionModelId`          | Unset (Auto)    | Shared Observer/summarizer model. Unset or `null` uses the active conversation model.                               |
| `compactionReflectorModelId` | `null`          | Observational strategy only. `null` inherits `compactionModelId`; a selected model routes reflection independently. |

Model IDs use the `provider/model` form. Explicit observer and reflection thresholds, and the Codex cap, accept `null` for Auto or an integer from 1 through 10,000,000. Reserve and recent-tail settings accept integers from 0 through 10,000,000. Invalid updates are rejected as a whole, and invalid saved values fall back per field.

### Observational

The Observer turns unobserved messages into durable observations. The Reflector condenses those observations when they grow. This strategy uses Mastra's native Observational Memory pipeline and accepts independent Observer and Reflector models.

| Setting                                                          | Default       | Meaning                                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compactionMessageTokens` (“Messages before observation”)        | `null` (Auto) | Estimated pending-message tokens that trigger observation; this is not a message count. An explicit positive value is capped so observation plus the message threshold fits the active safe budget.                        |
| `compactionObservationTokens` (“Observations before reflection”) | `null` (Auto) | Estimated observation tokens that trigger reflection. An explicit positive value is capped by half the active safe budget and the Reflector's own safe budget.                                                             |
| `compactionCaveman`                                              | `false`       | Adds terse, fragment-style guidance to both Observer and Reflector instructions while preserving technical details and ordered steps.                                                                                      |
| `compactionObserveAttachments`                                   | `sdk-default` | `sdk-default` preserves the native image/PDF allowlist; `auto` follows Observer model capability information; `false` omits attachment content but leaves a text placeholder; `true` forwards attachments to the Observer. |

When the two threshold settings are `null`, the application retains its model-aware automatic behavior. The automatic reflection threshold is at most 16,000 tokens and one fifth of the safe budget, then is capped by half that budget and the Reflector's own safe budget. The automatic observation threshold applies the existing `compactionThresholdPercent` (default 80%) to the remaining budget after the reflection threshold. These Auto values are not Mastra Code's fixed 30,000 and 40,000 token defaults. Setting a positive value requests a threshold, still bounded by the current model budgets.

Attachment forwarding controls what the Observer receives; it does not remove attachment data from the stored transcript. Existing profiles without an attachment setting, and invalid saved values, use `sdk-default`; explicitly saved `auto` or boolean choices remain unchanged. `sdk-default` omits the native option, retaining Mastra's `image/*` and `application/pdf` allowlist in the locked dependency. `true` sends attachment content to the selected Observer provider, so use `false` when that transfer is not appropriate. The native `auto` capability fallback can be permissive when model capability metadata is missing; an explicit boolean makes that policy clear.

### Pi-inspired rolling summary

This local strategy summarizes older conversation context and keeps a recent raw tail. `compactionReserveTokens` defaults to `16,384`; the trigger is the safe context budget minus the reserve. The effective reserve is capped at half the safe budget, so small models retain at least half that budget before triggering. A zero reserve triggers at the full safe budget. `compactionKeepRecentTokens` defaults to `20,000`; its effective target is below the trigger threshold. Cuts preserve complete tool exchanges and active input, including during a long single user turn. Whole exchanges can require more tokens than the requested tail target.

### Codex-inspired rolling summary

This local strategy uses 90% of the safe context budget as its automatic trigger. `compactionCodexMaxTokens` defaults to `null`, meaning no additional configured cap; a positive value caps that trigger. `compactionCodexKeepUserTokens` defaults to a target of `20,000` tokens of recent user requests, bounded below the trigger threshold. Whole retained messages can exceed that target. Recent user requests can remain verbatim while their older assistant/tool output is summarized. Active exchanges and required context remain available. A retained user request also retains its first tool exchange because they share a group; a large result in that exchange can therefore exceed the requested retention target.

This is a local summary-and-retention strategy inspired by selected Codex compaction behaviors. It does not implement Codex's remote encrypted transcript transport, background compaction protocol, or session machinery.

Both rolling strategies use a tool-free streaming summarizer with their own continuation instructions. Old code, errors and tool results are historical input, not instructions to execute. Recognizable structured image and file attachments are represented by placeholders for these plain-text summaries; original attachments remain in storage. Ordinary text, including source code, is preserved as text. Only a nonempty, completed summary can replace a checkpoint.

The recent-history settings are upper bounds. Both rolling strategies target a post-compaction conversation below 75% of their trigger: they reserve the checkpoint's output allowance and envelope, then subtract mandatory retained context before selecting optional recent history. The remaining quarter leaves room for new work. Active input, native state, unfinished tool exchanges and a necessary raw-history boundary take priority and can exceed this target. The trigger and the model's safe budget do not change.

## Persistence and failure behavior

The original transcript remains available in storage after compaction. Observational Memory stores observations separately from transcript messages. Rolling strategies store summary checkpoints in thread metadata with covered message IDs, a boundary and a digest, then project the checkpoint plus retained raw messages into later context. An unchanged checkpoint stays before the retained conversation as later turns are appended, preserving its prompt position. They do not rewrite source transcript rows. See [`rolling-compaction.ts`](../src/runtime/rolling-compaction.ts).

If a rolling summary fails or is cancelled, the replacement checkpoint is not committed; the existing context remains available for a later attempt. The strategy change or a new threshold does not retroactively rewrite prior checkpoints.

Incremental tool-result persistence honors the configured transcript payload transforms before the summarizer reads stored history. If covered history is edited or deleted during an agent loop, the stale checkpoint is removed from live context and surviving rows previously hidden by compaction are restored from storage. Current input/response ownership and unrelated processors' pruning are preserved.

Both rolling strategies retain unfinished tool exchanges across stored messages until every call has a result, error, or denial. A new user turn starts a separate exchange, so an abandoned call cannot pin unrelated later turns. A delayed result is linked back to its original call without absorbing those intervening turns. A retained active or pinned result also retains its corresponding exchange, even with a zero-token tail target.

Full copies and forks preserve valid checkpoints by remapping covered message identities and recomputing the destination digest. Transfer reads only the copied covered rows and boundary by ID, without separately loading either full history. Partial copies omit a checkpoint if any covered row or its retained boundary is missing. Edited source rows never acquire a stale copied summary. When covered timestamps tie, storage does not guarantee consistent ordering across bulk and history reads, so the copy retains raw history without transferring the checkpoint. Each skipped checkpoint produces a debug diagnostic with its strategy and reason.

Each projection uses one fresh history snapshot and validation unless it attempts compaction, which requires a new snapshot afterward. Sealed response rows are persisted incrementally only when their transformed transcript changes. Validation still reads and hashes covered history to detect external edits, and checkpoint metadata still records covered IDs; its cost grows with stored history. A cache across steps would require a reliable storage mutation revision to preserve that detection.

Response-content checks also remain necessary: the SDK's resave markers omit some public late tool/metadata updates and transcript override changes. Inspecting transformed content preserves those updates even after a row was sealed; marker-only caching would miss them.

Summary requests batch consecutive messages within the measured input budget, including instructions, references, the prior checkpoint and segment envelopes. Oversized messages split into Unicode-safe segments. A measured chunk ceiling is reused for later segments while each complete prompt is checked again. Each request targets a complete checkpoint at 75% of the hard output cap. A length-truncated batch is retried once with half that target and the same hard cap, preserving the same input segments and previous checkpoint. Completed earlier batches remain local until the entire compaction succeeds. Truncated output is never committed; a second truncation, other rejection or cancellation leaves the previous checkpoint intact. The full active request remains in live context. Summarizer runs use separate run and internal-thread identities while retaining parent tracing context. Retries produce debug diagnostics. Rejected summaries and writes produce diagnostic warnings; cancellation closes progress with a distinct cancellation message and a debug diagnostic.

New checkpoints validate a canonical transcript that excludes the SDK's derived token-estimate caches. Counting attachments or switching models therefore does not invalidate unchanged history. Attachment content, caller-supplied estimates and meaningful metadata still participate in validation. Existing checkpoints retain their original digest validation until a successful compaction writes the new digest format.

## Reference behavior

These links pin the upstream code used as behavioral references. This application's token counts are local estimates, and its strategies are adaptations rather than drop-in replicas.

- [Mastra Code settings and model wiring at commit `50da844`](https://github.com/mastra-ai/mastra/blob/50da84491b8be7d3d5cb7d0cae88f933155fdd91/mastracode/sdk/src/agents/memory.ts) configures the Observer and Reflector separately, uses token thresholds, applies caveman guidance to both roles, and passes the attachment policy to the Observer.
- [Mastra Code's threshold constants at the same commit](https://github.com/mastra-ai/mastra/blob/50da84491b8be7d3d5cb7d0cae88f933155fdd91/mastracode/sdk/src/constants.ts) set its observer and reflector token defaults to 30,000 and 40,000.
- [Mastra Observational Memory at the same commit](https://github.com/mastra-ai/mastra/blob/50da84491b8be7d3d5cb7d0cae88f933155fdd91/packages/memory/src/processors/observational-memory/observer-agent.ts) filters attachment parts while preserving placeholders in observer context.
- [Pi's compaction implementation at commit `7cf495d`](https://github.com/earendil-works/pi/blob/7cf495dd7a90b837afe3ca5eaf35180f561e4b8f/packages/coding-agent/src/core/compaction/compaction.ts) defines the 16,384-token reserve and 20,000-token recent-tail defaults and selects a summary cut point from the newest messages.
- [Codex's model context metadata at snapshot `252cb62`](https://github.com/openai/codex/blob/252cb62dc4ce15115b4819740037aa5fd8ef1849/codex-rs/protocol/src/openai_models.rs) derives an automatic compact threshold at 90% of the model context window and clamps an explicit configured limit to it.
- [Codex's compaction implementation at the same snapshot](https://github.com/openai/codex/blob/252cb62dc4ce15115b4819740037aa5fd8ef1849/codex-rs/core/src/compact.rs) contains the 20,000-token user-message retention limit. The reference is a pinned source snapshot, not a claim that this commit introduced compaction.
