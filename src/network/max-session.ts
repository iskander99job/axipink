const sessionKey = 'max-game-session';
const invitationKey = 'max-game-invitation';

function read(key: string): unknown {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

function write(key: string, value: object | null) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {
    // Storage can be disabled or full. The API still authorizes the current page.
  }
}

export async function maxSessionScope(initData: string, apiOrigin: string): Promise<string | undefined> {
  try {
    const bytes = new TextEncoder().encode(JSON.stringify([apiOrigin, initData]));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return undefined;
  }
}

export function restoreMaxToken(scope: string | undefined) {
  const saved = read(sessionKey) as { scope?: unknown; token?: unknown } | null;
  if (scope && saved?.scope === scope && typeof saved.token === 'string' && saved.token) return saved.token;
  clearMaxToken();
}

export function saveMaxToken(scope: string | undefined, token: string) {
  if (scope) write(sessionKey, { scope, token });
}

export function clearMaxToken() {
  write(sessionKey, null);
}

export function restoreMaxInvitation(scope: string) {
  const saved = read(invitationKey) as { scope?: unknown; start?: unknown; handled?: unknown } | null;
  if (saved?.scope === scope && typeof saved.start === 'string' && typeof saved.handled === 'boolean') {
    return { start: saved.start, handled: saved.handled };
  }
}

export function saveMaxInvitation(scope: string, start: string, handled: boolean) {
  write(invitationKey, { scope, start, handled });
}
