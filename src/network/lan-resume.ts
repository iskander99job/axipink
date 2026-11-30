import { inviteRoomIdPattern, lanResumeKey } from './protocol';

function privateRoomKey(roomId: string) {
  return `${lanResumeKey}.${roomId}`;
}

export function savedLanToken(roomId?: string) {
  if (roomId !== undefined) {
    if (!inviteRoomIdPattern.test(roomId)) return null;
    try {
      const token = localStorage.getItem(privateRoomKey(roomId));
      if (token?.startsWith(`${roomId}:`)) return token;
    } catch { /* Fall back to the token in the current tab. */ }
  }
  try {
    const token = sessionStorage.getItem(lanResumeKey);
    return roomId === undefined || token?.startsWith(`${roomId}:`) ? token : null;
  } catch {
    return null;
  }
}

export function storeLanToken(token: string) {
  try {
    sessionStorage.setItem(lanResumeKey, token);
  } catch { /* Storage can be disabled. */ }
  const [roomId] = token.split(':', 1);
  if (inviteRoomIdPattern.test(roomId)) {
    try {
      localStorage.setItem(privateRoomKey(roomId), token);
    } catch { /* The current tab can still use its session token. */ }
  }
}

export function clearLanTabToken(token: string) {
  try {
    if (sessionStorage.getItem(lanResumeKey) === token) sessionStorage.removeItem(lanResumeKey);
  } catch { /* Storage can be disabled. */ }
}

export function clearLanToken(token: string) {
  // Another tab may already have saved a rotated token.
  clearLanTabToken(token);
  const [roomId] = token.split(':', 1);
  if (inviteRoomIdPattern.test(roomId)) {
    try {
      const key = privateRoomKey(roomId);
      if (localStorage.getItem(key) === token) localStorage.removeItem(key);
    } catch { /* Storage can be disabled. */ }
  }
}
