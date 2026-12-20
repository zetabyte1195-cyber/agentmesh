// What a window may show. A project window shows its own daemon's cockpit and nothing else; links to
// other places open in the default browser, and only https ones (never file:, javascript:, custom schemes).

/** May a project window, whose daemon listens on `port`, navigate to `url`? */
export function isCockpitUrl(url: string, port: number): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port === String(port) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** May this link be handed to the default browser? */
export function isSafeExternal(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname.length > 0;
  } catch {
    return false;
  }
}
