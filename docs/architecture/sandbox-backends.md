# Sandbox backend boundary

Harness uses Mastra's existing sandbox, managed process and filesystem
interfaces. A backend supplies them together so commands and file tools
cannot independently select different execution environments. This is an
internal extension contract for explicitly composed, trusted built-ins,
not a third-party plugin ABI or a security boundary for running plugin code.

## Contract and composition

`src/runtime/sandbox-backends/registry.ts` defines the backend contract.
A backend has a unique namespaced ID, a Zod schema for its configuration,
and a factory consuming validated configuration and a narrow host context.
`defineSandboxBackend` keeps the concrete configuration type inside the
factory and validates input at both configuration and construction boundaries.
The registry rejects duplicate or unknown IDs and refuses a backend without
command and managed-process support. Construction must not start external
resources; activation is the SDK's normal lazy lifecycle. A construction
failure propagates instead of falling back to local execution.

A binding pairs the exact Mastra `WorkspaceSandbox` and its
`WorkspaceFilesystem`, with a discriminated file policy:

- Host execution can use the explicitly approved host temporary directory.
- Isolated execution can offer native temporary files or none. It cannot
  implicitly grant the host temporary directory.
- Host language servers need an explicitly mapped host project path.
  Container-only or unmapped files must not fall back to a host path.
  Native LSP inspection, implicit diagnostics after edits, and custom
  diagnostics enforce the selected binding's policy. An isolated project-only mapping must resolve
  to an existing canonical host path within the workspace project; a
  backend that disallows host LSP cannot access the default host server.

The host owns workspace trust, session selection, grants, and approval
policy. The backend gets the selected workspace and owner, a local shell
environment and grant callbacks. Only the Local adapter consumes the
allowlisted local shell environment; isolated adapters must use their
explicit profile environment. Backend-specific mount and path validation
must keep command and filesystem namespaces consistent.

The built-in Local adapter demonstrates the contract. It is **host
execution, not isolation**. Its filesystem follows live grants, and the
adapter filters the inherited shell environment. It does not acquire
resources when registered or constructed.

## Ownership and integration

The controller owns one workspace-default binding and independent
per-chat override bindings. A nested agent uses its owning chat's binding;
profile IDs are configuration identities, not sandbox instance IDs.
Native forks retain a separate host-owned owner context entry (including the
live selection reader), because the SDK rebuilds its controller entry for
the fork transcript. The owning chat's provider pair and generation stay
authoritative; retiring it invalidates previously resolved fork contexts. Both
SDK resolvers must return providers from the same binding. Dynamic workspaces
check the owning chat's generation on every provider resolution, rather than
using the SDK's per-request provider caches after a selection is changed. Settings changes
remain subject to the host's existing session and workspace mutation rules.

For a static binding, the SDK workspace owns provider disposal. The host
revokes temporary access before teardown. Resolver-created bindings are
caller-owned; revoke before disposing the exact instance, coalesce repeated
disposal, and never dispatch new operations to a retired binding. Do not
recreate on an uncertain external mutation or silently switch to host
execution if a backend is unavailable.

The runtime registers Local and Docker at its composition boundary. The
Docker adapter pairs its exact execution sandbox with its project-mapped
filesystem and native scratch; it translates the existing validated Docker
profile at the settings boundary. Persisted profiles, assignments, chat
selection and the settings UI are unchanged. A later settings migration can
introduce typed backend-specific profiles without changing saved IDs. Only real,
available backends should be offered in the UI. systemd-nspawn and LXC are
possible subsequent implementations, not installed or registered backends.

The desktop terminal, host file approval tools, hooks, MCP and host LSP
continue to operate under their existing host permissions. A sandbox
selection does not isolate every Harness operation.
