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

export type MaxInvitation =
  | { start: string; state: 'pending' | 'opening' | 'invalid' }
  | { start: string; state: 'handled'; battleId?: string };

export function restoreMaxInvitation(scope: string, start?: string): MaxInvitation | undefined {
  const saved = read(start ? `${invitationKey}:${scope}:${start}` : invitationKey) as
    { scope?: unknown; start?: unknown; state?: unknown; battleId?: unknown; handled?: unknown } | null;
  if (saved?.scope !== scope || typeof saved.start !== 'string') return;
  if (saved.state === 'handled') {
    return { start: saved.start, state: 'handled', battleId: typeof saved.battleId === 'string' ? saved.battleId : undefined };
  }
  if (saved.state === 'invalid') return { start: saved.start, state: 'invalid' };
  if (saved.state === 'pending' || saved.state === 'opening' || typeof saved.handled === 'boolean') {
    // An interrupted request or a record written by the previous client needs confirmation.
    return { start: saved.start, state: 'pending' };
  }
}

export function saveMaxInvitation(scope: string, invitation: MaxInvitation, latest: boolean) {
  const saved = { scope, ...invitation };
  write(`${invitationKey}:${scope}:${invitation.start}`, saved);
  if (latest) write(invitationKey, saved);
}
