# Rolling compaction batching: issue #45 rerun

GPT-6-Luna, medium reasoning, one fresh coding run per arm. Each arm received the same issue #45 prompt, baseline ff468d3 checkout, eight-case acceptance fixture and evaluator feedback, with a cumulative 2M reported input/output token stopping threshold and 30 active minutes. Crossing requests count in full. HtP uses a 40k working context; OM requests 30k/40k and effectively uses 20k/20k, Pi triggers at 23,616 tokens and Codex-inspired at 36,000. Native Codex uses its own defaults.

The frozen HtP runtime changes only the rolling-compaction module: chronological batching, optional-history headroom and Codex summary guidance. OM retains its original implementation. Final source SHA-256: `7ed89117dbbc40588eeeae5dffbe56675414b1fdbad24e3d7aab1acd9ca80fcc`.

| Arm            | Reported total | Uncached input | Memory tokens | Memory requests | Committed compactions | Acceptance | Full gate |
| -------------- | -------------: | -------------: | ------------: | --------------: | --------------------: | ---------- | --------- |
| OM             |      2,026,777 |        556,899 |       179,629 |               7 |                     7 | 5/8        | fail      |
| Pi             |     2,011,491* |       298,912* |        89,592 |               5 |                     5 | 7/8        | fail      |
| Codex-inspired |      2,010,620 |        292,341 |        90,784 |               6 |                     2 | 7/8        | fail      |
| Native Codex   |      2,017,265 |         73,062 |             — |               — |                     0 | not run    | fail      |

Input includes cached input; cached input is a subset, not an additional charge in the reported total. Memory usage includes observer, reflector and rolling-summary calls. All arms stopped at their cumulative token threshold, including the allowed crossing request.

## Quality and accounting

Pi and Codex-inspired still resend an accepted earlier multipart chunk when a later chunk fails. All three HtP candidates pass the twelve focused tests, build and typecheck; only Pi passes lint. Native Codex stops with a TypeScript build error in `telegram.ts` (expected three arguments, received one), so its acceptance and subsequent checks do not run. These are benchmark candidate results, not failures of the compactor implementation's own validation.

*Pi has one worker request that returned HTTP 503 before a stream was available. No usage was reported for that failed request. Its displayed sums omit that request and are incomplete; exclude this arm from overall token comparisons. Its five memory requests all reported usage, so the memory subtotal remains available. No zero usage or estimate was substituted. The strict exporter continues to reject incomplete accounting; a separate export preserves this limitation explicitly. All known HtP usage sums match the native model-step trace records.

OM paused for approximately fifteen minutes when HtP credentials expired, then resumed the original stored thread after native Codex finished. Its cumulative token cap and remaining active-time allowance were preserved. Its authentication pause and later restart weaken cache-continuity comparisons. The previous pilot's Pi run also had an authentication interruption.

## Comparison with the previous 40k pilot

| Rolling strategy | Previous memory tokens | New memory tokens | Reduction | Previous memory requests | New memory requests |
| ---------------- | ---------------------: | ----------------: | --------: | -----------------------: | ------------------: |
| Pi               |                202,572 |            89,592 |     55.8% |                       31 |                   5 |
| Codex-inspired   |                143,973 |            90,784 |     36.9% |                       30 |                   6 |

Both rolling strategies retain the previous pilot's 7/8 acceptance result. Lower memory overhead did not establish fewer tokens to a successful fix: no arm passed the full gate, and totals are censored by the common cap. OM's unchanged implementation made more observation calls in this independent trajectory. Native Codex's lower uncached input coexists with an unfinished build. These results do not establish a strategy ranking or isolate batching, retention and guidance individually.

The [identical-history summary replay](2026-12-14-compaction-batching.md) is stronger evidence for reduced summary overhead: Pi used 79.0% fewer summary tokens and final Codex guidance used 72.5% fewer. Its exploratory quality limitations still apply.

## Artifacts and implementation validation

The local artifact identifier is `htp-issue45-batched-2026-12-14-incomplete-MMrhXk`. The archived artifacts preserve the protocol, fixtures, frozen module, per-arm code patches, checks, accounting evidence, original pre-resume report and explicit validity flags. Credentials and profile databases are excluded. The adjacent results JSON records the before/after comparison and limitations.

The compactor implementation independently passed the full unit suite, 143 rolling-compaction tests, typecheck, full lint, test lint, formatting, Node/UI builds and desktop checks. New packing/headroom cases fail against the original implementation; the completed-tool-exchange case also fails against the intermediate selector. One unrelated LSP diagnostics assertion failed in an initial full run; its isolated rerun and a fresh full suite passed without changing that assertion. No implementation changes were made during the live trials.
