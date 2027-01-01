// Keep the build and all development entry points on the same pinned SDK fixes.
// The workspace patches rewrite the same artifacts, so each must read the
// completed output of the previous patch (not a concurrent pristine snapshot).
await import('./patch-observer-continuation.mjs');
await import('./patch-workspace-model-path.mjs');
await import('./patch-workspace-host-lsp.mjs');
