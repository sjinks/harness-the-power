# ChatGPT cache affinity pilot — 11 December 2026

The scoped `session-id` hint reduced uncached input in the coding fixture from **31,752 to 10,016
tokens (68.5%)**, with all eight unchanged tests passing. Submitted input stayed approximately the
same: **40,712 versus 40,864**. This measures improved reuse, not shorter prompts or a guaranteed
reduction in every reported-token budget.

## Change and evidence

HtP previously sent stateless Responses requests without a conversation affinity header. The
recorded coding requests were already append-only, with unchanged tools and settings, so early
prompt mutation did not explain their misses.

Codex explicitly uses a Responses session identity for ChatGPT cache affinity, independently of
the JSON `prompt_cache_key` ([client implementation](https://github.com/openai/codex/blob/1c6611fed40da91f897711e5c7125ab8ab527e10/codex-rs/core/src/client.rs#L853)).
Its [header builder](https://github.com/openai/codex/blob/1c6611fed40da91f897711e5c7125ab8ab527e10/codex-rs/codex-api/src/requests/headers.rs#L27)
spells the header **`session-id`**, with a hyphen.

The fix sends an opaque resource/thread identity from the controller to the ChatGPT gateway.
Fresh and forked child runs use independent run identities. It preserves reasoning, tool definitions,
prompt roles/content, cancellation, `store: false`, and explicit conversation history. Other providers
are unchanged. No account, token, path or user text is embedded in the affinity value.

## Routing probes

GPT-6-Luna, native HtP ChatGPT plan gateway, four requests per arm, three balanced arm orders:
control/key/header; header/control/key; key/header/control. Each arm submitted identical and
append-only controls (A, A, A + suffix, A + suffix). The synthetic prefix was already warm, so these
are not cold-start measurements. Each arm had a 20,000 reported-token stopping threshold and
four-request ceiling.

| Arm                            | Requests with cached input |  Input | Cached input | Uncached input |
| ------------------------------ | -------------------------: | -----: | -----------: | -------------: |
| Existing transport             |                       9/12 | 25,200 |       17,280 |          7,920 |
| Stable JSON `prompt_cache_key` |                       5/12 | 25,200 |        9,600 |         15,600 |
| Stable `session-id` header     |                      12/12 | 25,200 |       23,040 |          2,160 |

This small sample supports the header change; it does not establish that the JSON key harms caching
or that the header guarantees hits. The key was not enabled by the fix. Explicit cache-breakpoint
requests were rejected with HTTP 400 on this plan route; optional provider comparisons returned
`unavailable`. Neither feature was enabled by default.

## Coding task and Codex comparison

The [fixture snapshot](2026-12-11-cache-task.fixture.json) contains the exact task, initial files,
eight independent tests and SHA-256 hashes. It asks each worker to fix only two usage-accounting
functions: validate counts, preserve unknown values, support numeric/object input usage, and avoid
adding cached input twice. The task, package and test hashes remained unchanged after each valid run.

All workers requested GPT-6-Luna with medium reasoning. HtP used isolated storage/customizations,
native tools/controller/memory, a 32,768-token working-context ceiling, a 500,000 reported-token
execution limit and a 180-second timeout. These short runs did not need an Observer model call.
SDK usage was independently matched against stored `model_step` spans; overlapping inference spans
were not added. Codex CLI 0.174.0 ran the same task in a separate copy with `--ignore-user-config`,
`--sandbox workspace-write`, `--json`, and the same timeout.

| Run                       | Input, including cached | Cached input | Uncached input | Output | Model requests | Tests |
| ------------------------- | ----------------------: | -----------: | -------------: | -----: | -------------: | ----- |
| HtP before, Code Mode off |                  40,712 |        8,960 |         31,752 |    918 |              5 | 8/8   |
| HtP after, Code Mode off  |                  40,864 |       30,848 |         10,016 |    857 |              5 | 8/8   |
| HtP before, Code Mode on  |                  47,789 |       14,592 |         33,197 |  1,051 |              5 | 8/8   |
| Native Codex              |                 297,608 |      263,936 |         33,672 |  2,279 |   Not measured | 8/8   |

The Codex comparison is descriptive: its native tool/instruction/authentication surfaces differ.
In particular, `--ignore-user-config` did not remove global Codex instructions; its worker loaded
the routing and shell-construction skills. HtP's isolated profile did not include those personal
instructions. These totals cannot establish that one harness is generally more efficient.

Code Mode did not save a model round trip on this small task and had more input overhead. Its
default remains unchanged. No quality or latency superiority is claimed from a single coding run.
Before/after runtime was about 21.9/22.6 seconds; this pilot does not show a latency improvement.

## Accounting and exclusions

[Machine-readable results](2026-12-11-chatgpt-cache.results.json) record package versions, per-repeat
cache reads, quality gates, scope limits and trace cross-checks. Cached input is a subset of input;
uncached input is input minus cached input. Output/reasoning are not added twice. No dollar cost is
estimated from ChatGPT plan usage. Cache-write fields reported zero on the exercised route.

Initial task copies inherited the immutable baseline's read-only file modes. Those runs are excluded:
normal tools could not overwrite the fixture, while shell/patch replacement could recover. Valid
working copies used writable directories/files (0755/0644), with the baseline left immutable.
Earlier exploratory probes used an underscore header (`session_id`); those results are also excluded
from evidence for the canonical header.

The committed artifacts contain synthetic task data and aggregate measurements. Live account
credentials, local database contents, request bodies, response IDs and host-specific paths are omitted.
