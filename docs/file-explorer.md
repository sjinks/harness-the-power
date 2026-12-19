# Files Explorer interactions and trust

The Files panel follows VS Code-style Explorer interactions: actions target the selected entry, creation uses the
selected directory or a file's parent, and blank-space actions use the workspace root. Pointer context menus,
ContextMenu and Shift+F10 expose the same actions. This is an interaction reference, not a claim of complete VS Code
feature parity.

Press **F2** on a focused file or folder, or choose **Rename** from its context menu, to edit its name in the tree.
For files, the initial selection leaves the extension intact. **Enter** saves the name and **Escape** cancels.

## Trusted-user filesystem actions

Explorer create, rename and delete are explicit actions by the local user. The user is trusted to choose their
filesystem targets. A directory symlink can therefore be expanded and its children created, renamed or deleted even
when its target is outside the workspace. Renaming or deleting the symlink itself acts on the link, not its target.
This behavior is intentional: workspace paths select the Explorer tree; they are not a canonical-path sandbox for
these manual actions.

Do not add symlink-containment restrictions to Explorer mutations on the assumption that an outside-workspace link is
an authorization bypass. This policy does not extend to agent tools, external-folder grants, or other automated
filesystem operations; their permission boundaries remain separate.

Deletion identifies the target and asks for confirmation. Creation uses exclusive operations, and rename rejects
destinations found to exist during validation.
Filesystem failures are shown to the user. Create, rename and delete support Linux, Windows and macOS, including
case-only renames on case-insensitive volumes. Reading and path copying are unaffected.

Renames use Node's filesystem APIs and check for collisions immediately before each move. If another process creates
the destination between that check and the move, Node's rename can still replace it. For case-only renames that
require staging, the source first moves to a uniquely named temporary sibling, then to the requested spelling.
If completion fails, Explorer tries to restore the original name with the same collision check. If restoration
also fails, the error identifies the temporary path containing the original entry for manual recovery.
Case-only staging is not a single atomic rename and can be interrupted by process termination; an `.htp-rename-*`
sibling left by an interrupted operation contains the original entry, not disposable scratch data.

Open workspace roots, including roots registered beneath another workspace, must be closed before they or their
ancestors can be renamed or deleted from the Explorer. The runtime checks filesystem identity immediately before
mutation, including entries reached through directory links and case aliases. Renaming or deleting a link itself does
not protect or reconcile its target as though the target had moved.

The renderer submits its current editor paths with the mutation. Before changing the filesystem, the runtime identifies
affected directory entries and returns the editor IDs to close or remap, including workspace-relative paths. Distinct
hardlink entries and distinct entries on case-sensitive volumes remain separate. Ordinary renamed editor tabs retain
their identities, workspace associations and unsaved state. Editors whose paths changed while a request was pending
are not overwritten by a stale response. Successful mutations refresh the file tree and schedule Git status refresh
for the selected workspace.

Identity capture, the workspace registry check and mutation run synchronously in the runtime. They are not a filesystem
transaction against concurrent external processes: another process can still change directory entries between system
calls. Identity read failures other than missing/stale editor paths stop the mutation and are shown to the user.
