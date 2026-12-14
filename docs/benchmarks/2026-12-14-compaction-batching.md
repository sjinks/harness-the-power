# Rolling compaction batching: identical-history replay

GPT-6-Luna, medium reasoning; one summary-only replay per method on the same twelve consecutive stored messages from the issue #45 benchmark. All four final arms covered the same twelve IDs and used the same source SHA-256: `2014eb72b9611d36579e5147cd8412585f5d9442f9210d91950eede14f40e1ad`. Original rolling code and the lockfile are unchanged between baseline build ff468d3 and development base de56669.

| Strategy | Baseline calls | Batched calls | Baseline tokens | Final batched tokens | Reduction | Baseline seconds | Batched seconds |
| -------- | -------------: | ------------: | --------------: | -------------------: | --------: | ---------------: | --------------: |
| pi       |             12 |             1 |          30,279 |                6,353 |     79.0% |            224.3 |            15.2 |
| codex    |             12 |             1 |          23,359 |                6,422 |     72.5% |            157.2 |            16.8 |

Tokens are provider-reported input plus output; cached input is a subset of input. Every request reported zero cached input, and all usage records are present. This experiment used 72,511 tokens across 27 calls, including the initial Codex candidate that was subsequently refined, under one shared 2M stopping cap.

## Quality check and iteration

The first batched Codex result used 6,098 tokens and one request, but kept only 5/9 literal identifier/fact probes versus the baseline's 7/9. It retained the known build failures and corrections but omitted the exact edited helper and guard names. The final Codex prompt explicitly requests critical symbols and ordering, retry/cancellation and duplicate-effect constraints. Its rerun used 6,422 tokens and retained 9/9 probes, including serial multipart delivery and the outstanding unverified build. Pi's unchanged summary guidance retained 8/9 probes versus 7/9 for its baseline; its missing literal isCurrent name still had a semantic stale-job constraint.

The probes check the implementation path, helper name, eight-attempt limit, retry-after, TelegramProgress, isCurrent, settings error, Promise return mismatch and emoji callback correction. Summaries were also read for the distinction between applied edits and verified build success, and for cancellation and duplicate-delivery constraints. The final prompt was adapted after this slice was inspected, so this is an exploratory quality check rather than independent proof of equal response quality. Initial and final outputs are preserved in the local artifacts.

## Scope and controls

Both strategies use a 40k working budget, manual compaction, zero optional recent retention, the same protected current request and no previous checkpoint. A high automatic trigger disables the separate headroom change for this replay. Pi therefore isolates packing; the final Codex comparison includes both packing and revised guidance. Two sequential lanes used opposite initial variant order. There were no authentication interruptions. Native SDK streaming, memory selection, token counting and storage ran normally; only model request admission and usage were instrumented.

Regression fixtures separately verify 40 fitting messages in one request, dense Unicode/JSON reconstruction and full prompt bounds, same-batch lazy truncation retry, later-batch failure/cancellation atomicity, checkpoint space, unstored active-input allowance, and mandatory unfinished exchanges above the growth target. The original implementation fails the new packing/headroom regressions.

This measures summary overhead, not complete task success. It does not establish a default-strategy ranking, a general quality guarantee, or a reduction in tokens to the first passing issue fix. The earlier end-to-end issue #45 results remain unchanged; the separate [batched task rerun](2026-12-14-compaction-batching-task.md) records the new completion and usage results.

The final optional-history selector also counts whole completed tool exchanges before retaining their user requests. That correction followed the replay and is covered by a failing-before/passing-after regression. The replay used zero optional retention, so its selected messages and summarizer requests are unchanged. Replay and final source hashes are recorded separately.
