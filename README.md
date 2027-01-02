# Harness the Power

A desktop coding-agent harness built on [Mastra](https://mastra.ai) and Electron, with the look of the VS Code Agents
window. It runs an agent on a folder you open and reads the customization files you already use with GitHub Copilot,
Claude Code and Codex: `AGENTS.md`, skills, custom agents, hooks, MCP servers and language servers.

> **Status: working prototype.** Everything below is verified by automated tests against a scripted test model.
> A run in which a real model edits a repository remains to be verified. See [Known limits](#known-limits).

## What it does

- **Chat with an agent** that reads, edits and searches your folder, runs terminal commands, reports language-server
  diagnostics, loads skills, calls MCP tools and delegates to custom agents, which can delegate in turn.
- **Modes**: Agent (changes things), Ask (reads only), Plan (writes only the plan file, waits for your approval, then
  carries the plan out in Agent mode), plus the custom agents your files define.
- **Permissions**: by default reading and editing are allowed, and terminal commands and MCP tools wait for your
  approval. A permission picker in the prompt box changes that per session, and the Settings view sets the default.
- **Review changes**: a Changes panel with git status and diffs, and a Monaco editor with error markers, hover and
  go-to-definition from the language servers. The [Files Explorer](docs/file-explorer.md) supports trusted-user
  create, rename and delete actions, including through directory symlinks outside the workspace.
- **Integrated Browser tabs** for websites and local development previews, with navigation controls, retained page
  state, and isolated temporary browsing sessions. See [Browser tabs](docs/browser.md) for restrictions and shortcuts.
- **Persistent run-stop reasons** with an explicit Continue action for recoverable stops, without discarding an
  unsent prompt. See [Run stops and continuation](docs/run-stops.md).
- **Automations**: a prompt that runs on a schedule, each run being a turn of the agent in a session of its own.
- **Copilot-compatible configuration**, read from the folder and from your home directory (see below).
- **Hooks**: commands or HTTP endpoints that run when the agent calls a tool, when a turn starts or ends, around
  subagents and at the start and end of a session, in the format of Copilot's hooks.
- **Code mode** (off by default): the agent answers what needs several reads with one TypeScript program, in an
  interpreter that can reach nothing but the reading tools.

## Quick start

Requirements: Node.js 22.13 or newer, and a desktop session for the window.

```sh
npm install
npm start
```

`npm start` builds the app and opens it. Open a folder, pick a model, and trust the folder when it asks.

The `postinstall` step downloads the Electron binary. A package manager that skips install scripts leaves it out;
run `node node_modules/electron/install.js` once in that case.

On Linux, installing the terminal's native dependency requires Python 3, Make, and a C++ compiler.

### Standalone Linux build

On Linux, run `npm ci` and `npm run package:linux` to build an AppImage for the machine's architecture. The output
is `release/harness-the-power-<version>-<arch>.AppImage`. For example, on x86-64:

```sh
./release/harness-the-power-0.1.0-x86_64.AppImage
```

The AppImage bundles Electron, the terminal's native module, and the TypeScript language server. It runs without a
separate Node.js or Electron installation. Use an absolute path as an argument to open a workspace on launch.
The app uses the same user data folder as the development build.

### A model

The model picker lists what the harness can use. Its **selections** counter records accepted explicit concrete-model
choices, including draft choices and reselecting the active model. Session creation, default restoration, reasoning
changes, router resolution, and other automatic switches do not add selections. Creating a chat therefore does not
count its draft choice again. Existing saved totals are retained; older totals may include automatic switches and
cannot be reconstructed retroactively. This is a selection-frequency ranking, not a count of turns or model calls.

It needs one of these:

- **ChatGPT plan usage** in the desktop app. Open **Settings → Models → ChatGPT** and choose **Continue with ChatGPT**.
  Complete sign-in and grant plan usage in your browser, then select a `chatgpt/` model. Eligible requests use the
  selected account’s ChatGPT plan. The app encrypts saved credentials with Electron’s `safeStorage` and requires
  a working system keyring on Linux. This gateway supports streaming Responses API requests.
- **A provider key** saved under **Settings → Models → API keys** in the desktop app. Choose a provider and save its key
  using Electron’s encrypted storage. A saved key takes precedence for that provider and uses its published HTTPS
  endpoint. Removing it restores the application environment or app-level `.env` fallback. For a custom API endpoint, configure the key and
  endpoint in the environment or `.env`. Models are written as `provider/model`.
- **Ollama**, running locally at `OLLAMA_HOST` (default `http://127.0.0.1:11434`). Agent prompts with tools are long,
  so start the server with a larger context: `OLLAMA_CONTEXT_LENGTH=32768 ollama serve`.
- **No model at all**, to look around or to test: the scripted model answers from a directive in your message.

    ```sh
    HTP_MOCK_MODEL=1 npm start
    ```

    Try `List the files [mock:write]`, `[mock:command]`, `[mock:ask]` or `[mock:plan]`. With `HTP_MOCK_DUMP=1` the
    runtime log also shows every prompt the scripted model receives.

A new session starts on the model you picked last, else the one you used most, else a local Ollama model. A custom
agent whose file names a model runs on that model unless you explicitly select a model or router.

Under **Settings → Models → Chat titles**, choose a model to generate titles after the first completed turn.
By default, titles use the conversation model. The first-message snippet stays visible until a title is generated.
Renaming a chat preserves your title.

Chat also supports user-defined **Model Routers**: YAML profiles that select a concrete model and optional reasoning
effort for a session. See [Model routers](docs/model-routers.md) for configuration, classifier setup and fixed or automatic routing.

**Agent Router** is a mode that chooses an agent for the next message using the built-in mode and custom agent
descriptions. Set its decision model under **Settings → Models → Agent router classification**. The classifier
receives that message and the eligible names and descriptions. The conversation switches to the chosen agent
and keeps its selected model. Choose Agent Router again to route another message.

The **Reasoning** picker next to the model shows published effort levels for supported OpenAI, ChatGPT, Anthropic,
Gemini, GLM, DeepSeek, and OpenRouter models. For GLM, DeepSeek, and OpenRouter models with a published toggle,
the picker also offers **On** and **Off**. The setting is saved with the conversation for the selected model.
Choose **Default** to use the provider’s default behavior.

### Docker sandboxes

With a local Docker daemon running, open **Settings → Sandboxes** to create a profile. Choose a Linux image with
a shell and support for `sleep infinity`. You can add host bind mounts, environment variables, and optional memory,
CPU, and process limits. Environment values are stored in local app settings.

Under **Workspace assignment**, pick a workspace and a profile. The workspace is mounted read/write at
`/workspace`, which is reserved along with its descendants. Use a separate container path such as `/data` for an
additional mount. The assignment table lists the current workspace defaults. **Remove** restores local execution
for chats that inherit that workspace’s default.

In a workspace chat, the **Chat sandbox** picker offers **Workspace default**, **Local (host)**, and saved Docker
profiles. You can choose before the first message or change the choice when the chat is idle. The selection is
saved per chat and applies to agent shell commands, including those run by subagents. Workspace file tools still use
the host-mounted project (relative paths or `/workspace/...`), and the desktop terminal still uses the host.
The Docker `/workspace` namespace takes precedence over host paths of the same name. Container `/tmp` remains
command-only by default. Docker profiles with no conflicting custom mounts get a dedicated, container-owned `/htp-scratch`
tmpfs (64 MiB, non-executable, no device files or set-user-ID programs). If temporary directory access is enabled
when a sandbox instance is created, its default `TMPDIR` points there unless the profile supplies its own value
or enables the optional private `/tmp` volume.
Otherwise the existing image default is unchanged. Toggling the switch while a sandbox exists changes file-tool
permissions immediately, not the shell environment; use the explicit `/htp-scratch` path in that case. The `/htp-scratch` files vanish when the container stops or is destroyed,
and are shared only by chats that share the same sandbox. On Linux images with Node.js 22 or newer, enabling
temporary directory access makes ordinary scratch files available through the usual file tools (`view`, `write_file`,
`edit_file`, `find_files`, `search_content`, `file_info`, `mkdir`, `delete_path`). The helper rejects symlinks,
hardlinks, special files, noncanonical paths, and files larger than 4 MiB per operation. Copy/move of scratch files
requires sandbox commands; host language-server tools are unavailable for container-only scratch files. Conflicting
custom mounts (overlapping `/htp-scratch` or `/proc`) disable the scratch capability, not the profile's commands.
Native scratch operations are serialized per sandbox. Independent shell commands can still race with file tools;
they do not provide an atomic compare-and-swap against arbitrary concurrent shell modifications. An unrestricted
listing that exceeds the internal traversal limit fails instead of returning truncated results. Each helper process
has a 15-second execution deadline after spawn; startup and cleanup may take longer.
In a Docker profile, **Private /tmp volume** is an explicit opt-in for agents that use literal `/tmp` paths.
New sandbox instances receive an anonymous, Docker-managed local volume at `/tmp`; Docker copies the image's
existing contents into an empty volume. It is not a host bind mount, does not have the `/htp-scratch` RAM size or
no-execution restriction, and does not override image or profile `TMPDIR`. Files survive container stops but Docker
removes the anonymous volume when Harness destroys the container. An interrupted daemon or abnormal teardown may
leave Docker-managed volumes behind. The option cannot be combined with a bind mount at or under `/tmp` or `/proc`. Other overlapping actual mounts,
including nested image volumes, fail closed.
It retains the ordinary temporary-access switch and validates the actual Docker volume and mount identity before
native file operations, including per-descriptor mount IDs. Some Docker installations expose a volume with
incoming-only mount propagation. Shared/bidirectional roots and any nested or stacked mounts are rejected;
late incoming mounts cannot be used through a descriptor that belongs to another mount. Existing profiles keep their behavior; enabling or disabling this profile option requires a
new sandbox instance. `/htp-scratch` remains available as before. This does not expose arbitrary container paths.
No Docker scratch operation falls back to a host file. A failed mutation (for example, a recursive deletion
interrupted by an unsupported entry or a timeout) may be incomplete; check the sandbox state before retrying.
If the helper process cannot be confirmed terminated, recreate the sandbox before further scratch operations.
The language-server manager follows
the workspace's default sandbox, not individual chat overrides. It can discover host temporary projects when
Local is the default and the host temporary grant is enabled, but a Docker default keeps its host project view
restricted to the project and individually granted folders. A chat's Local override does not widen that shared
language-server view.

### External folders

In **Settings → Workspace & data → External folders**, select a workspace and add a folder by absolute path or with `~/`. Choose
**Read-only** to let agents open, list, and search files there, or **Read/write** to also allow in-place edits.
Grants apply to that workspace’s file tools, including its Telegram sessions. Removing a grant revokes the access it provides.

**Allow access to the system temporary directory** grants every workspace using local execution read/write access to
the host’s temp directory. The implicit host temp grant does not apply to Docker chats; the same switch enables only the dedicated scratch
mount there, independently of the host directory approval status. Changes apply to later operations immediately.
While this option is active
for local execution, a read-only or removed folder grant inside the temp directory still leaves that folder writable
under the global grant. Turn off the option to rely on individual folder grants again.

For project files, use the normal workspace tools `view`, `write_file`, and `edit_file` with workspace-relative paths,
even if the original input is an absolute path. For one-off access to a host file outside the current workspace,
give the agent its canonical absolute host path, not a container-only path. In a workspace chat, `read_external_file`,
`write_external_file`, and `edit_external_file` ask for confirmation in **Manual permissions**. Explicitly selecting
**Allow all** for that conversation also authorizes external host file operations without a separate confirmation.
Existing Allow All conversations keep asking until you select Allow all again. Selecting Manual revokes this
consent; choosing the Allow All default again in Settings applies only to future desktop conversations, not
existing chats or connector/automation-created conversations. Ask, Plan and Review offer the read tool.
Writes and edits still respect read-only folder grants unless the local-execution temporary-directory grant
covers the file. In Docker chats, normal file tools cannot use `/tmp` for host paths, even with an explicit grant;
use an external-file tool for the host operation allowed by your session's permissions.

### Agent memory

In Agent mode, the agent can save durable preferences and project decisions on its own. You can also ask it to
remember or forget a note. Agents consult saved notes when useful in new conversations in the same workspace.
Quick Chat has its own notes. Ask, Plan, and custom agents with the `read` alias can consult notes as permissions allow.
Telegram keeps a separate set of notes per user, bot and workspace. `/new` starts a fresh conversation and keeps
those notes. A Telegram conversation continued from the desktop still uses its original Telegram memory.

Open **Memories** in the sidebar to view, add, edit, or delete notes. Select an open workspace (or chats without a
workspace), then choose **Desktop** or an existing Telegram user/bot owner. **Refresh owners** discovers newly created
Telegram memories; owners remain available even after their original conversations are deleted. **Clear all** removes
all notes for only the selected workspace and owner after confirmation. Each scope holds up to 24 notes, with up to
500 characters per note. Keys start with a lowercase letter and contain up to 48 lowercase letters, digits, or hyphens.
Changes are persistent and visible on the agent’s next memory read; they do not change chat history. Never store secrets.

### System prompt

In **Settings → Agent → System prompt**, edit and save the base prompt used for new turns in desktop and Telegram
chats. Workspace instructions, custom-agent instructions, tool guidance, and the skills catalog are still added
automatically. Use **Restore default** to return to the built-in prompt.

### Git commit attribution

In **Settings → Agent → Git**, set **Commit co-author** to `Name <email>` to customize the agent’s
`Co-Authored-By` trailer. Clear the field to omit the trailer from the agent’s instructions.

### Context compaction

Long conversations are automatically summarized while their original messages remain in the transcript. In
**Settings → Compaction**, choose Observational Memory, Pi, or Codex and configure its summarizing model and token limits.
See [Compaction strategies](docs/compaction-strategies.md) for strategy settings, defaults, and retention behavior.
The working budget defaults to **Auto (model-aware)**, using the session and summarizing
models' available capacities. Choose **Custom budget** only when you want earlier compaction to reduce repeated input costs.
By default Observational Memory uses the session’s model, a 32,768-token fallback, and an 80% observation trigger
after reserving summary space. The runtime uses provider-specific limits from [models.dev](https://models.dev/) when available
and accounts for a smaller window allocated by Ollama. ChatGPT model IDs use the matching OpenAI catalog entry;
unknown models or an unavailable catalog use the configured fallback, not an assumed large context window. The
smallest of the session model’s and summarizer’s budgets, and an optional custom budget, controls automatic compaction. The conversation budget
leaves room for instructions, tools, earlier summaries, and replies, so the trigger is below the selected percentage
of the model’s advertised context window. Summaries preserve the active request, latest corrections, constraints,
progress, decisions, edits, validation outcomes, blockers, and concrete next actions for continuation.

For example, a custom 60,000-token budget with the default 80% trigger reserves 12,000 tokens for summaries and triggers observation at 38,400 message tokens,
leaving 9,600 tokens of headroom within the working budget. This targets roughly 50,400 retained tokens before observation,
balancing earlier summarization with room for task continuity. This is an opt-in cost-control setting; Auto has no fixed
60,000-token ceiling. Smaller provider input limits and summarizer windows still win.
This is a compaction trigger, not a hard cap on the full provider prompt: tool output, estimation differences, summaries,
and a failed summarization can exceed it. Setting changes apply to the next run and context refresh; stored history is preserved.

The fallback context window supplies the model limit used for compaction when no catalog limit is available. Ollama's
discovered allocation can lower that limit, but does not raise it: an uncatalogued model allocated 131,072 tokens
still uses the default 32,768-token fallback for compaction, even with a 64,000-token custom working budget. The context
indicator can separately report the larger discovered allocation. A model with a large catalog limit is not
constrained by the fallback; use a custom working budget to request earlier compaction. A larger custom budget
never raises a smaller effective model budget. With sufficiently large effective worker and summarizer budgets,
the default 80% trigger gives these examples:

| Custom working budget | Reserved observation budget | Message observation trigger |
| --------------------- | --------------------------- | --------------------------- |
| 32,000 tokens         | 6,400 tokens                | 20,480 tokens               |
| 64,000 tokens         | 12,800 tokens               | 40,960 tokens               |

The reserve is `min(16,000, floor(working budget / 5))`; the trigger is
`floor((working budget - reserve) * trigger percentage / 100)`. Smaller model budgets take precedence.
These are retained conversation estimates, excluding model instructions and tool schemas. This budget causes
summarization rather than pausing execution. The separate reported-token execution limit sums input and output
across model calls, including cached input; many calls with a bounded context can still consume a large total.
Earlier compaction reduces repeated history but adds Observer/Reflector calls, can replace a cached prefix, and can
lose details through summarization. Choose a budget with room for the task's evidence and validate both continuity
and total usage; a smaller number does not guarantee a cheaper or better run.

Auto uses the existing provider-independent observational-memory checkpoints. OpenAI-native encrypted compaction is
not enabled: it requires separate handling for provider/account changes, durable task and skill state, and manual compaction.

The summarizer omits retained skill snapshots and proof-backed instruction results from the current durable skill selection,
which is kept separately
for the worker. User facts, other state, failed or unverified skill reads, and skill-search results remain available
for summarization. Full skill instructions and original conversation history are preserved.

When a summary omits an exact requirement, correction, error, or validation result, the agent can use the native
read-only `recall` tool to page through original messages in the current thread. It starts with a small overview
and can request individual messages or parts at higher detail. Recall does not browse other threads or use vector
search. It is available in Build, Ask, Plan, and custom modes that allow `read` or `recall`; custom exclusions and
read permissions still apply. Historical validation results describe an earlier state and do not replace fresh checks.

Observation remains synchronous. Native regression fixtures exercise exact-evidence recovery after observation,
reflection and memory recreation, plus background observation with the same skill-projection hook. Background
observers preserve existing continuation hints rather than generating new ones, so buffering is not enabled by
this change. These scripted-model fixtures check integration and continuity mechanics; they do not establish
real-model summary accuracy or a preferred model/budget combination.

The chat shows compaction progress, completion, and failures. The **Retained context** indicator near the composer estimates
retained messages and summaries against the effective working budget; its tooltip also shows model capacity and a configured fallback
when the model's limit is unknown. This estimate excludes agent instructions, tool definitions, and in-flight changes.

Use **`/context`** (or click the indicator) to inspect retained context and copy its JSON. **`/context copy`** copies it
directly; **`/context save`** saves it as a JSON file. The snapshot contains current stored messages and compaction summaries.
When conversation tracing previously captured a model call, it also includes the last recorded request and tool definitions,
with a separate timestamp. That previous request is not a reconstruction of the next call; inspecting context never enables tracing.

### Per-model capabilities

In **Settings → Models**, edit `models.json`. Put overrides under `models`, keyed by the exact `provider/model` ID.
`contextWindowTokens` replaces the catalog context and input limits for compaction. A smaller live Ollama allocation
still takes precedence. `maxOutputTokens` sets the reply reserve. If it meets or exceeds the effective window, the
app uses its normal model-aware reserve. Omitted token fields use the catalog, live allocation, or fallback described above.

`reasoningEfforts` replaces the effort list for providers with supported reasoning controls. An empty list disables
those controls for the model. Unsupported providers are rejected when saving. `inputModalities` accepts `["text"]` or
`["text", "image"]`. Invalid edits leave the last valid overrides active.

### Selected file context

Use **Add → Attach files…** in the composer to choose UTF-8 text files or images anywhere on your device, including in Quick Chat.
The selected contents are attached to the next message. You can review and remove them before sending.
WebP, PNG, JPEG, and GIF images are sent as image input and require a model that supports the selected format.
Images are limited to 5 MiB per message.
Images are stored with the conversation and included in message history. When a later turn includes that history,
it sends those images to the model again.

Use **Add → Workspace files and folders** to capture workspace files and directories. Secure workspace collection
currently requires Linux with `/proc` mounted; other platforms report an explicit error rather
than using an unsafe path-based fallback. Traversal retains directory handles, refuses symlink components and
checks opened file types before bounded reads. Renaming a selected directory cannot redirect reads to a new
symlink target. The configured workspace root's ancestors and mount namespace remain trusted; hard-linked files
are treated as workspace files, not as a separate origin boundary.

Text attachments are limited to 100 files, 256 KiB per file, and 1 MiB of text per message. Workspace folder
collection scans up to 5,000 entries and 32 levels. It skips Git-ignored paths and common generated directories
and reports any excluded files.

## Configuration it reads

On Linux, the app profile is `~/.config/harness-the-power/`, or `$XDG_CONFIG_HOME/harness-the-power/` when set.
On first launch, the desktop app moves the old `Harness the Power` profile if the new directory is absent. If both
directories exist, it uses the new one and leaves the old profile intact.

In **Customizations**, choose **Global** or **Workspace**, then choose a file type under **New**. Global files go
into the app profile and can be created with no workspace open.

| Purpose          | Global, relative to the app profile              | Workspace creation path                            |
| ---------------- | ------------------------------------------------ | -------------------------------------------------- |
| Instructions     | `AGENTS.md`, `instructions/**/*.instructions.md` | `AGENTS.md`, `.htp/instructions/*.instructions.md` |
| Skills           | `skills/<name>/SKILL.md`                         | `.htp/skills/<name>/SKILL.md`                      |
| Custom agents    | `agents/*.agent.md`                              | `.htp/agents/*.agent.md`                           |
| MCP servers      | `mcp-config.json`                                | `.mcp.json`                                        |
| Language servers | `lsp-config.json`                                | `.htp/lsp.json`                                    |
| Hooks            | `hooks/*.json`                                   | `.htp/hooks/*.json`                                |

The compatible locations also apply. `$COPILOT_HOME` defaults to `~/.copilot`.

- **Skills** also come from `.github/skills`, `.claude/skills`, `.agents/skills`, `$COPILOT_HOME/skills`,
  `~/.claude/skills`, and `~/.agents/skills`. A workspace skill shadows a global skill of the same name.
- **Agents** use the first matching ID in `.htp/agents`, `.github/agents`, `.claude/agents`, `.agents/agents`,
  then the app profile's `agents`, `$COPILOT_HOME/agents`, and `~/.claude/agents`.
- **MCP** merges by name in this order, with later definitions winning: `$COPILOT_HOME/mcp-config.json`, the app
  profile's `mcp-config.json`, workspace `.mcp.json`, and `.vscode/mcp.json`.
- **Language servers** merge by name in this order, with later definitions winning: `$COPILOT_HOME/lsp-config.json`,
  the app profile's `lsp-config.json`, `.github/lsp.json`, and `.htp/lsp.json`.

Use the **Enabled** checkbox in **Customizations** to turn individual instructions, skills, agents, hooks, MCP
servers, and language servers off or back on. The app saves these choices in your profile and keeps the original
files. A global item's checkbox applies wherever that definition is used. Running turns finish with the settings
they started with. A chat whose selected agent is disabled switches to **Ask** on its next turn. System policy hooks
are managed by the system administrator.

In **Customizations → MCP servers**, choose **Sign in** when a remote server requests OAuth. Harness the Power opens
your browser and connects after you approve access. Servers such as Linear can register an OAuth client automatically.
If a server requires a registered client, set `oauthClientId` or `clientMetadataUrl` in its configuration.
OAuth credentials are saved in `mcp-oauth/` under the app data directory. Global servers share one sign-in across
workspaces. Servers configured inside a workspace use credentials for that workspace.
**Stop** disconnects an individual server for the current workspace or Quick Chat until you choose **Start** or
restart the app. A stopped server's tools are unavailable to new agent turns.

Connected servers that advertise the [MCP Skills extension](https://skills.extensions.modelcontextprotocol.io/)
can also provide skills. Their catalogs appear in **Customizations → Skills** as the servers connect.
Ask the agent to find or use a skill from a named server, or give it the server name
and the skill's `SKILL.md` URI. The agent discovers these through `mcp_skills_discover` and asks for approval
before loading instructions or reading supporting text. Reads verify the server's file manifest and keep the
server name attached to the content. Skills without a verifiable manifest are shown as unavailable.
Individual text reads are limited to 128 KiB. Remote skills use the workspace's normal tool permissions.

How instruction files apply:

- Workspace-wide instructions include `.github/copilot-instructions.md`, `.github/AGENTS.md`, and the first existing
  root file from `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and `.claude/CLAUDE.md`. Personal instructions are added first
  from `$COPILOT_HOME/copilot-instructions.md`, `$COPILOT_HOME/AGENTS.md`, `~/.claude/CLAUDE.md`, and the app profile.
- Path rules also come from `.github/instructions`, `$COPILOT_HOME/instructions`, `.claude/rules`, and
  `~/.claude/rules`.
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
- Choose **Review** in the composer or use `/review`. Provide a pull request or merge request link, paste the diff, or
  point Review to a readable patch file. In a workspace, Review can run commands to inspect a change and run tests.
  Commands follow the conversation's permission settings.
- A custom agent has the tools its file names, and none of the others.

Use **Tools** in the composer to turn individual tools off for the next message, including a queued follow-up.
The selection applies to that request across model providers and can only narrow the active agent’s tool set.

Tools a mode leaves out are shown greyed, after the ones it has. Each row says where the tool comes from, how
permissions treat it (reading, editing, running a command, an MCP tool), and whether the tool has an approval rule of
its own. The tab can list tools before a model is selected.

### Agents starting other agents

In Agent mode the main agent can delegate focused tasks and run independent assignments in parallel. It can choose
a configured custom agent, Explorer (`explore`) for read-only investigation, or Generic (`generic`) for
implementation and verification. Generic always starts in a fresh context. It uses workspace tools allowed by the
calling agent and preapproved by the session. Tools that need approval stay with the main agent.
The front matter of a custom agent file says which tools the agent has, and which agents it may start:

- `tools` absent or `*` gives every tool. A list gives only those it names: Copilot's aliases (`read`, `search`,
  `edit`, `execute`, `agent`, `todo`) or a tool's name. An empty list gives none. A name that matches nothing is
  ignored.
- `Agent(reviewer)` is the agent tool with a list of the agents it may start, by name or by id. An agent that is not
  on the list cannot be started from it. The list holds for a subagent as well, where Claude Code ignores it.
- `disallowed-tools` (or `disallowedTools`) takes tools away from those allowed, the agent tool included.

An agent that has the agent tool may start another agent from inside a subagent, so agents can work in layers. The
nesting stops three subagents below the main conversation: an agent at that depth is given no agent tool and does the
work itself. A subagent started this way is shown in the transcript like any other, and `subagentStart`, `subagentStop`
and the hooks of its file run inside it.

An agent with a list starts each subagent in a context of its own. It cannot fork the conversation into one, as an
agent without a list can: a fork runs the agent of the session again on a copy of the conversation, not an agent of
the list.

A delegation may specify `modelId` and `reasoningEffort`. The effort must be supported by the model that runs the
task. A fresh run without a model override uses the model from the agent file when available, or the session model.
A fork uses the parent model.

The skill tools (`skill`, `skill_read`, `skill_search`) are the one exception to a subagent's list: Mastra gives them
to every agent of a folder that has skills.

Successfully loaded guidance is retained in a thread-scoped snapshot of at most 32 complete sections and 64,000
section characters. When a loaded main skill is also eligible for the snapshot, retaining its reference reserves
space for the main instructions. A reference loaded independently does not activate its main skill. If an otherwise
eligible pair cannot fit, the reference stays out of the snapshot; its original tool result remains intact. These bounds apply to retained
guidance, not the entire model prompt, and do not truncate instructions or erase stored history.

Type `/` in the prompt box to invoke a skill or switch to a custom agent.

Add `handoffs` to a custom agent's YAML frontmatter to offer follow-up buttons after a completed response:

```yaml
handoffs:
    - label: Implement plan
      agent: agent
      prompt: Implement the plan above and run the relevant tests.
      send: false
```

A handoff switches agents in the same conversation. Use `agent` for the default Agent mode or the name or ID of
another available mode. The prompt goes into the composer by default. Set `send: true` to submit it on click.
An optional `model` can select an available model by ID or name. Omit it to keep the conversation's model selection.
If a target is unavailable, the source agent’s entry in **Customizations** identifies the handoff and its target.

For choices generated during a desktop chat, instruct the agent to call `request_agent_handoff` when its work is
complete. If the agent has a restricted `tools` list, include `request_agent_handoff` in that list.
The tool takes an optional `message` and one to five `handoffs`, each with a `label`, target `agent`, and
follow-up `prompt`. Use a custom agent's name or `agent` for the default Agent. An optional `model` accepts
a model ID or exact display name. After the turn finishes, the card shows what each choice will send.
Selecting a choice starts the follow-up in the same conversation. **Keep current agent** dismisses the offer.

### Code mode

Settings has a switch for Code mode, which is off by default. With it on the agent has one more tool,
`execute_typescript`, which is [Mastra's Code Mode](https://mastra.ai/docs/agents/code-mode): instead of calling the
reading tools one at a time, the agent writes a TypeScript program that calls them as `external_*` functions and
returns a single result. That saves round-trips, keeps large tool responses out of the context, and does arithmetic
in JavaScript instead of in the model.

The program runs in a QuickJS interpreter compiled to WebAssembly ([`@mastra/quickjs`](https://mastra.ai/reference/tools/quickjs-transport)),
in-process. The interpreter is a boundary of its own: the program has no file, network or process access, and can do
nothing beyond calling the tools it was given. Those are the reading tools the workspace provides, `view`,
`find_files`, `search_content`, `file_info`, `lsp_inspect` and `lsp_diagnostics`. So the tool counts as reading and
never waits for an approval, and nothing that writes or runs a command is given to it.

- Agent, Ask, Plan and Review modes have the tool. A custom agent has it when its file names `code` (or `execute_typescript`),
  or gives it every tool, and its programs can call only the reading tools the file allows. The same goes for a
  subagent.
- The hooks of a session run for a tool the program calls. A `preToolUse` hook that denies it fails the program, and
  the agent is told why.
- A program ends after 30 seconds, which is Mastra's default.
- Large program results have an 8,000-character model-facing preview. The complete result, including logs and errors, stays in conversation history. The agent can request 6,000-character pages by result ID and offset from the same thread, including after compaction; the full historical result is also available in the transcript and diagnostic export. Paging reuses serialized results in a controller-local LRU cache scoped to the thread and resource, or to a fresh memoryless subagent's own run. The cache retains at most 16 results and 4,194,304 UTF-16 characters (8 MiB of text); evicted or oversized results fall back to live messages or durable history, so those reads can repeat serialization. Return focused evidence instead of printing entire files.
- Oversized arrays and objects include a section index within that same preview budget: up to 16 returned members,
  with at most 2,400 characters of entries. Each entry gives an exact offset into the full JSON, its length, and a
  short excerpt, so later file results can be retrieved directly without repeating the batch. Offsets count UTF-16
  characters, not file bytes; a cached page can include following sections. The index describes only content the
  reading tools actually returned, so a truncated nested file read still needs its missing lines fetched separately.
- Cached paging reuses a structural/evidence index that is evicted with the scoped result. The text-cache bound
  excludes index metadata, which is bounded by retained text and the fetched-source catalog.
- The first delivery of hidden results from any supported Code Mode reader counts as new evidence for the repetition
  guard. Complete reader fragments and source-identifiable lines delivered by paging are also tracked, excluding
  content cut at either page boundary. Stored full results are distinguished from the bounded content already shown to the model; repeating
  visible evidence still counts as repetition.

The native workspace text tools (`view`, `search_content`, `execute_command`, `get_process_output`) use Mastra's 2,000-token preview limit (per stream for commands). Read additional file ranges or narrower searches as needed. Before potentially verbose commands, preserve necessary full output in an authorized workspace log file and inspect focused ranges rather than relying on a truncated command preview. Native media responses follow their separate size limits.

Switching Code mode on or off rebuilds the controllers. Rebuilds wait for active runs and pending questions or
permission prompts to settle. Finish or cancel that work before revoking workspace trust or changing its sandbox
assignment. Editing the sandbox profile list requires all folder workspaces to be idle because each controller can
use those profiles for individual chats, including in folders without a default assignment.

## Trusting a folder

Nothing a folder defines runs in the harness until you trust it:

- Its stdio MCP servers stay off. (Remote MCP servers from the folder are used: they run elsewhere.)
- Its language servers stay off. The bundled TypeScript server is always available.
- Its hooks do not run, nor do the hooks a custom agent of the folder declares.
- Its `.env` file is not loaded.

The sidebar shows a **Trust this workspace** prompt that lists what is waiting. A trusted folder's `.env` is read
only for that folder (regular files only, no symlinks): workspace MCP and language server configurations may expand its variables, command hooks
receive them, and local agent shells inherit only the existing allowed variable names. Existing application
environment values take precedence for hooks and shells. User-configured MCP and language servers expand only
global variables. A workspace cannot configure model credentials or modify the runtime process environment.
Only trust folders whose contents and ancestor directories you control. File identity checks reject detected
substitutions, but the cross-platform Node filesystem API does not provide a kernel-enforced directory-relative
open; these checks are not a sandbox against a hostile concurrent writer.
Set model keys in Settings, the shell environment, or the application's own `.env` files instead. If you previously
kept model keys in workspace folders, move them to one of these global sources. Trust is remembered; the workspace
menu has **Stop trusting this workspace**.

## Hooks

A hook is a shell command, an executable or an HTTP endpoint that runs at a fixed point of a session. The format is
that of the
[Copilot hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference), so the hooks you already
have run here too. Where they are read from:

| Source | Location                                                                                                                                                                                                     | Runs                                                |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Policy | `/etc/github-copilot/policy.d/*.json` (Linux, macOS), `%ProgramData%\GitHub\Copilot\policy.d\*.json` (Windows)                                                                                               | Always; no setting switches them off                |
| User   | `$COPILOT_HOME/hooks/*.json`, the app profile's `hooks/*.json`, and the `hooks` block of `$COPILOT_HOME/settings.json`                                                                                       | Always                                              |
| Folder | The `hooks` blocks of `.github/copilot/settings.json`, `.github/copilot/settings.local.json`, `.claude/settings.json` and `.claude/settings.local.json`, then `.github/hooks/*.json` and `.htp/hooks/*.json` | Once the folder is trusted                          |
| Agent  | `hooks:` in the front matter of a custom agent                                                                                                                                                               | While that agent is selected, or runs as a subagent |

A hook file is `{ "version": 1, "hooks": { <event>: [ ...entries ] } }`. The **Hooks** tab of the Customizations view
lists every hook with whether it runs, and what is wrong with a file that could not be read. The **New** menu makes a
hooks file from a template.

An open folder reads its hooks again before each message you send. A chat without a folder reads your hooks when the
app starts, so a hook you add while it runs reaches those chats after a restart.
Reordering equivalent fields of an enabled inline hook does not rebuild an idle workspace. Existing saved per-hook
disable preferences still identify the raw definition; after editing a disabled hook, including changing field order,
verify that its **Enabled** checkbox remains off before running another turn.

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
  `${VAR}` expanded. A hook runs with the application environment and the current trusted workspace's `.env` defaults, never another folder's defaults.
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

See [Contributing](CONTRIBUTING.md) for reproducible setup, CI check names and Linux desktop-test requirements.

```sh
npm run dev              # browser tab: runtime restarted on each successful build, renderer with hot reload
npm run dev -- --shell   # the Electron shell on the hot-reloading renderer instead
npm run dev -- --mock    # with the scripted model
npm test                 # unit tests and runtime integration tests; builds the runtime first
npm run build:ui && npm run test:desktop   # drives the real Electron window end to end
npm run typecheck && npm run lint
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

### Conversation tracing

Turn on **Settings → Workspace & data → Conversation tracing** before reproducing a conversation issue. New runs
save Mastra spans in the local `htp.db`, including model inputs and outputs, tool activity, and errors. The setting
takes effect without a restart. Turning it off stops tracing new runs and leaves previously recorded spans available.
Trace payloads can contain conversation text and private workspace data. Mastra applies its sensitive-field filter
and serialization limits. Per-step spans show a text preview of the input.

To inspect model inputs for a conversation, open the database read-only. Find its thread ID by title, then read
the model spans for that thread.

```sql
SELECT id, title FROM mastra_threads ORDER BY updatedAt DESC;

SELECT startedAt, traceId, spanType, input
FROM mastra_ai_spans
WHERE traceId IN (SELECT traceId FROM mastra_ai_spans WHERE threadId = '<thread ID>')
  AND spanType IN ('model_generation', 'model_step', 'model_inference')
ORDER BY startedAt;
```

## Keyboard shortcuts

| Keys                     | Action                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| `Ctrl+N`                 | New session                                                                                         |
| `Ctrl+O`                 | Open a folder                                                                                       |
| `Ctrl+,`                 | Settings                                                                                            |
| `Ctrl+B`, `Ctrl+Alt+B`   | Show or hide the side panel, the Changes and Files panel                                            |
| `Ctrl+S`                 | Save the open file                                                                                  |
| `Alt+Z`                  | Toggle word wrap in the editor                                                                      |
| `Ctrl+PgUp`              | Switch to the previous open tab, wrapping to the last tab                                           |
| `Ctrl+PgDn`              | Switch to the next open tab, wrapping to the conversation                                           |
| `` Ctrl+` ``             | Show or hide the terminal                                                                           |
| `Enter`, `Shift+Enter`   | Send or queue a follow-up, insert a new line                                                        |
| `Ctrl+Enter` / `⌘+Enter` | Interrupt the running turn and send a steering message                                              |
| `Esc`                    | Stop the agent of the conversation on screen. An open menu or the `/` commands take the key instead |
| `/`                      | Slash commands, skills, and agents in the prompt box                                                |
| `↑`, `↓`, `Tab`, `Esc`   | Move in an open menu; `Esc` closes it and returns to its button                                     |

### Conversation commands

Use `/goal <objective>` to start work toward a goal that stays attached to the conversation. The selected model also
evaluates progress. Use `/goal` to view the goal, `/goal edit` to revise it, and `/goal pause`, `/goal resume`, or
`/goal clear` to manage it. Automatic pursuit defaults to 12 goal evaluations per execution. A new execution pursuing
an active goal receives the configured allowance; an exhausted or stalled goal stays paused until explicitly resumed.
The displayed evaluation count and ceiling include earlier executions of that goal. A finished model response alone
does not complete a goal: the existing goal judge still decides whether the objective has been satisfied or requires
user input.

The runtime also watches execution for repeated tool arguments and results, repeated identical answers, and
planning-only steps. It warns with recovery guidance, then stops at the configured stagnation threshold (three
evidence steps by default). New tool evidence resets the counter; rephrasing a status report after tool use does not
erase repeated-work evidence. File reads compare returned, numbered lines, including actual reads inside Code Mode:
reordering batches, changing overlapping ranges, or rewording task lists does not manufacture progress. New lines
and changed file contents still count as fresh evidence. Fetched reads (including failures and post-hook replacements)
and content surfaced by a Code Mode program have separate histories, so exposing a previously hidden subset remains
progress. Bounded whole-read digests prevent repeated large batches from churning the line cache. Code Mode recommends
small ranges and fetching only missing lines after truncation.
Mixed batches also receive reuse guidance when a substantial portion of their visible read evidence was delivered
earlier, even when other results are new. Hidden fetched results do not trigger that guidance on first delivery.
For direct `view` calls, a later exact same-path text result can reference an earlier full result still present in
the current user segment, when that reference is shorter. Fresh reads and hooks still execute; changed content,
unknown formats, ambiguous call IDs, new user boundaries and missing references keep their full output. This
projection affects only the outbound prompt; stored history is preserved. With unique call IDs, appending new
results preserves the projected prefix. Overlapping ranges and Code Mode
results receive evidence-based reuse guidance rather than a filesystem cache or automatic omission of new lines.
Successful distinct file edits and new shell operations conservatively invalidate earlier verification evidence,
once per equivalent operation so alternating old commands cannot continually reset the guard. Live user updates
reset repetition evidence and replenish the step and token budgets. Rewriting an existing message does not reset them.
Process-output polling and unfinished tool calls
are exempt from the repetition heuristic. Calls are not cached or silently skipped; this is a conservative repetition
detector, not semantic proof of progress or a filesystem fingerprint cache. A repeated opaque command that changes
files but produces identical output may still look stagnant; obtain fresh evidence of those changes rather than
repeating it invisibly.
Configure these limits in **Settings → Agent → Execution limits**. They are persisted in the settings file and are
also available through `GET` / `PUT /htp/settings`:

| Setting key              | Default | Allowed whole-number range |
| ------------------------ | ------- | -------------------------- |
| `executionMaxSteps`      | 120     | 1–10,000                   |
| `executionMaxTokens`     | 500,000 | 1–100,000,000              |
| `executionStagnantSteps` | 3       | 1–1,000                    |
| `goalMaxRuns`            | 12      | 1–1,000                    |

Each execution snapshots its limits when it starts. Changing settings does not shorten, extend, or resume work already
running or paused. New executions use the new values. Each new user message (including a live update) replenishes
the step and token allowances using the execution's snapshotted limits. Automated continuation signals do not.
Steps and reported worker input/output tokens are checked between model calls, not while a tool is running.
Tokens are summed once per worker model call, including repeated and cached input context; this measures total
processed tokens, not unique conversation text or context-window occupancy.
The token setting is not an aggregate cost cap for goal judges or subagents. These limits do not automatically approve
anything. If an active goal stalls or exhausts an execution budget, its paused reason is saved; inspect the outstanding
work before using `/goal resume`. Progress guidance also applies when the system prompt is overridden.

Ordinary turns with newly updated native task lists also get one bounded completion review if the model stops
normally while tasks remain open. The review asks it to compare the latest user request with those planning claims,
continue remaining authorized work, or report a genuine blocker or scope change. It neither marks tasks complete
nor treats their status as proof, renews budgets, or forces an unlimited continuation loop. A later normal stop is
allowed after that one review. Completed/absent/stale task lists, cancellation, nonnormal finishes, subagents and
active goal checkpoints do not trigger it. Explicit goals keep their existing judge. This is a guard against an
unfinished current task plan, not a semantic proof that every user requirement has been satisfied.

#### Durable goal checkpoints

An active goal reuses Mastra's native `task_write`, `task_update`, `task_complete`, and `task_check` list for its criteria.
The harness does not maintain a second list of descriptions or statuses. Goal-scoped checkpoint metadata adds optional
flags, blocker/progress claims, and references to observed tool results. Native tasks are required by default; an agent's
optional flag cannot waive a requirement in the actual user request.

The `task_checkpoint` tool annotates an existing task by `taskId`. Its optional fields are `required`, `blocker`, `note`,
and `evidenceIds`. Use `null` to clear a blocker or note; an evidence array replaces that task's references. Runtime
checkpoint context supplies evidence IDs. Invented IDs, IDs from another goal, and subagent writes to the parent
checkpoint are rejected. Task-list and checkpoint tools themselves do not count as verification evidence.

Observed references contain the tool-call ID, message/run IDs when available, tool name, result digest, and outcome—not copied
command arguments or output. `returned` means only that a result was observed, not that a test passed or that the result
supports a particular task. Later observed edit/shell results set `laterMutationAttempt`; this is conservative and does
not prove that a file changed. Its absence does not establish unchanged inputs. External changes are not tracked.
Recheck relevance before reusing verification results.

A compact checkpoint is restored from thread state before each model step, independent of conversation compaction or
runtime restart. Stagnation warnings name the next unblocked required task and include relevant blocker/completion
claims. This is a planning aid, not dependency inference or permission to deliver incomplete mandatory work.
`/goal status` shows the next required task and blocker claims, and the existing goal API includes a `checkpoint` projection.
Pause and resume retain it. Starting, editing, or clearing a goal resets its checkpoint and the conversation's native
task list so stale criteria cannot become the new goal's work. Conversation history and workspace files are not deleted.
Changing a task's description invalidates that task's previous metadata and evidence associations.

Retention is bounded: 64 observed references, 64 task metadata entries, and eight references per task. Linked references
are retained ahead of unlinked ones; when all slots are linked, unlink old references before recording more. The API
projects up to 32 criteria; model context includes up to 12 concise criteria and eight recent observations. Notes and
blocker claims are limited to 600 characters each.

Task statuses, notes, blockers, and required flags remain agent claims. Even an entirely completed task list does not
complete the goal. The existing goal judge still evaluates the actual objective and available evidence; the checkpoint
never bypasses approvals, resumes a paused goal, or declares success itself.

#### Completion evidence inspection

The existing native goal judge receives a bounded `goal_completion_evidence` snapshot through its read-only inspection
tool. The snapshot is included in the tool description, so it is available even if the judge does not call the tool.
It resolves attached checkpoint references and recent unassigned observations against live or archived, same-thread tool
results using exact tool-call IDs, tool names, and result digests. New references carry message locators; older references
use a fallback window of at most 100 recent stored messages. Compaction or missing recordings can make evidence
unavailable; this is not an operation failure. Cross-thread, altered, and ambiguous recordings are not usable evidence.

The snapshot contains at most 12 criteria and 16 resolved references, omission counts, planning claims, historical
mutation-attempt signals, and bounded result excerpts. It distinguishes explicit reported failures and structured
`execute_command` exit codes from unclassified output. Arbitrary shell text—including text saying checks passed or
printing an exit code—is not parsed as a trustworthy status. A digest match or zero exit code does not certify that a
result is relevant, that tests passed, or that current inputs are unchanged. Failed commands can be intentional negative
tests; unavailable evidence does not automatically make a requirement fail. Text-only goals need no invented tool checks.

This stage informs the native judge; it is not a deterministic completion gate or an additional supervisor model.
The judge still decides against the actual user goal. It receives no shell, filesystem, network, or remote-artifact
inspection permissions from this tool. Any required live checks remain ordinary authorized worker operations. The tool
returns its prepared snapshot without additional reads or writes; result excerpts are not persisted in checkpoints.

Use `/daybreak` with a compatible OpenAI model such as GPT-6 Sol to toggle Daybreak Blue for that model in the current
conversation. The composer shows when it is on. OpenAI checks access for your signed-in account or API project.

| Command    | Action                                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/compact` | Summarize older context for future turns while preserving the transcript.                                                                                                                               |
| `/recap`   | Show a summary of the conversation without compacting it.                                                                                                                                               |
| `/copy`    | Copy the latest completed response, or select a code block or quote from it.                                                                                                                            |
| `/export`  | Copy or save the conversation as Markdown. Use `/export jsonl` for JSON Lines, `/export notes.jsonl` to suggest a filename, or [`/export debug`](docs/session-diagnostics.md) for portable diagnostics. |

JSON Lines exports contain one record per user or assistant text message, in conversation order. Each record contains
`role`, `content`, and `createdAt`.
When conversation tracing has recorded the model input, the export starts with the system messages from the first
recorded model call. Conversations without recorded model input export their transcript alone.

## Terminal

Press `` Ctrl+` `` to show or hide the terminal. Choose **Terminal → New Terminal** or use the terminal button beside
the editor tabs to open another shell. The terminal opens in the current workspace, or your home directory for a
quick chat. Each tab has its own shell. Switching tabs keeps it running and closing the tab ends the shell. Reloading
the window restores terminal tabs with fresh shells. Commands you type run locally with your user's permissions.

## Mergery tasks

Open **Settings → Mergery**, enter an agent pairing key, and verify the space and its readers. Enter a private space ID to connect there. VIP sign-in is available when required.

Choose a workspace, a model or router, and an agent mode for each pairing. Choose a built-in mode or an available custom agent from the selected open, trusted workspace. Quick Chat and Mergery Scratch offer global user agents. If a selected custom agent is removed, disabled, or shadowed by a local agent in Scratch, choose another agent explicitly; Mergery never falls back to a different mode. Mergery Scratch starts empty and is created on first use for each pairing and approved audience. Mergery turns cannot read or update desktop persistent memory. **Agent → Permissions** controls session tools. Each Mergery turn reapplies the pairing’s agent mode and model or router, along with the current Harness permission preset, to the linked session. The assignment prompt and private agent instructions are saved per pairing and supplied to the model. Global Mergery instructions apply to every pairing, exclusively during Mergery assignments.

Start listening to receive direct General mentions and thread assignments. Follow-ups reuse the Harness conversation for the same Mergery thread. General mentions share history with earlier mentions from the same sender on that pairing. History survives restart, and changes to the audience or assigned workspace, model, or mode start a separate conversation. Request approval and reply approval are separate settings. Auto-approval applies to new direct requests. Delegated and recovered requests require review. Harness verifies the audience before publishing. If the audience changes, choose **Check reader changes for all pairings** in Mergery settings and confirm the updated lists for the pairings you select. Use **Change pairing** when the saved key or agent identity has changed.

Open the linked Harness session to answer questions or approve tools. If a run ends without handing back a reply, use **Prepare a reply without rerunning** on the request card. Pending drafts and their session links survive restart when secure storage is available. If automatic publication fails, the draft remains available for manual review.

## Telegram tasks

In **Settings → Telegram**, enter a token from [BotFather](https://t.me/BotFather) and one or more numeric Telegram
user IDs separated by commas. To find an ID, have that user send the new bot a private message and inspect `message.from.id` with Telegram's
[getUpdates API](https://core.telegram.org/bots/api#getupdates) before enabling polling. Choose **Scratch Workspace**,
an open project workspace, or **Quick Chat**, select an agent or mode, then enable **Accept tasks from Telegram** and save.

The app creates Scratch Workspace under its data directory and opens it on demand, including after a restart.
Use an open workspace or Scratch Workspace to run commands in Agent or Review mode. For remote reviews, install and
authenticate the appropriate CLI on the machine running the app, for example [GitHub CLI](https://cli.github.com/manual/gh_auth_login)
or [GitLab CLI](https://docs.gitlab.com/cli/auth/login/).

Each allowed user has a separate conversation in the selected workspace and mode. Follow-ups keep their context
across restarts. Send `/new` or select it from the bot's command menu to start a fresh conversation. New Telegram
conversations use the permission preset in **Settings → Agent → New sessions** and share access to the selected workspace.

Send `/review` followed by a pull request or merge request link, a pasted diff, or a readable patch path to start a fresh session
in Review mode. Follow-up messages continue that review. Send `/new` to start a fresh conversation in the mode selected
in Telegram settings.

The bot acknowledges task messages and `/review` commands with 👀, or a reply if it cannot react. It posts an activity
update every two minutes while the agent is working.
It sends immediate notices when the agent needs approval or input, resumes work, or finishes. Periodic updates pause
while the agent is waiting for you.

For a pending tool request, the user who started the turn can choose **Approve once** or **Deny** in Telegram.
When the agent asks a question during a Telegram turn, use Telegram's **Reply** action on the question message.
Type an answer, enter a listed option number, or enter comma-separated numbers if the question allows multiple choices.
For a single, delivered ordinary choice question, sending just the option number(s) without **Reply** also works.
Use **Reply** for written answers, skill approval prompts, ambiguous questions, or unconfirmed delivery. Standalone numbers
without a pending question do not start a new task; add context to send a fresh request.
If Telegram does not confirm a question send, the app makes one additional send. If both copies arrive, reply to either one.
Use the desktop app for questions that exceed Telegram's message limit, other types of input, and pending questions or
approvals from an earlier app run. The integration uses the
[Telegram adapter documented by Mastra](https://mastra.ai/integrations/channels/telegram) in polling mode while
the app is running. Use a dedicated bot with no webhook or other polling client. If the bot stops responding,
use **Settings → Telegram → Refresh** to check whether polling failed. The app retries automatically and reports
when polling recovers. A conflict can mean another client is polling the same bot or a webhook was installed.
The token is stored separately
from the app's regular settings in the local profile, with owner-only permissions on Unix.

## Known limits

- **No real-model run yet.** The tests use the scripted model. Agent titles, for one, are only generated from a real
  conversation.
- **MCP sign-in** is tested with a local OAuth server. Live browser consent with Linear remains to be verified.
- **Hooks** are verified against the scripted model only. `powershell` command hooks have not been run, since only
  Linux has been tried.
- The folder is rescanned before each message, so a very large repository slows sending down.
- `npm audit` reports two low-severity advisories for the DOMPurify copy bundled inside Monaco 0.57. They concern
  options this app does not use; upgrading to Monaco 0.58 is the fix.
- There is no installer, and only Linux has been tried.
