# Browser tabs

Choose **New browser** (the globe button in the editor tab bar), enter a website or local development-server address,
and choose **Go**. Addresses without a scheme use HTTPS, except `localhost`, IPv4 loopback and `[::1]`, which use HTTP.
The development server must already be running; opening a Browser tab does not start it.

Back, Forward, Reload and Stop control the current page. Loading and navigation failures appear above the page; after
starting an unavailable development server, Reload retries its address. **Ctrl/⌘+L** focuses the address field even
when the web page has keyboard focus. **Expand browser** fills the application area; Restore or Escape returns to the
normal editor size.

Switching between the conversation, file editors and Browser tabs hides rather than reloads the page, preserving its
history, scroll position and page state. Closing a Browser tab destroys its page. Reloading/closing the app also closes
its browsers; they are not restored on restart. At most eight Browser tabs can be open per window.

## Isolation and restrictions

- Each tab uses its own nonpersistent Electron session, separate from the application's cookies, credentials and storage.
  Pages receive no application preload, `window.htp`, Node integration or agent tools. Cookies/logins remain available
  while that tab is open, not across tab closure or application restarts.
- Only HTTP/HTTPS top-level navigation is accepted. File/application URLs and embedded URL credentials are rejected.
  Page links never launch external applications; use the address bar to navigate explicitly.
- Popups and new-window links are denied, with feedback in the tab. Paste their address into the address bar instead.
- Downloads are cancelled. Use a regular browser for downloads.
- Device, location, clipboard and notification permission requests are denied. Normal network requests still reach
  the sites you visit, which receive your IP address and any information you enter.
- Native page surfaces hide while application menus or modal dialogs are open, so they cannot cover those controls.

Browsing is user-controlled. Page-element capture and agent-controlled browser automation are not included.

## Verification

`npm run build` followed by `npm run test:desktop` includes the native browser and renderer interaction fixtures.
They use a local HTTP preview and the real sandboxed preload/native view, not a remote website or model service.
The native fixture covers history, loading failure/reload recovery, explicit stop, temporary cookie isolation, missing
application/Node APIs, permission/popup/download denial and destruction. The renderer fixture covers initialization
under React StrictMode, chat/file tab retention, expansion, modal layering, address errors and Ctrl/⌘+L from the page.
