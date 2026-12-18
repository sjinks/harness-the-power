# A2A access contract

## Interface Contract

- Boundary: Opt-in A2A facade over HtP workspace sessions. Native Mastra agent execution is not exposed.
- Consumers: A2A clients, including a future Mergery adapter; local HtP settings UI manages access.
- Versioning posture: versioned — initial JSON-RPC A2A 0.3 subset; removing methods or changing task ownership, error semantics, or accepted message forms is breaking.
- Ordering and concurrency: protocol admission and local administration have independent queues; bounded request bodies are read before protocol serialization, with a five-second deadline starting on arrival. Enablement, caller authorization, and publication binding are rechecked after queueing and before accepting new execution. Task writes are serialized per task; message IDs are scoped to caller and published agent. No ordering between unrelated tasks. One initial user message per task; follow-up, streaming, push notifications, and remote approval resolution are not supported initially.

### Operations

#### Discover published agent

- Name: GET agent card — describe an explicitly published trusted workspace.
- Inputs: published agent ID, required, validated by boundary; bearer credential unless loopback-only anonymous mode is enabled.
- Outputs: curated card with endpoint and supported capabilities; no internal prompts, tool descriptions, workspace paths, or session IDs.
- Errors: unauthorized (401); unavailable or unpublished agent (404); protocol capacity or service/storage failure (503, HTTP error object, never an HTTP-200 JSON-RPC error).
- Idempotency: idempotent
- Side effects: none.

#### Send message

- Name: message/send — accept one text-only user message into a new owned task.
- Inputs: published agent ID; message.messageId (nonempty bounded string); message.role=user; text parts; authenticated caller. Boundary validates shape and published workspace trust. Caller context IDs, task IDs, files, and data parts are rejected in this initial subset. Bounds are implementation limits, advertised in operator documentation.
- Outputs: durable task ID, state, and available text artifact. Request acceptance is not completion.
- Errors: invalid params (-32602); unsupported method (-32601); inaccessible agent/task (-32001); idempotency conflict (-32009); expired original result (-32010, original message ID remains reserved); capacity or workspace unavailable (-32003); persistence/internal failure (-32603). Cross-caller and nonexistent task access share one error to avoid an ownership oracle.
- Idempotency: idempotent-with-key — caller + published agent + messageId identifies the original task; identical canonical message text returns it, different content is rejected. JSON-RPC request IDs are not deduplication keys. User approved this policy.
- Side effects: task and server-owned session association persisted before message dispatch; session may execute tools subject to local HtP approval policy. Session startup hooks may execute before the association is saved; creation is never blindly retried after an uncertain failure.

#### Get task

- Name: tasks/get — read an owned task and saved result.
- Inputs: published agent ID and task ID, validated by boundary; active caller credential.
- Outputs: persisted task state and available final text artifact. No session history or internal session ID.
- Errors: invalid params (-32602); inaccessible or absent task (-32001); persistence/internal failure (-32603).
- Idempotency: idempotent
- Side effects: none. Locally deleted conversations have their copied A2A output removed; an owned redacted task remains failed without artifacts.

#### Cancel task

- Name: tasks/cancel — stop an owned task through HtP cancellation.
- Inputs: published agent ID and task ID, validated by boundary; active caller credential.
- Outputs: task state; terminal completion is preserved when cancellation arrives late.
- Errors: invalid params (-32602); inaccessible or absent task (-32001); unavailable workspace or cancellation failure (-32003); persistence/internal failure (-32603).
- Idempotency: idempotent
- Side effects: invokes HtP abort, not just a protocol state change; cancellation acknowledgement follows successful abort and durable state update.

#### Manage access (local HtP only)

- Name: configure, publish, issue credential, revoke credential — control A2A access.
- Inputs: local runtime bearer credential; explicit trusted, open named workspace; caller label and publication allowlist. Publication input optionally accepts `internalAgentId: string` (1–256 characters, exact configured HtP agent ID, including its `agent:` prefix). Omission selects the existing workspace default; empty strings and null are invalid. The boundary refreshes and validates explicit bindings against enabled, error-free configured agents and their built custom-agent modes before publication and new session creation. Boundary validates all inputs. Anonymous mode creates one shared anonymous identity and is allowed only on loopback.
- Outputs: status (including the optional persisted publication `internalAgentId`) and credential metadata; raw credential only in the issuance response, never in settings or logs.
- Errors: local authentication failure (401); invalid or unsafe configuration (400); inaccessible workspace or unavailable bound agent (404); persistence failure (500).
- Idempotency: not-idempotent — repeated issuance creates a distinct revocable caller; configuration and revocation themselves are idempotent.
- Side effects: persisted configuration and hashed caller credentials. Revocation blocks later requests, but does not silently cancel previously accepted tasks.

### Unavailable storage and explicit reset

- If A2A storage cannot initialize, local conversation deletion remains blocked even when A2A is disabled: copied remote output cannot be safely redacted without the ledger. Repair storage and retry configuration, or explicitly confirm a storage reset in local A2A settings.
- Reset requires local runtime authentication and the exact confirmation `RESET A2A STORAGE`. It archives `a2a.db-wal`, `a2a.db-shm`, then `a2a.db` under a new `a2a-reset-*` directory in the runtime data directory, and initializes fresh, disabled A2A storage. Local conversations are not removed; old A2A publications, credentials, tasks, and deduplication records are not imported.
- Archives are retained, including empty directories from failed attempts. A partial archival failure may leave some files in one archive and the remaining files in the runtime data directory; an explicitly confirmed retry creates another archive, so files from one original database may span multiple directories. Retention preserves recovery evidence rather than automatically deleting it. Preserve all related archives together for manual inspection; no automatic archive cleanup or restoration is performed.
- If fresh service initialization fails after archival, reset returns HTTP 503 and A2A storage remains unavailable, with conversation deletion still blocked. Already archived files remain archived. Repair the initialization failure and retry configuration or explicitly confirm another reset; neither path automatically restores the old database.

### Publication binding behavior

- Legacy persisted publications without `internalAgentId` keep workspace-default behavior; no migration or implicit binding is applied.
- A bound publication creates sessions using `modeId: internalAgentId`, without a model override. HtP mode selection supplies the agent instructions, configured model (when resolvable), and tool allowlist; normal local permissions and approvals still apply. No new model-resolution policy is introduced.
- After workspace refresh, a deleted, disabled, malformed, or no-longer-built bound agent makes status unavailable and discovery return 404. New messages fail closed with -32003, never dispatching through a fallback mode. Refresh failures also prevent creation/dispatch (generic -32603, with no retry).
- Recheck availability after session creation and verify the live session mode at dispatch, because HtP creation can otherwise fall back when a mode disappears. Startup hooks may already have executed during creation; an uncertain failure is persisted and never automatically replayed.
- Binding updates affect only new messages. Existing task ownership, deduplication, saved results, and cancellation remain unchanged. An identical message ID still returns its original task even after rebinding or agent deletion. Cancellation requires the original trusted workspace/session, not continued availability of the configured agent.
- Public protocol cards and task responses do not expose the internal agent ID; it is present in local administrative publication status.

### Publication and caller limits

- At most 64 publications may be active at once. Unpublishing frees a slot; updating an active publication does not consume another slot. Reactivating an inactive publication requires a free slot, just like publishing a new ID.
- At most 256 caller credentials may be non-revoked at once. Revoking a credential frees a slot for rotation; repeated revocation does not free additional slots.
- Inactive publications and revoked caller metadata remain persisted and do not count toward these caps, including after restart. Publication IDs remain bound to their original workspace, and revoked credentials remain unauthorized. These are concurrent access limits, not lifetime publication or credential quotas.

### Retention and local deletion

- At most 4,096 full task rows are retained, including at most 16 active tasks. Before admitting a new task at the full-result bound, the oldest terminal rows (by reservation order) are compacted into durable deduplication tombstones; active tasks are never evicted. This is a result-retention bound, not a lifetime execution quota.
- Tombstones retain only task ID, caller ID, publication ID, message ID, and canonical content digest. They contain no answer, workspace path, or session ID. Deduplication metadata grows with accepted historical message IDs; permanent duplicate prevention does not imply bounded total database size.
- `tasks/get` for an evicted task returns inaccessible/absent (-32001). Reusing its original message ID with the same text returns explicit result-expired (-32010); changed text still returns conflict (-32009). Neither case executes again, including after restart. Use a genuinely new message ID only when intentionally requesting new work.
- The local deletion path must await `A2aService.sessionDeleted(workspacePath, sessionId)` before acknowledging conversation deletion. This clears copied output even for terminal tasks, detaches active observers, and persists a session tombstone that prevents late association/event writes from restoring it. A redacted task remains failed with no artifacts and its original message key remains reserved. This deliberate deletion override is the sole exception to ordinary terminal-state immutability.
- An unavailable/deleted session status fails only its affected task; a healthy A2A ledger and administration remain available. Errors and end events quarantine output until same-generation continuation is confirmed. A newer local generation is never adopted as the remote task.
- Shutdown drains both queues and every task-write chain with all-settled aggregation, then recovers uncertain tasks and closes the ledger. Cleanup failures are aggregated and propagated only after outstanding writes finish.

### Invariants

| Invariant                                                                             | Owner      |
| ------------------------------------------------------------------------------------- | ---------- |
| Only explicitly published, open named trusted workspaces execute                      | boundary   |
| Each task belongs to one caller and one publication                                   | boundary   |
| Bearer credentials never enter model messages or tracing                              | boundary   |
| Remote access requires authentication and HTTPS; anonymous access stays loopback-only | boundary   |
| No client can resolve local approvals or select another task's session                | boundary   |
| Tool permissions, approval handling and cancellation execute through HtP              | downstream |
| Caller retains its raw credential securely                                            | caller     |
| Persisted terminal task states cannot be overwritten by late events                   | boundary   |
| Crash recovery never automatically replays uncertain execution                        | boundary   |

### Contract gaps

None.

### Open decisions

- Remote TLS termination and certificate management are not established by the existing loopback runtime. Initial implementation must remain loopback-only, with remote enablement rejected rather than trusting forwarded headers. Remote hosting needs a separate explicit TLS configuration, not exposure of the local administrative API.

## Failure Mode Design Report

- Design: A2A boundary authenticates callers, persists task ownership/deduplication, and dispatches into HtP sessions; clients poll persisted results.
- SLOs / budgets considered: none supplied; no automatic mutation retries.

| #   | Edge (component → dependency)           | Shape   | Policy    | Blast radius                                                                                                                                | Signal                                      |
| --- | --------------------------------------- | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 1   | boundary → durable store                | slow    | block     | A2A acceptance waits; existing local sessions unaffected                                                                                    | request failure / local diagnostic          |
| 2   | boundary → durable store                | down    | fail-fast | no new A2A dispatch; local sessions unaffected                                                                                              | generic RPC failure / local diagnostic      |
| 3   | boundary → durable store                | wrong   | block     | affected task is not dispatched or disclosed                                                                                                | validation failure / local diagnostic       |
| 4   | boundary → durable store                | partial | block     | no dispatch without durable ownership; uncertain tasks interrupted                                                                          | persistence failure / recovery state        |
| 5   | boundary → workspace session            | slow    | degrade   | accepted task stays working or input-required; local approvals remain usable                                                                | task state                                  |
| 6   | boundary → workspace session            | down    | degrade   | affected task interrupted or failed; other tasks unaffected                                                                                 | task state / local diagnostic               |
| 7   | boundary → workspace session            | wrong   | block     | mismatched/untrusted session cannot run; other local sessions unaffected                                                                    | task failure / local diagnostic             |
| 8   | boundary → workspace session            | partial | degrade   | ambiguous task interrupted, never replayed; saved results remain readable                                                                   | interrupted task status message             |
| 9   | boundary → credential/publication state | slow    | block     | request waits for authorization; local sessions unaffected                                                                                  | request failure                             |
| 10  | boundary → credential/publication state | down    | fail-fast | no authorization fallback; local sessions unaffected                                                                                        | request failure                             |
| 11  | boundary → credential/publication state | wrong   | block     | deny request rather than enable access                                                                                                      | configuration validation error              |
| 12  | boundary → credential/publication state | partial | block     | failed issue/revoke/configuration is not acknowledged                                                                                       | administration error                        |
| 13  | boundary → configured agent/mode        | slow    | block     | bound publication/new acceptance waits for existing workspace refresh; default publications and cancellation retain their existing behavior | request failure / local diagnostic          |
| 14  | boundary → configured agent/mode        | down    | block     | no bound session creation or message dispatch; saved tasks remain readable and cancellable                                                  | unavailable status / 404 card / -32003 send |
| 15  | boundary → configured agent/mode        | wrong   | block     | reject invalid binding or live mode mismatch; never silently select a default agent                                                         | publication validation / failed task        |
| 16  | boundary → configured agent/mode        | partial | block     | creation that races a mode change is not dispatched or retried; earlier tasks remain owned by their original sessions                       | failed task / -32003 send                   |

### Decision details

- Rows 13–16: use the existing workspace refresh, without new automatic retries or invented timeout budgets. Validate before creation and again at the live dispatch boundary; retain the existing warning that startup hooks may execute during creation. Cancellation intentionally does not depend on agent availability.
- Rows 1–4: use bounded local storage operations; timeout is not permission to retry an ambiguous write. Persist reservation before session creation and session association before send. A crash at either uncertain boundary leaves an interrupted task; no automatic resubmission.
- Rows 5–8: HTTP disconnect does not cancel accepted work. Subscribe before dispatch. Pending approvals and suspensions are input-required, not completion. Only confirmed completion saves final output as completed. On restart all nonterminal work becomes interrupted with an explicit status message; saved ownership, deduplication keys, and final results survive. This conservative recovery policy was explicitly approved by the user.
- Rows 9–12: read current authorization on each request; credentials are compared by digest. Raw credentials are never forwarded downstream. Anonymous callers intentionally share one identity and must not be represented as isolated callers.

### Mutating flows: idempotency under retry

- Send: durable uniqueness of caller/publication/message ID returns the existing task; content mismatch rejects. Never redispatch a recovered reservation.
- Cancel: recheck terminal state and preserve completion; abort failure is not reported as successful cancellation.
- Issue credential: duplicates issue separate identities; no automatic retry.
- Revoke/configure: duplicates preserve the same state; acknowledgement requires persistence.
- Event persistence: serialize task transitions and preserve terminal states.

### Open decisions

- TLS deployment as described above. Until configured, remote binding is unsupported and rejected.
