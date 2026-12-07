# Files Explorer interactions and trust

The Files panel follows VS Code-style Explorer interactions: actions target the selected entry, creation uses the
selected directory or a file's parent, and blank-space actions use the workspace root. Pointer context menus,
ContextMenu and Shift+F10 expose the same actions. This is an interaction reference, not a claim of complete VS Code
feature parity.

## Trusted-user filesystem actions

Explorer create, rename and delete are explicit actions by the local user. The user is trusted to choose their
filesystem targets. A directory symlink can therefore be expanded and its children created, renamed or deleted even
when its target is outside the workspace. Renaming or deleting the symlink itself acts on the link, not its target.
This behavior is intentional: workspace paths select the Explorer tree; they are not a canonical-path sandbox for
these manual actions.

Do not add symlink-containment restrictions to Explorer mutations on the assumption that an outside-workspace link is
an authorization bypass. This policy does not extend to agent tools, external-folder grants, or other automated
filesystem operations; their permission boundaries remain separate.

Deletion identifies the target and asks for confirmation. Creation and rename never overwrite an existing entry.
Filesystem failures are shown to the user. Create, rename and delete support Linux, Windows and macOS, including
case-only renames on case-insensitive volumes. Reading and path copying are unaffected.

Ordinary renames use the platform's native no-replace operation. When a case-only destination already resolves to an
entry, rename first moves the source to a uniquely named temporary sibling, then moves it to the requested spelling.
If completion fails, it restores the original name without overwriting another entry. If another process prevents
restoration as well, the error identifies the temporary path containing the original entry for manual recovery.
Case-only staging is not a single atomic rename and can be interrupted by process termination; an `.htp-rename-*`
sibling left by an interrupted operation contains the original entry, not disposable scratch data.

Open workspace roots, including roots registered beneath another workspace, must be closed before they or their
ancestors can be renamed or deleted from the Explorer. This avoids leaving sessions, language servers and editors
associated with a path that no longer exists. Ordinary renamed editor tabs retain their identities and unsaved state.
Successful mutations refresh the file tree and schedule Git status refresh for the selected workspace.
