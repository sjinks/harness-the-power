# Modularization roadmap

Baseline: master `e469b99b09eef7248b1265bba688ad28e5c5e3d6`. This is an
incremental refactor of a working personal harness, not a rewrite. Preserve file
formats, IDs, workspace permissions, IPC/HTTP contracts and observable behavior.

## Findings and priorities

| Surface                                | Baseline lines | Primary problem                                                                           |
| -------------------------------------- | -------------: | ----------------------------------------------------------------------------------------- |
| `runtime/workspaces.ts`                |          3,097 | Registry, model catalog, trust, session dispatch and persistence share one class          |
| `runtime/rolling-compaction.ts`        |          1,571 | Persistence bookkeeping, token budget and native SDK lifecycle are interdependent         |
| `renderer/components/SettingsView.tsx` |          1,582 | Tabs, settings mutations and several unrelated panels share a component                   |
| `renderer/components/Transcript.tsx`   |          1,426 | Rendering, tool events, UI state and conversation interaction                             |
| `runtime/controller.ts`                |          1,389 | Agent/controller construction plus prompt and tool wiring                                 |
| `runtime/hook-events.ts`               |          1,356 | Many event projections and side effects                                                   |
| `renderer/state/controller.ts`         |          1,215 | Multiple renderer controller responsibilities                                             |
| `electron/mergery.ts`                  |          1,189 | Transport, pairing, persistence and job orchestration                                     |
| `runtime/a2a.ts`                       |          1,023 | Publication, caller authorization and protocol task lifecycle                             |
| `runtime/routes.ts`                    |            983 | Unrelated API groups in one route factory                                                 |
| `runtime/runtime.ts`                   |            592 | Composition root owns provider registration, HTTP policy, Mergery transport and lifecycle |

File size is a signal, not an acceptance criterion. Split by invariant ownership
and reason to change; don't introduce pass-through classes or split a coherent
algorithm solely to meet a line limit. Measure longest files and dependency
cycles after each stage. Avoid changing persistence or protocol contracts in
mechanical moves.

## Target boundaries and sequence

1. Extract integration-specific transport and provider composition from core
   bootstrap; keep explicit built-in registration. Start with Mergery and A2A.
2. Extract the Mergery client protocol, persistence and job orchestration;
   similarly separate A2A admin/public protocol, ledger and session adapter.
   The core must own workspace trust and authorization; integration code cannot
   grant itself additional file, model, command or session privileges.
3. Split workspace capabilities by registry/trust, model catalog/routing,
   session lifecycle and persistence. Preserve current single-writer and
   cancellation invariants. Introduce narrow interfaces at callers, not a
   generic service locator. Extract HTTP route groups by domain.
4. Split renderer settings panels, transcript and controller state by feature.
   Keep platform IPC bridges and public URL contracts stable.
5. Only then design and version the smallest real plugin registration API
   based on proven Mergery/A2A/provider seams. Don't add arbitrary module
   loading, installation or an extension marketplace before explicit trust,
   permission, lifecycle and compatibility decisions. Vireonix is a gateway
   provider; it should not require unrelated protocol or Electron capabilities.

## First-stage interface contract

This is an internal, build-time module boundary. Consumers are the runtime
composition root and Electron main process; external clients retain their
existing versioned-by-deployment HTTP and IPC wire contracts.

- Mergery reply: accepts the existing authenticated POST payload with existing
  validation, workspace/trust semantics, optional model/router and Scratch
  settings. Returns the existing newline-delimited run events; errors retain
  400 (invalid), 401 (unauthorized), 422 (unavailable model), 424 (Scratch
  failure), 503 (no default model), or stream error event. No automatic retry.
  Concurrent requests and conversation ownership are managed by the session
  runner. A second request may create a new run or be rejected as busy;
  transport is not idempotent. Workspace capability checks remain in the
  runtime, not the calling integration.
- Electron reply transport: accepts the existing reply callback arguments and
  current runtime state supplied by the host; resolves the final answer or
  rejects with the existing user-facing error. Preserves ordered progress and
  abort signal, bearer authentication, redirect rejection, and reader cleanup.
  It is not idempotent (a second request can start another run). The host
  provides runtime readiness; the adapter owns wire parsing, not job policy.
- A2A administration route group: registers the existing authenticated status,
  configuration, storage reset, publication and caller operations. The host
  owns the HTTP authorization boundary; the listener owns operation
  serialization, validation, storage and error semantics. Registration is
  side-effect-free and does not open a socket; its service getter is lazy
  because Mastra initializes routes before the listener exists. Status is a
  read, configure/reset/publish/unpublish/issue/revoke retain the listener's
  existing retry and mutation behavior; this group introduces no retries.
- Gateway composition: accepts the existing credential providers, saved model
  reasoning lookup and explicit mock/test-catalog switches. Creates the same
  ordered gateways and returns the Ollama and ChatGPT instances used by the
  host. No network request during composition; discovery and credential policy
  remain in the gateway implementations. Each call creates independent gateway
  instances, never a shared mutable global registry.

The runtime composition root explicitly selects built-in modules. No public
plugin API is promised yet. Unresolved decisions for a later versioned plugin
contract: enable/disable persistence, trust of installed modules, permissions,
ABI compatibility, unload and failure isolation. A2A deletion redaction must
stay fail-closed even if the listener isn't enabled; it is not safe to make
that callback an optional best-effort notification.

### Channel hooks

The controller depends on optional, narrowly scoped session hooks rather than
the Mergery module. The runtime explicitly supplies the built-in integration's
prompt lookup and background-exit notification. Exit notifications carry only
thread ID, PID and exit code, not command output or credentials. A missing hook
means no extra prompt or observer. A Mergery runtime instance owns its private
prompt, conversation reservation and background-job state; separate runtimes
cannot read or modify one another's state. Session cleanup releases the state as
before. This is not an authorization mechanism or a public plugin ABI.

The core still enforces the Mergery assignment's selected mode/model/router and
restores permission policy (not delegated to arbitrary extension callbacks).
A2A's mandatory deletion redaction remains synchronous and fail-closed.
