// @ts-check
/** @type {NonNullable<import('../../src/runtime/channel-session-hooks.js').ChannelSessionHooks['backgroundProcessExited']>} */
export const synchronous = () => {};

const asyncObserver = async () => {};

/** @type {NonNullable<import('../../src/runtime/channel-session-hooks.js').ChannelSessionHooks['backgroundProcessExited']>} */
// @ts-expect-error A process-exit observer cannot return a promise.
export const asynchronous = asyncObserver;
