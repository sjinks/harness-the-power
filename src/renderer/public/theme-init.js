try {
    globalThis.document.documentElement.dataset.theme = globalThis.localStorage.getItem('htp.theme') || 'cyan';
} catch {
    // Keep the default theme when browser storage is unavailable.
}
