# Run stops and continuation

The conversation records why a run paused, failed, was cancelled or was interrupted even if the model produced no
final response. The current reason also appears in the conversation header. Older stop entries remain labelled as
historical after a later run starts or completes; one run has one stop entry, not one entry per duplicate event.

Execution step/token/stagnation pauses preserve their configured thresholds and observed counts. Token budgets
accumulate input and output across calls, including repeated and cached input; they do not measure context-window
occupancy. Tool failures that the agent handles and provider errors that are still retrying are not labelled as a
terminal stop.

## Continue

A recoverable current stop offers **Continue** directly below its reason. This sends an explicit continuation in the
same conversation through the normal message flow. It starts a fresh execution budget, renews a paused goal's allowed
run window when applicable, and retains history, pending work, permissions and the selected model/router decision.
It does not read, send or clear an unsent composer draft.

Starting continuation shows pending feedback and disables repeat submission. Once the run starts, the action hides.
A failed start leaves an inline error and can be retried. The server also rejects duplicate/stale stop IDs and refuses
continuation while a turn, queued follow-up, approval or suspended question still needs attention. Explicitly
non-retryable failures and thread-lease loss do not offer direct continuation; resolve the cause and send a new message.
Nothing resumes merely because the status entry was displayed or the conversation was reopened.

## Persistence and older sessions

Lifecycle markers and stop history are stored in native thread metadata under `htpRunStatus`. Exporters that preserve
the complete stored thread, including portable session diagnostics, include these records without a separate status
file or reconstruction from model text.

A graceful runtime/controller shutdown records its known cause. A running marker left by an earlier process becomes
an interruption with an explicit unknown-cause fallback on reopening. The displayed timestamp says **Recorded**:
for an abrupt interruption, this can be the time it was detected rather than the exact time the process stopped.
Native stored error metadata and incomplete tool-only tails provide limited recovery for older sessions without
lifecycle markers. The UI does not invent a precise cause when those records lack one.

## Focused verification

```sh
npm run build:node
node --test --test-concurrency=1 test/run-status*.test.mjs
electron test/desktop-run-continuation.cjs
```

The runtime fixtures use isolated workspaces and the scripted model for real guard pauses, cancellation, restart,
metadata persistence, approval blocking and duplicate continuation rejection. The provider fixture replaces the provider
HTTP boundary with a loopback server, without paid model calls. The Electron fixture verifies the real connection,
status component and composer using fixture transport, including keyboard activation and preservation of an unsent draft.
