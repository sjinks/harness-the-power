# Plugin contribution design (proposal)

The goal is to make extensions such as Software Factory possible without
giving each extension its own agent runtime, permission system, or copy of the
application UI. Start with built-in modules. This document proposes the
boundaries and user experience; it is not a published plugin ABI.

## Extension contributions

A plugin may provide one or more of the following capabilities. Each
contribution has a stable, namespaced ID and is registered explicitly by the
host. The host rejects duplicate IDs instead of letting registration order
silently override built-ins.

| Contribution       | Responsibility                                                                        | Example                             |
| ------------------ | ------------------------------------------------------------------------------------- | ----------------------------------- |
| Model gateway      | Discover models, resolve credentials and supply the model adapter                     | Vireonix, Ollama                    |
| Connector          | Connect a service and translate its events or requests into host operations           | Telegram, Mergery, GitHub, A2A      |
| Tool provider      | Expose typed operations under the host's tool-approval policy                         | Issue tracker, artifact storage     |
| Settings page      | Define validated configuration and status; credentials are separate secure references | Connector account, factory policies |
| Slash command      | Supply a command label, arguments and action descriptor                               | `/factory`, `/factory:review`       |
| Workflow           | Describe an executable template, required inputs, capabilities and steps              | Implement issue, review PR          |
| Workspace provider | Supply workspace operations behind a host-owned resource identity                     | Local Git folder, remote checkout   |
| Sandbox provider   | Provision and dispose of an isolated execution environment                            | Docker, remote runner               |

Event triggers (connector events or schedules) and typed artifact views
(diffs, test reports, PR status, links) are valuable later contributions.
Start by letting workflows refer to the existing scheduler and host-rendered
artifact kinds; add dedicated extension points only when the factory needs them.

Do not create all eight extension interfaces now. Begin with the existing
Mastra gateway interface and connector seams, then derive the next interface
from a real contribution. Preserve current model IDs, session IDs,
workspace permissions, storage and HTTP/IPC contracts.

### Registry and runtime

Use a small typed registry in the composition root, not a service locator.
The host owns registration, validation, startup/shutdown, duplicate handling,
settings persistence and cancellation. A plugin receives only the services
its specific contribution needs. Its lifecycle cannot bypass the workspace
manager or mandatory A2A deletion/redaction. A connector cannot create an
authorized session just because it can receive a message.

**Implemented first boundary:** the internal `BuiltinPlugin` contract and
`collectModelGateways` in `src/runtime/plugins/registry.ts`. A plugin has a
namespaced ID (such as `htp.vireonix`) and contributes existing
`MastraModelGatewayInterface` instances. The stable contribution identity
is `<plugin-id>/model-gateway/<gateway-id>`; the SDK gateway and model IDs
remain unchanged. Built-in gateway IDs start with a lowercase ASCII letter
and may contain lowercase letters, digits, dots, underscores and hyphens.
Mastra still uses the optional legacy `getId()` for routing and discovery;
if supplied, this must be a stable, side-effect-free getter returning the
same ID (or a nullish value that falls back to `id`).
The composition root selects enabled built-ins explicitly,
and does not construct excluded modules. Vireonix is an independent factory in
`src/runtime/plugins/vireonix.ts`; the other existing adapters are wrapped at
their existing composition boundary.

Registration is synchronous and ordered, does not start discovery or call
credential callbacks, and returns a fresh ordered list of the same gateway
instances on each call. Invalid or duplicate plugin IDs and duplicate public
gateway IDs (even from different plugins) fail startup with a diagnostic
before the SDK can overwrite a gateway or discover models. No retry,
partial registration or replacement occurs. The registry validates the host
built-ins only; the existing deliberate replacement of the SDK's
`models.dev` gateway is unchanged. Construction must remain side-effect-free
with respect to external resources; discovery and network failure behavior
remain the responsibility of the existing gateway implementation. Host-owned
Ollama and ChatGPT instance references are retained without a service locator.

**Implemented connector boundary:** `src/runtime/plugins/connectors.ts`
and the Mergery, A2A and Telegram runtime contributions in `src/runtime/plugins/`.
A trusted built-in connector contributes narrow channel-session hooks.
The host validates namespaced IDs before collecting callbacks, rejects
competing nonempty session prompts, and notifies synchronous exit observers in
registration order. Each Mergery contribution owns fresh in-flight state
and provides its existing reply handler. The host still mounts the fixed
HTTP route after readiness and security middleware; the handler retains
explicit bearer authorization, Zod payload checks, scratch containment and
workspace dispatch. Electron's pairing, credential storage, consent and
publication policy remain unchanged. No connector receives the Hono app,
whole runtime services, or a new authorization capability.

A2A and Telegram also contribute fixed administration route definitions and
own their service lifetimes. The host validates all connector IDs and prepares
route definitions before allocating runtime resources. It starts A2A and then
Telegram after Quick Chat opens, publishes readiness only after worker startup,
and closes both connectors before workspace and Mastra teardown, including
startup failure. Telegram polling remains non-blocking. The host owns bearer
authentication, readiness middleware, and A2A's direct mandatory durable
session-deletion redaction, even when A2A ingress is disabled or unavailable.
The connector factories have no Hono app or runtime service locator.

**Implemented renderer slash-command boundary:** `src/renderer/plugins/slash-commands.ts`
collects explicitly composed `SlashCommandPlugin` contributions. Each has a
namespaced plugin ID and an action with a unique lowercase public slash name
(such as `/daybreak` or `/factory:review`). Registration validates the complete
list before exposing actions, preserves menu order, and rejects malformed or
duplicate plugin/command IDs, including a collision with a built-in command.
Commands take an argument string and declare whether they need a session,
accept arguments, may run during a turn, or must wait for a session action.
The Composer uses this same registry for discovery, exact input parsing and
dispatch. Discovery is not authorization: a hidden command may still be typed,
and the normal API must reject operations that are not supported or authorized.
Host actions retain precedence over colliding skill or mode suggestions; unknown
slash text still follows the existing skill/prompt path.

Daybreak is the first separate built-in action contribution
(`src/renderer/plugins/daybreak.ts`). Its narrow host API toggles Daybreak
for the captured conversation, updates only that conversation's summary and
reports the result. The dispatcher retains per-session progress and duplicate
suppression; API failures surface to the caller without automatically retrying
a potentially committed change. The existing HTTP, trust and authorization
checks are unchanged. Welcome-screen goal behavior and direct controls are
preserved. This is an internal renderer contract for host actions, not a
cross-connector protocol, a workflow engine, or a versioned public ABI.

**Implemented renderer settings-page boundary:** the existing
`collectSettingsPages` registry in `src/renderer/lib/settings-pages.ts`
validates explicit page IDs and preserves tab order and mount policy.
The host composition in `src/renderer/components/settings/settingsPages.tsx`
binds real pages to host operations. Telegram and A2A now receive only
their own typed operations (`src/renderer/plugins/settings-hosts.ts`),
not the application controller, full API client or global state. The host
constructs separate frozen adapter objects once per app lifetime, accessing
the current API only when an operation runs. A2A's in-memory, one-time caller
token state retains that stable identity across tab unmounts; the host
still owns HTTP authorization and API validation. Existing settings paths,
secrets, mounting, and error behavior remain unchanged. Mergery's settings
page participates in the page registry but still uses the app controller and
desktop bridge; narrowing its catalog, session-reply recovery and bridge
operations is a follow-up.

No runtime plugin management, arbitrary third-party code loading, enablement
UI or generic plugin settings persistence is implemented yet. Extend the
contract with actual consumers rather than exposing the whole application
controller or inventing contribution kinds in advance.

Keep global provider credentials in the existing application credential
store and configuration. Do not let plugin discovery mutate `process.env`,
read another workspace's environment, or advertise synthetic secrets as
required API keys. The Vireonix gateway is the first small example: catalog
availability and the gateway's credential-free auth marker are local to
the adapter, not global environment state.

For built-ins, the first registry can use ordinary typed functions and
explicit imports. Third-party loading is a separate stage: a versioned
manifest, capability grants, process isolation, bounded messages and
timeouts, scoped credential access, disable/uninstall behavior, and durable
data retention must be designed before executing third-party code. Arbitrary
JavaScript in Electron main/renderer or runtime is not a security boundary.
A manifest declaration alone cannot sandbox code.

### Settings and slash commands

`SettingsView` mounts explicitly composed pages and the `Composer` builds
slash suggestions from skills, modes, and registered built-in actions.
These remain the existing entry points.

- Add a **Plugins** settings section to display enabled modules, version,
  connection status, permissions, and configuration. Model gateway settings
  can also appear under Models; connector settings under Connections.
- The initial built-in settings contribution can be an explicit typed React
  component with a narrow host API. For third-party plugins, prefer form
  descriptors rendered by the host: field types, validation, descriptions and
  secret references. Do not hand plugin JavaScript the AppController.
- Slash commands use a scoped ID and an explicit execution kind: prompt
  template, host action, or start workflow. Keep skill and mode commands and
  reserved built-ins compatible, reject collisions, and validate arguments.
  A plugin action is not an instruction to execute arbitrary shell code.
  Dispatch through the host's normal trust and authorization checks; display
  a preview or approval where the action requires one.

## Workspaces, sandboxes and workflows

These are different concepts, not competing navigation destinations.

**Workspace** is the project context: durable resource identity, repository
or filesystem, trust, settings, connections, sessions, available workflows
and history. Local folders keep the current identity. Remote/virtual
workspace providers are a later contribution; do not silently change
persisted path-to-resource mapping or grant trust to a new provider.

**Sandbox** is the execution environment for an operation. Keep reusable
profiles in global Settings → Sandboxes. Assign a workspace default and
allow a per-chat or per-workflow-run override, using the current chat sandbox
policy as the starting point. Show the effective sandbox on the run before
execution; plugin-provided backends cannot bypass host approval or bind-mount
restrictions. Refuse execution rather than silently falling back to the host
if the chosen sandbox is unavailable.

**Workflow** is a versioned reusable definition. **Run** is one persisted
execution of that definition with input, step states, workspace, sandbox,
model/tool policy, logs, artifacts and approval decisions. A workflow may
orchestrate multiple ordinary Harness sessions rather than implementing its
own model/agent loop. Mastra workflows and the existing automation scheduler
are useful execution building blocks; the host still owns dispatch and
resource access.

### UI proposal

Keep the present chat-first experience. Avoid turning every plugin into an
unrelated application with its own navigation tree.

- **Workspace sidebar:** existing chats, plus a compact Workflows/Runs entry
  and a running/needs-input badge. Select a workspace before selecting a
  workflow. A read-only global Runs view may aggregate across workspaces.
- **Workflows:** cards or a simple searchable list showing template name,
  description, provider/plugin, inputs and required capabilities. Start
  with a form to launch a run. An editable visual DAG is not needed for MVP.
- **Run detail:** a compact step list or timeline (pending, running, waiting
  for approval, succeeded, failed, cancelled). Selecting a step reveals
  its attempt, session/log output, linked artifact, diff or PR. Provide
  cancel and an explicit retry or resume only where the operation is safe
  to repeat; do not retry external writes blindly.
- **Run launch:** display workspace, effective sandbox, model/agent choices,
  estimated policy requirements and requested external operations. Never
  hide a change of sandbox, permission grants or publishing actions.
- **Settings:** global plugin installation/configuration, credentials and
  reusable sandbox profiles; workspace settings govern enablement and
  overrides. No plugin gets an unconstrained arbitrary navigation slot in
  the first implementation.

## First useful composite plugin: Software Factory

A built-in factory module can contribute a GitHub connector, workflow
templates, a settings page and slash commands without owning trust or
execution infrastructure. A minimal `Implement issue` workflow:

1. Accept repository/issue and a workspace/sandbox selection.
2. Inspect requirements and create a bounded implementation plan.
3. Create a branch/worktree through an authorized host operation.
4. Dispatch implementation and tests through normal Harness sessions.
5. Request independent review as an explicit step, collect findings, and
   permit limited fix/review iterations.
6. Present diff, tests, review results and PR preparation; opening or
   merging the PR is a separately authorized operation.

The run owns checkpointed progress and artifact references, not a duplicate
conversation store. Restart recovery must reconcile any uncertain external
write with the real repository before retrying. Deleting a session or
removing a plugin must not silently delete the run's committed artifacts.

## Incremental delivery and acceptance

1. Remove the Vireonix global readiness flag, verify SDK model discovery/auth
   and the existing streaming behavior with offline fixtures.
2. Extract gateway and connector contributions against existing built-ins;
   preserve existing registrations and permission behavior.
3. Move fixed settings tabs and slash command discovery onto explicit,
   typed built-in contributions with duplicate checks and regression
   fixtures.
4. Implement the smallest host-owned workflow/run projection and use one
   Software Factory template to validate the interface. Keep workflows
   independent of a new UI workflow editor.
5. Only after this works, decide the external plugin versioning, package
   format, trust model and isolated execution protocol.

Acceptance at each step is behavior-based: existing integrations continue
working, disabled plugins do not start discovery or listeners, settings and
secrets stay scoped, workspace/sandbox permissions remain fail-closed, and
offline fixtures verify failure, cancellation, and recovery. No package
marketplace or arbitrary third-party loader is in scope yet.

### Initial workflow and run implementation

The built-in Software Factory contributes `Repository preflight` through the
typed workflow registry. Open **Workflows & runs** from a workspace's actions
menu. It inventories local Git metadata with fixed, bounded Git commands,
without starting an agent, applying a sandbox override, reading model keys or
writing project files. This operation explicitly uses the trusted local workspace
(the same host context as the desktop Git views), not the selected chat sandbox.
Linked worktrees, redirected metadata, split or otherwise unsupported indexes, and external config includes are not supported. The host snapshots the bounded index (up to 32 MiB) and local exclude list in private application storage. All index-reading commands use an isolated Git metadata directory without shared index files or project config; only the cached diff reads the original local object store. No original index is opened by Git. Ref and object metadata are inspected with bounded traversal that refuses symlinks and special files, and alternate object stores are refused. The repository ignore files and local exclude list are reflected, but global Git excludes are intentionally disabled. Deleted tracked paths, staged paths, untracked paths, and conflicted paths are counted. Other unstaged modifications are deliberately not inspected because Git may invoke clean filters. The result is a metadata snapshot, not a proof of a clean worktree;
the canonical Git executable selected from absolute host PATH entries outside the workspace and concurrently running processes are part of the
trusted host environment.

Each run has a client-generated request ID (retrying the same request returns
the existing run), an immutable definition/version snapshot, steps, state,
timestamped events and structured artifacts. The runtime owns persistence in
a separate local SQLite database; it restricts creation to a trusted open
workspace and checks the owning workspace again for each operation. A runtime
restart marks unfinished runs interrupted instead of replaying them. Cancellation
and loss of workspace trust interrupt execution cooperatively. The first
implementation allows a single active run per workspace and up to four across
the host; history is paginated by workspace. No scheduler, approval bypass,
agent implementation step, automatic retry, third-party loader, or new model
transport is introduced. Future agent steps must use the existing session,
sandbox and permission APIs rather than a new execution path.
