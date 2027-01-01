# Renderer settings page contributions

Settings tabs and panels share the host's ordered
`SettingsPageContribution` list. `createSettingsPages` is the explicit
renderer composition boundary: existing components receive their existing
host data and actions. The registry only receives the bound React content
and metadata, not the application controller or an IPC capability.

A contribution defines a stable page ID, label, content and mounting policy.
An optional namespaced plugin ID identifies the owning built-in integration.
Page IDs are unique across the complete list, including core settings;
a duplicate is rejected. Identifying the owning integration is not an
enablement or installation mechanism.

The ten existing page IDs and their order remain unchanged. Most pages
are persistent while hidden, preserving input drafts, state and in-flight
saves. An active-only page mounts its content only when selected. A2A
and Mergery retain that policy; Telegram remains persistent when the
runtime is available. Both kinds keep their tab panel in the DOM for
stable keyboard and ARIA relationships.

The SettingsView still owns the selected tab and a single shared settings
save coordinator. Existing settings, IPC, authorization and connector
contracts stay unchanged. No runtime modules or arbitrary external
JavaScript are loaded by this renderer registry. Future built-in pages
can add an explicit contribution with narrowly scoped host operations;
a third-party package ABI and permission model require separate design.
