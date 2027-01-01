# Contributing

## Code organization and readability

Prefer modules with one responsibility and named functions for distinct operations.
Keep composition roots focused on wiring rather than domain or transport logic.
Use blank lines between logical blocks (preparation, validation, execution, and
handling results), group related declarations, and explain invariants and
non-obvious decisions rather than restating individual statements. Prettier
preserves deliberate blank lines. ESLint enforces separation around multiline blocks, grouped imports,
returns and class methods; adjacent declarations and overloads remain grouped. Run `npm run lint`
to check these conventions.

File length is a signal to examine responsibilities, not a target that justifies
arbitrary splits. Preserve existing behavior and APIs during mechanical moves;
separate behavioral changes into reviewable commits with regression tests. Do
not reformat unrelated files as part of a feature change.

## Local validation

Use Node.js 24 LTS and install the committed dependency graph with `npm ci`. Linux installation needs Python 3,
Make and a C++ compiler for the terminal's native dependency. Run:

```sh
npm run typecheck
npm run build:node # ESLint resolves test imports from dist/
npm run lint
npm test
npm run build
npm run test:desktop
```

Desktop tests need Electron's Linux libraries and a display. On Ubuntu 24.04:

```sh
sudo apt-get update
sudo apt-get install --no-install-recommends -y \
    xvfb xauth libasound2t64 libatk-bridge2.0-0t64 libgtk-3-0t64 \
    libgbm1 libnss3 libxss1 libdrm2 libxkbcommon0
xvfb-run -a npm run test:desktop
```

If Electron reports an unusable sandbox on Ubuntu, configure its downloaded sandbox helper as the CI job does:

```sh
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

Tests use isolated temporary profiles/workspaces, local fixtures and the scripted model rather than personal
configuration or paid model calls. Do not add provider credentials, production data or a dependency on a developer's
running local services. Test helpers configure mock runtimes explicitly; avoid globally forcing model settings that
would change tests for unavailable/real-provider behavior. The subprocess runtime helper enables the fixture catalog
and installs a fetch guard before starting the runtime. The test scripts preload the SDK offline setting before
any imports, including when a developer has enabled Mastra development discovery. It permits loopback fixture servers and data URLs, and fails
the test on unexpected external fetch attempts even if the provider catches the error. The test catalog does not
register live Vireonix/ChatGPT discovery, Mastra default gateways, or fetch models.dev context limits; non-mock inference tests use local
provider endpoints. Tests of gateway-specific behavior supply their own HTTP mocks.

`build:node`, `dev:node`, and the development launcher apply a compatibility patch to the locked
`@mastra/memory` 1.45.0 before compiling or starting the runtime: native observation commits must
carry forward omitted continuation hints, including when a snapshot-only cycle skips the Observer. The patch
validates both shipped module formats before writing, is idempotent, and stops on an unknown version or layout.
When updating that dependency, verify `test/observation-skills-native.test.mjs` against the unpatched SDK before
removing the compatibility patch. Keeping this in the build also covers existing installations after a pull.

The same build and development entry points patch the locked `@mastra/core` 1.91.0 native `write_file`
receipt so it can use the filesystem's optional `resolveModelPath` method. Docker workspace labels must remain
reusable by later agent file tools; `resolveAbsolutePath` still returns the contained host path needed by LSP.
The patch validates both shipped module formats before writing, is idempotent, and rejects unknown versions or
layouts. When upgrading the SDK, verify the ESM and CommonJS write/view regression in
`test/workspace-filesystem.test.mjs` against the unpatched SDK before removing it.

A separate pinned workspace host-LSP patch lets the native inspection and
write/edit/AST-edit diagnostics consult Harness's selected sandbox binding.
The optional request-aware mapper is authoritative: no mapping must never
fall back to the host root. Ordinary SDK workspaces without the mapper retain
upstream behavior. When updating `@mastra/core`, verify both SDK module
formats in `test/sandbox-host-lsp-sdk.test.mjs` and the actual per-chat backend
policy regression in `test/sandbox-backend-runtime.test.mjs` before removing
the patch.

### Mastra SDK upgrades

When updating the locked `@mastra/core` or `@mastra/memory` versions, verify these rolling-compaction contracts
against the installed implementation before accepting the update:

- The native `message-history` processor is still discoverable and supports acknowledged incremental
  `persistMessages` calls. Check response identity rotation, transcript transforms, persistence overrides,
  and resave markers; a missing processor deliberately fails instead of silently losing persistence.
- `MessageList.cloneForPersistence`, response ownership and mutation/resave semantics still preserve sealed
  rows and allow failed writes to be retried. Do not infer change tracking from object identity alone.
  In the current SDK, `updateToolInvocation`, `updateMessageMetadataByToolCallId` and
  `addOutputErrorsToProviderToolCalls` can change an older response without a resave marker; verify that those
  changes and transcript overrides remain persisted before adopting marker-based caching.
- Internal summarizer runs keep distinct run identities. Verify `Mastra.__getRunTracingContext` and the SDK's
  `MASTRA_THREAD_ID_KEY` isolation pattern so tracing remains linked without waiting on the parent's thread lock.
- Native copy/clone ID maps, targeted message reads and rollback behavior still match checkpoint transfer.
- Token-estimator bookkeeping locations and entry shapes remain compatible with canonical checkpoint digests;
  meaningful attachment content and caller metadata must still invalidate edited history.

Run the rolling compaction, lifecycle, summary, copy, cache, persistence
(`test/rolling-compaction-persistence-review.test.mjs`) and controller fixtures, along with the native
observation fixture and full repository checks above. These tests exercise real SDK/storage/controller paths;
keep their assertions when adapting to an API change rather than disabling the affected compaction behavior.

## Pull request checks

The **CI** workflow runs for pull requests, pushes to `master`, and manual dispatches. Stable check names suitable for
branch protection are **Typecheck**, **Lint**, **Unit tests**, **Build** and **Desktop tests**. Desktop
checks build the application independently and run `npm run test:desktop` under Xvfb, separate from unit/runtime tests.
The **Native file operations (windows-latest)** and **Native file operations (macos-latest)** jobs build the runtime,
and run `node --test test/file-operations.test.mjs test/file-commands.test.mjs`. These cover real platform filesystem
behavior, including case-only renames and trusted directory-link traversal. Both native jobs also run
`node --expose-gc --test test/telemetry-deletion.test.mjs` so the fixtures can release libSQL handles at teardown.
The Linux unit suite runs the same cases, and the desktop suite exercises inline rename in the Files tree.

Validation uses read-only repository permissions, no supplied secrets, and checkout without persisted Git credentials.
It supports fork pull requests without `pull_request_target`. Actions are pinned to commit SHAs. Dependency downloads
are cached against `package-lock.json`; `node_modules` is recreated with `npm ci`. Superseded runs for the same PR are
cancelled. Individual validation jobs have 15-minute limits, unit/runtime tests 45 minutes and desktop tests 30 minutes.

Failed jobs upload command logs for seven days when available. Desktop diagnostics also include screenshots produced
by the startup/smoke fixtures. Download the corresponding artifact from the failed Actions run; logs and screenshots
are generated test data, not application profiles. Local `.ci-logs/` output is ignored by Git.

A red check is a failure, not permission to skip that validation. Keep proposed fixes separate from unrelated changes
and report existing failures accurately rather than weakening assertions or enabling `continue-on-error`.
