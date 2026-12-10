# Contributing

## Local validation

Use Node.js 24 LTS and install the committed dependency graph with `npm ci`. Linux installation needs Python 3,
Make and a C++ compiler for the terminal's native dependency. Run:

```sh
npm run typecheck
npm run build:node # ESLint resolves test imports from dist/
npm run lint
npm run format:check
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
would change tests for unavailable/real-provider behavior.

`build:node`, `dev:node`, and the development launcher apply a compatibility patch to the locked
`@mastra/memory` 1.44.0 before compiling or starting the runtime: native observation commits must
carry forward omitted continuation hints, including when a snapshot-only cycle skips the Observer. The patch
validates both shipped module formats before writing, is idempotent, and stops on an unknown version or layout.
When updating that dependency, verify `test/observation-skills-native.test.mjs` against the unpatched SDK before
removing the compatibility patch. Keeping this in the build also covers existing installations after a pull.

## Pull request checks

The **CI** workflow runs for pull requests, pushes to `master`, and manual dispatches. Stable check names suitable for
branch protection are **Typecheck**, **Lint**, **Formatting**, **Unit tests**, **Build** and **Desktop tests**. Desktop
checks build the application independently and run `npm run test:desktop` under Xvfb, separate from unit/runtime tests.
The **Native file operations (windows-latest)** and **Native file operations (macos-latest)** jobs build the runtime,
run `node --test test/file-operations.test.mjs test/file-commands.test.mjs test/native-rename-launcher.test.mjs`, and
exercise the native rename binding inside Electron through `node test/desktop-native-rename.mjs`. The launcher removes
its temporary profile after Electron exits, when Chromium no longer holds profile files open. These cover
real platform filesystem behavior, including case-only renames and trusted directory-link traversal; Linux runs the
same cases as part of the unit and desktop suites.

Validation uses read-only repository permissions, no supplied secrets, and checkout without persisted Git credentials.
It supports fork pull requests without `pull_request_target`. Actions are pinned to commit SHAs. Dependency downloads
are cached against `package-lock.json`; `node_modules` is recreated with `npm ci`. Superseded runs for the same PR are
cancelled. Individual validation jobs have 15-minute limits, unit/runtime tests 45 minutes and desktop tests 30 minutes.

Failed jobs upload command logs for seven days when available. Desktop diagnostics also include screenshots produced
by the startup/smoke fixtures. Download the corresponding artifact from the failed Actions run; logs and screenshots
are generated test data, not application profiles. Local `.ci-logs/` output is ignored by Git.

A red check is a failure, not permission to skip that validation. Keep proposed fixes separate from unrelated changes
and report existing failures accurately rather than weakening assertions or enabling `continue-on-error`.
