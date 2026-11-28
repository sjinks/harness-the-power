# Harness the Power

A desktop coding-agent harness built on [Mastra](https://mastra.ai) and Electron, with the look of the VS Code Agents
window. It runs an agent on a folder you open and reads the customization files you already use with GitHub Copilot,
Claude Code and Codex: `AGENTS.md`, skills, custom agents, hooks, MCP servers and language servers.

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
- **Hooks**: commands or HTTP endpoints that run when the agent calls a tool, when a turn starts or ends, around
  subagents and at the start and end of a session, in the format of Copilot's hooks.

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
| Hooks            | `.github/hooks/*.json`, and the `hooks` block of `.github/copilot/settings.json`, `settings.local.json`, `.claude/settings.json`, `.claude/settings.local.json`                    | `$COPILOT_HOME/hooks/*.json`, and the `hooks` block of `$COPILOT_HOME/settings.json`                                                                              |

How instruction files apply:

- `AGENTS.md` at the root, `copilot-instructions.md` and your personal instructions are part of every request.
- An `AGENTS.md`, `CLAUDE.md` or `CONTEXT.md` in a subfolder is added when the agent first works with a file there.
- A `.instructions.md` file with `applyTo` is added when the agent works with a file that matches the pattern.
- A `.instructions.md` file with only a `description` is listed for the agent, which reads it when a task matches.

A language server entry names a `command` with `args`, and `fileExtensions` for the files it handles. In a folder's
own config, name the server where the project installed it, as the New menu's template does:

```json
{
    "lspServers": {
        "typescript": {
            "command": "${workspaceFolder}/node_modules/.bin/typescript-language-server",
            "args": ["--stdio"],
            "fileExtensions": { ".ts": "typescript", ".tsx": "typescriptreact", ".js": "javascript" }
        }
    }
}
```

A bare `typescript-language-server` works only when that command is on the `PATH` of the process that started the
app, which is so from a shell and rarely so from a desktop launcher; the server then fails to start. The bundled
TypeScript server needs no entry.

The Customizations view shows every file that was found, how it applies, and anything wrong with it. Its **New**
menu makes a file from a template and opens it: an instruction file, `AGENTS.md`, a skill, a personal skill, a custom
agent, a hooks file, or the MCP and language server configs.

The **Tools** tab of the same view lists the tools the agent can be given, with a filter for the mode or custom agent.
The list is asked of the agent itself, so it stays right when a tool is added, and it is what a run in that mode is
offered:

- Agent mode has everything: the tools that read and change the folder, run commands and query language servers; the
  skill tools; `ask_user`, `submit_plan`, the task tools and `subagent`; the tools of the MCP servers.
- Ask mode has the reading tools only. Plan mode adds the plan file, `submit_plan` and the task tools.
- A custom agent has the tools its file names, and none of the others.

Tools a mode leaves out are shown greyed, after the ones it has. Each row says where the tool comes from, how
permissions treat it (reading, editing, running a command, an MCP tool), and whether the tool has an approval rule of
its own. Assembling the tools needs a model, so until one is picked the tab says so instead of listing.

Type `/` in the prompt box to invoke a skill or switch to a custom agent.

## Trusting a folder

Nothing a folder defines runs in the harness until you trust it:

- Its stdio MCP servers stay off. (Remote MCP servers from the folder are used: they run elsewhere.)
- Its language servers stay off. The bundled TypeScript server is always available.
- Its hooks do not run, nor do the hooks a custom agent of the folder declares.
- Its `.env` file is not loaded.

The sidebar shows a **Trust this workspace** prompt that lists what is waiting. Trusting a folder makes its `.env`
part of the environment of that run, which is also how a folder can provide a model key. Variables that are already
set keep their values. Trust is remembered; the workspace menu has **Stop trusting this workspace**.

## Hooks

A hook is a shell command, an executable or an HTTP endpoint that runs at a fixed point of a session. The format is
that of the
[Copilot hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference), so the hooks you already
have run here too. Where they are read from:

| Source | Location                                                                                                                                                                           | Runs                                                |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Policy | `/etc/github-copilot/policy.d/*.json` (Linux, macOS), `%ProgramData%\GitHub\Copilot\policy.d\*.json` (Windows)                                                                     | Always; no setting switches them off                |
| User   | `$COPILOT_HOME/hooks/*.json`, and the `hooks` block of `$COPILOT_HOME/settings.json`                                                                                               | Always                                              |
| Folder | `.github/hooks/*.json`, and the `hooks` block of `.github/copilot/settings.json`, `.github/copilot/settings.local.json`, `.claude/settings.json` and `.claude/settings.local.json` | Once the folder is trusted                          |
| Agent  | `hooks:` in the front matter of a custom agent                                                                                                                                     | While that agent is selected, or runs as a subagent |

A hook file is `{ "version": 1, "hooks": { <event>: [ ...entries ] } }`. The **Hooks** tab of the Customizations view
lists every hook with whether it runs, and what is wrong with a file that could not be read. The **New** menu makes a
hooks file from a template.

An open folder reads its hooks again before each message you send. A chat without a folder reads your hooks when the
app starts, so a hook you add while it runs reaches those chats after a restart.

```json
{
    "version": 1,
    "hooks": {
        "preToolUse": [
            {
                "matcher": "edit|create",
                "command": "scripts/check-edit.sh",
                "timeoutSec": 10
            },
            {
                "type": "http",
                "url": "https://hooks.example.com/policy",
                "headers": { "X-Source": "harness-the-power" }
            }
        ],
        "postToolUse": [{ "matcher": "edit|create", "command": "scripts/format-changed.sh" }],
        "sessionStart": [{ "command": "echo '{\"additionalContext\": \"Keep answers short.\"}'" }]
    }
}
```

### Events

| Event                   | Fires                                                          | A hook can                                                                                               |
| ----------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `sessionStart`          | A session is created, or one from an earlier run is used again | Add context to the conversation (`additionalContext`). A `prompt` hook sends its text as if you typed it |
| `sessionEnd`            | A session is deleted, or the app closes                        | Nothing: it is told why (`reason`)                                                                       |
| `userPromptSubmitted`   | You send a message                                             | Nothing: command and HTTP hooks cannot change a prompt                                                   |
| `userPromptTransformed` | Before the model receives a new message of yours               | Replace what the model receives (`modifiedTransformedPrompt`); the conversation keeps what you wrote     |
| `preToolUse`            | Before a tool call                                             | `permissionDecision`: `allow`, `deny` (with a reason) or `ask`; replace the arguments (`modifiedArgs`)   |
| `permissionRequest`     | Before you would be asked to approve a call                    | `behavior`: `allow` or `deny`; `deny` with `interrupt` stops the agent                                   |
| `postToolUse`           | A tool call succeeded                                          | Replace its result (`modifiedResult`) or add to it (`additionalContext`)                                 |
| `postToolUseFailure`    | A tool call failed                                             | Add guidance to the failure the model sees (`additionalContext`)                                         |
| `agentStop`             | A turn of the agent ended                                      | `decision: block` with a `reason` starts another turn; after 8 in a row the turn ends anyway             |
| `subagentStart`         | A subagent is about to run                                     | Add context in front of its task (`additionalContext`)                                                   |
| `subagentStop`          | A subagent finished                                            | `block` with a `reason` continues it; `modifiedResponse` rewrites the answer the agent receives          |
| `notification`          | The agent waits for your approval, or asks you a question      | Send context back as a message (`additionalContext`)                                                     |
| `errorOccurred`         | A tool call or the model call failed                           | Nothing: it is told about the error                                                                      |

### What a hook receives and answers

The input is JSON on stdin (for an HTTP hook, the body of a POST) and the answer is a JSON object on stdout (for an
HTTP hook, the body of the response). Spell an event in camelCase, `preToolUse`, for camelCase fields and a
millisecond timestamp; spell it the VS Code way, `PreToolUse`, for snake_case fields, an ISO timestamp and a
`hook_event_name`.

- **Command hooks** run through `bash` (or `powershell` on Windows); `command` is the fallback and `windows`, `linux`
  and `osx` name a platform. `exec` with `args` runs an executable without a shell. `cwd` and `env` are applied, with
  `${VAR}` expanded. A hook runs with the environment of the harness, which includes the keys its `.env` files hold.
- **Exit codes**: `0` is the answer. `2` denies a `preToolUse` or `permissionRequest` call, and is the guidance of a
  `postToolUseFailure` hook; elsewhere it is a warning. Any other exit denies a `preToolUse` call ("fails closed");
  elsewhere it is logged and skipped. A hook that exceeds `timeoutSec` (30 by default) is killed and counts as no
  answer, everywhere.
- **HTTP hooks** need `https`. Plain `http` reaches `localhost` only, only with `COPILOT_HOOK_ALLOW_LOCALHOST=1`, and
  never for `preToolUse` or `permissionRequest`. `allowedEnvVars` names the variables that may be expanded in header
  values; with it, the address has to be `https`. A request that fails counts as no answer.
- **Output** that is not one JSON object counts as no output. Lines of `{"type": "progress", "message": "..."}` are
  shown in the log and left out of the output.
- **Matchers** are regular expressions that have to fit the whole name. Tools are named as Copilot names them:
  `view`, `create` (write_file), `edit` (edit_file, ast_edit, apply_patch, delete_path, mkdir), `bash`
  (execute_command and the other process tools), `grep`, `glob`, `ask_user`, `task` (subagent), `update_todo`; other
  tools keep the name they have here, such as an MCP tool's. A hook written the VS Code way for `PreToolUse` or
  `PermissionRequest` uses Claude Code's matcher rules and tool names (`Bash`, `Read`, `Write`, `Edit`, `Grep`,
  `Glob`, `AskUserQuestion`, `Agent`), as does a `.claude/settings.json`, whose hooks it also groups by matcher.

### Differences from Copilot CLI

- `preCompact` never fires: the harness does not compact the context of a conversation.
- `notification` fires for a permission prompt and for a question of the agent, not for background shells or agents,
  which the harness does not have.
- `transcriptPath` is a JSON Lines file in `transcripts/` of the data folder, written before each hook that takes it:
  one message per line as `{ "type": "user" | "assistant", "message": { "role", "content" } }`, with a tool result on
  the line after its call.
- The reason of a blocking `agentStop` hook, and the context a `notification` hook returns, go into the conversation
  as a message of its own, as if you had typed it.
- A subagent continued by `subagentStop` starts again with its first task, its previous answer and the reason. Nobody
  is asked to approve what a subagent does, so inside a subagent a hook can only allow, deny or rewrite a call.
- Hooks of plugins, the Windows registry as a policy source, and the managed restrictions of Copilot (`strictPluginOnlyCustomization`,
  `allowManagedHooksOnly`) are not read.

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

| Folder         | Contents                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/runtime`  | The agent runtime: one Mastra `AgentController` per folder, the configuration readers, hooks, MCP servers, language servers, automations, and the HTTP routes under `/htp`. |
| `src/electron` | The window, the sandboxed preload bridge, and the process that hosts the runtime.                                                                                           |
| `src/renderer` | The interface: React with cybercore-css, Monaco, talking to the runtime with `@mastra/client-js`.                                                                           |
| `src/shared`   | Types shared by the two sides.                                                                                                                                              |
| `test`         | Unit tests, runtime integration tests, and the desktop test.                                                                                                                |

Mastra owns the agent loop, tools, sessions, permissions, memory, schedules and model routing. The harness supplies
the configuration, the permission presets and the interface.

### How it runs

The runtime is a separate process that serves HTTP on `127.0.0.1` with a token that changes on every launch. The
window is a sandboxed renderer that may only talk to that address. The editor part of Monaco is served from the app's
own origin.

One `AgentController` serves each open folder and is rebuilt when its configuration files change, after the current
turn ends. Chat without a folder uses a controller of its own with your personal configuration only.

### Environment variables

| Variable                       | Effect                                                                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COPILOT_HOME`                 | Where the personal configuration is read from. Default `~/.copilot`.                                                                               |
| `OLLAMA_HOST`                  | Address of the Ollama server. Default `http://127.0.0.1:11434`.                                                                                    |
| `COPILOT_HOOK_ALLOW_LOCALHOST` | `1` lets an HTTP hook call `localhost` over plain `http`, as in Copilot.                                                                           |
| `HTP_MOCK_MODEL`               | `1` adds the scripted model.                                                                                                                       |
| `HTP_MOCK_DUMP`                | `1` writes every prompt the scripted model receives to the log.                                                                                    |
| `HTP_OFFSCREEN`                | `1` renders the window off screen instead of showing it. Used by the desktop test.                                                                 |
| `HTP_DATA_DIR`                 | Data folder: database, settings, logs. Default is Electron's user-data folder, `Harness the Power` under the config folder (`~/.config` on Linux). |
| `HTP_LOG_LEVEL`                | `debug`, `info` (default) or `warn`.                                                                                                               |
| `HTP_TOKEN`, `HTP_PORT`        | Token and port of the runtime when it is run by hand. Default token `dev-token`, random port.                                                      |
| `HTP_RENDERER_URL`             | Address of the Vite dev server. The shell loads the renderer from there instead of the built files.                                                |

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
- **Hooks** are verified against the scripted model only. `powershell` command hooks have not been run, since only
  Linux has been tried.
- The folder is rescanned before each message, so a very large repository slows sending down.
- `npm audit` reports two low-severity advisories for the DOMPurify copy bundled inside Monaco 0.57. They concern
  options this app does not use; upgrading to Monaco 0.58 is the fix.
- There is no installer, and only Linux has been tried.
