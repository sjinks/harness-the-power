# Portable session diagnostics

Use `/export debug` to save a versioned JSON bundle for the current session and its recorded subagent descendants. A confirmation explains that messages, tool results, model requests and attachments may contain sensitive information. Review the file before sharing it. The exporter does not copy application credential or settings stores, and does not upload the bundle.

The bundle is ordinary UTF-8 JSON; it can be opened in a JSON viewer on another machine without the application, original database, or original attachment paths. Available attachment bytes are base64-encoded in `assets`. Original message and trace records remain intact, including their attachment references.

## Format, version 1

- `format`: `htp-session-diagnostics`; `version`: `1`.
- `appVersion`, `exportedAt`, `captureFinishedAt`: producer version and capture interval.
- `rootThreadId`, `workspace`: session identity and original workspace association. Paths are diagnostic metadata, not required to inspect the bundle.
- `sessions`: the root plus linked forked sessions and sessions identified by descendant trace spans. Each entry records its relationship and parent, native thread metadata, complete persisted `messages` in chronological order, durable task/goal/checkpoint state, current compaction state, and a separate `retainedContext` snapshot.
- `traces`: recorded span payloads with parent/child IDs, actual historical inputs, responses, tool definitions when recorded, errors, timing and usage. Historical model requests are **not** reconstructed from current context.
- `assets`: recognized persisted file/image parts. `embedded` entries include `encoding: "base64"` and `data`; `external` and `missing` entries retain the source and explain why bytes were not included.
- `runningAtStart`, `runningAtEnd`, `tracingEnabledAtExport`, `completeness`: capture conditions and explicit limitations.

Native message, state and span payloads are preserved as stored rather than rewritten into a rendered text format. A tool-only or failed turn remains a record even if it has no display text. Compaction affects the retained-context snapshot, not which persisted history rows are exported.

## Completeness and privacy boundaries

Capture does not pause execution or claim an atomic database snapshot. A running turn may not yet have persisted all its messages, spans or results. Historical coverage cannot be guaranteed: tracing may have been disabled, payloads may be unavailable, and unrecorded transient events cannot be recovered. Section failures and missing historical inference inputs/outputs are listed explicitly. A failure reading persisted message history fails the export rather than silently returning a text-only or truncated substitute.

Only the selected conversation family is queried. Other sessions are not copied simply because they share a workspace. Cross-thread retained-context fields are omitted with a completeness notice. Actual recorded inputs and tool results may themselves reference or contain other context and sensitive data; they are not silently redacted.

Inline attachment bytes and readable, singly linked regular-file references inside the associated workspace are embedded. File reads are asynchronous and walk each canonical path component through anchored directory descriptors with no-follow checks. Protected application roots retain trusted descriptors from runtime initialization; if a root identity differs at capture time, local embedding fails closed even when an empty replacement occupies the original path. Protected application directories and all descendant directory/file identities stay pinned for the entire family capture; traversal checks their device/inode identities even if a protected child is renamed into an allowed path while the root stays in place. Directory metadata is checked before and after attachment reads to reject captures whose protected tree changes, including newly created descendants that were not pinned. Multiply linked files are excluded conservatively because an in-workspace hard link may alias a protected store. Local file embedding currently requires Linux procfs (`/proc/self/fd`); if confinement is unavailable or the complete protected tree cannot be pinned (for example, an unreadable entry, symlink, unsupported file type or exhausted descriptor limit), local references are marked unavailable rather than using an unsafe fallback. FIFOs, directories and other non-regular files are marked unavailable. Descendants sharing the root resource use that workspace; local references from a different resource are marked unavailable because their workspace association has not been verified. Inline bytes from those descendants remain available. The runtime data directory is excluded even when it is inside the workspace. External URLs are not fetched. Local paths outside that workspace, unavailable/invalid bytes, and unsupported references are identified rather than silently omitted. Arbitrary references inside tool output are preserved as content but are not followed to read files. This prevents a diagnostic export from wandering through application stores or unrelated directories.

Existing `/export` Markdown and `/export jsonl` text exports retain their previous behavior.
