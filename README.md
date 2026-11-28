# Harness the Power

A desktop coding-agent harness built on [Mastra](https://mastra.ai) and Electron, with the look of the VS Code Agents
window. It runs an agent on a folder you open and reads the customization files you already use with GitHub Copilot,
Claude Code and Codex: `AGENTS.md`, skills, custom agents, MCP servers and language servers.

> **Status: working prototype.** Everything below is verified by automated tests against a scripted test model.
> Not verified yet: a run in which a real model edits a repository, and completing an OpenID sign-in for an MCP
> server in a browser. See [Known limits](#known-limits).

## What it does

- **Chat with an agent** that reads, edits and searches your folder, runs terminal commands, reports language-server
  diagnostics, loads skills, calls MCP tools and delegates to custom agents.
- **Modes**: Agent (changes things), Ask (reads only), Plan (writes only the plan file, waits for your approval, then
  carries the plan out in Agent mode), plus the custom agents your files define.
- **Permissions**: by default reading and editing are allowed, and terminal commands and MCP tools wait for your
  approval. A permission picker in the prompt box changes that per session, and the Settings view sets the default.
- **Review changes**: a Changes panel with git status and diffs, and a Monaco editor with error markers, hover and
  go-to-definition from the language servers.
- **Automations**: a prompt that runs on a schedule, each run being a turn of the agent in a session of its own.
- **Copilot-compatible configuration**, read from the folder and from your home directory (see below).

## Quick start

Requirements: Node.js 22.13 or newer, and a desktop session for the window.

```sh
npm install
npm start
```

`npm start` builds the app and opens it. Open a folder, pick a model, and trust the folder when it asks.

The `postinstall` step downloads the Electron binary. A package manager that skips install scripts leaves it out;
run `node node_modules/electron/install.js` once in that case.

### A model

The model picker lists what the harness can use. It needs one of these:

- **ChatGPT plan usage** in the desktop app. Open **Settings → Models → ChatGPT** and choose **Continue with ChatGPT**.
  Complete sign-in and grant plan usage in your browser, then select a `chatgpt/` model. Eligible requests use the
  selected account’s ChatGPT plan. The app encrypts saved credentials with Electron’s `safeStorage` and requires
  a working system keyring on Linux. This gateway supports streaming Responses API requests.
- **A provider key** in the environment, or in a `.env` file next to the app or in its data folder. Keys are named as
  the provider expects; the Settings view shows which providers were found and which variable each one wants.
  Models are written as `provider/model`.
- **Ollama**, running locally at `OLLAMA_HOST` (default `http://127.0.0.1:11434`). Agent prompts with tools are long,
  so start the server with a larger context: `OLLAMA_CONTEXT_LENGTH=32768 ollama serve`.
- **No model at all**, to look around or to test: the scripted model answers from a directive in your message.

    ```sh
    HTP_MOCK_MODEL=1 npm start
    ```

    Try `List the files [mock:write]`, `[mock:command]`, `[mock:ask]` or `[mock:plan]`. With `HTP_MOCK_DUMP=1` the
    runtime log also shows every prompt the scripted model receives.

A new session starts on the model you picked last, else the one you used most, else a local Ollama model. A custom
agent whose file names a model runs on that model.

The **Reasoning** picker next to the model shows supported effort levels for OpenAI, ChatGPT, and Anthropic models
with published levels. The effort is saved with the conversation for the selected model. Choose **Default** to use
the provider’s default effort.

### Context compaction

Long conversations are automatically summarized while their original messages remain in the transcript. In
**Settings → Context compaction**, choose a summarizing model, a fallback context window, and a trigger percentage.
By default the session’s model summarizes, the fallback is 32,768 tokens, and summarization starts at 80% of the
conversation budget. The runtime uses provider-specific limits from [models.dev](https://models.dev/) when available
and accounts for a smaller window allocated by Ollama. The conversation budget leaves room for instructions, tools,
earlier summaries, and replies.

## Configuration it reads

`$COPILOT_HOME` is `~/.copilot` unless the variable is set. When a folder and your home define a skill or an agent with
the same name, the folder's wins.

| Purpose          | In the folder                                                                                                                                                                      | In your home                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Instructions     | `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.claude/CLAUDE.md`, `.github/AGENTS.md`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `.claude/rules/*.md` | `$COPILOT_HOME/copilot-instructions.md`, `$COPILOT_HOME/instructions/*.instructions.md`, `$COPILOT_HOME/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.claude/rules/*.md` |
| Skills           | `.github/skills`, `.claude/skills`, `.agents/skills`                                                                                                                               | `$COPILOT_HOME/skills`, `~/.claude/skills`, `~/.agents/skills`                                                                                                    |
| Custom agents    | `.github/agents/*.agent.md`, `.claude/agents/*.md`                                                                                                                                 | `$COPILOT_HOME/agents`, `~/.claude/agents`                                                                                                                        |
| MCP servers      | `.mcp.json` (`mcpServers`), `.vscode/mcp.json` (`servers`)                                                                                                                         | `$COPILOT_HOME/mcp-config.json`                                                                                                                                   |
| Language servers | `.github/lsp.json`                                                                                                                                                                 | `$COPILOT_HOME/lsp-config.json`                                                                                                                                   |

How instruction files apply:

- `AGENTS.md` at the root, `copilot-instructions.md` and your personal instructions are part of every request.
- An `AGENTS.md`, `CLAUDE.md` or `CONTEXT.md` in a subfolder is added when the agent first works with a file there.
- A `.instructions.md` file with `applyTo` is added when the agent works with a file that matches the pattern.
- A `.instructions.md` file with only a `description` is listed for the agent, which reads it when a task matches.

The Customizations view shows every file that was found, how it applies, and anything wrong with it. Its **New**
menu makes a file from a template and opens it: an instruction file, `AGENTS.md`, a skill, a personal skill, a custom
agent, or the MCP and language server configs.

Type `/` in the prompt box to invoke a skill or switch to a custom agent.

## Trusting a folder

Nothing a folder defines runs in the harness until you trust it:

- Its stdio MCP servers stay off. (Remote MCP servers from the folder are used: they run elsewhere.)
- Its language servers stay off. The bundled TypeScript server is always available.
- Its `.env` file is not loaded.

The sidebar shows a **Trust this workspace** prompt that lists what is waiting. Trusting a folder makes its `.env`
part of the environment of that run, which is also how a folder can provide a model key. Variables that are already
set keep their values. Trust is remembered; the workspace menu has **Stop trusting this workspace**.

## Automations

An automation is a prompt with a schedule: a recurring one, or a single run at a chosen time. Each has a session of
its own, where every run is a turn of the agent, with the same tools and permissions as a conversation. Create them
from **Automations** in the sidebar, where you can also run one now, pause it or delete it.

Schedules are checked by the runtime of the app, so automations fire only while the app is running. A run that was
missed while it was closed is not replayed, and a run is skipped while the previous one is still going.

## Development

```sh
npm run dev              # browser tab: runtime restarted on each successful build, renderer with hot reload
npm run dev -- --shell   # the Electron shell on the hot-reloading renderer instead
npm run dev -- --mock    # with the scripted model
npm test                 # unit tests and runtime integration tests; builds the runtime first
npm run build:ui && npm run test:desktop   # drives the real Electron window end to end
npm run typecheck && npm run lint && npm run format:check
```

`npm run dev` keeps its data in `.htp/` inside the project, which is not committed. The desktop test draws no window,
uses a configuration folder of its own, and writes a few temporary files into the project, which it removes again.
`HTP_SMOKE_SHOTS=<folder>` makes it save a screenshot after each step.

### Layout

| Folder         | Contents                                                                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/runtime`  | The agent runtime: one Mastra `AgentController` per folder, the configuration readers, MCP servers, language servers, automations, and the HTTP routes under `/htp`. |
| `src/electron` | The window, the sandboxed preload bridge, and the process that hosts the runtime.                                                                                    |
| `src/renderer` | The interface: React with cybercore-css, Monaco, talking to the runtime with `@mastra/client-js`.                                                                    |
| `src/shared`   | Types shared by the two sides.                                                                                                                                       |
| `test`         | Unit tests, runtime integration tests, and the desktop test.                                                                                                         |

Mastra owns the agent loop, tools, sessions, permissions, memory, schedules and model routing. The harness supplies
the configuration, the permission presets and the interface.

### How it runs

The runtime is a separate process that serves HTTP on `127.0.0.1` with a token that changes on every launch. The
window is a sandboxed renderer that may only talk to that address. The editor part of Monaco is served from the app's
own origin.

One `AgentController` serves each open folder and is rebuilt when its configuration files change, after the current
turn ends. Chat without a folder uses a controller of its own with your personal configuration only.

### Environment variables

| Variable                | Effect                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COPILOT_HOME`          | Where the personal configuration is read from. Default `~/.copilot`.                                                                               |
| `OLLAMA_HOST`           | Address of the Ollama server. Default `http://127.0.0.1:11434`.                                                                                    |
| `HTP_MOCK_MODEL`        | `1` adds the scripted model.                                                                                                                       |
| `HTP_MOCK_DUMP`         | `1` writes every prompt the scripted model receives to the log.                                                                                    |
| `HTP_OFFSCREEN`         | `1` renders the window off screen instead of showing it. Used by the desktop test.                                                                 |
| `HTP_DATA_DIR`          | Data folder: database, settings, logs. Default is Electron's user-data folder, `Harness the Power` under the config folder (`~/.config` on Linux). |
| `HTP_LOG_LEVEL`         | `debug`, `info` (default) or `warn`.                                                                                                               |
| `HTP_TOKEN`, `HTP_PORT` | Token and port of the runtime when it is run by hand. Default token `dev-token`, random port.                                                      |
| `HTP_RENDERER_URL`      | Address of the Vite dev server. The shell loads the renderer from there instead of the built files.                                                |

The runtime reads `.env` files from the app folder and from the data folder. The data folder holds the conversations
(`htp.db`), `settings.json`, the runtime log and the stored model usage. Its name comes from `productName` in
`package.json`: renaming the product gives the app a new, empty data folder.

## Keyboard shortcuts

| Keys                   | Action                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `Ctrl+N`               | New session                                                                                         |
| `Ctrl+O`               | Open a folder                                                                                       |
| `Ctrl+,`               | Settings                                                                                            |
| `Ctrl+B`, `Ctrl+Alt+B` | Show or hide the side panel, the Changes and Files panel                                            |
| `Ctrl+S`               | Save the open file                                                                                  |
| `Enter`, `Shift+Enter` | Send, insert a new line                                                                             |
| `Esc`                  | Stop the agent of the conversation on screen. An open menu or the `/` commands take the key instead |
| `/`                    | Skills and agents in the prompt box                                                                 |
| `↑`, `↓`, `Tab`, `Esc` | Move in an open menu; `Esc` closes it and returns to its button                                     |

## Known limits

- **No real-model run yet.** The tests use the scripted model. Agent titles, for one, are only generated from a real
  conversation.
- **MCP sign-in** is implemented with the OAuth flow of Mastra's MCP client, but no test completes it in a browser.
- **Steering and the follow-up queue** are wired to the session API and not covered by a test.
- The folder is rescanned before each message, so a very large repository slows sending down.
- `npm audit` reports two low-severity advisories for the DOMPurify copy bundled inside Monaco 0.57. They concern
  options this app does not use; upgrading to Monaco 0.58 is the fix.
- There is no installer, and only Linux has been tried.
