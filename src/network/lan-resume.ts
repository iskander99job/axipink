import { inviteRoomIdPattern, lanResumeKey } from './protocol';

function privateRoomKey(roomId: string) {
  return `${lanResumeKey}.${roomId}`;
}

export function sharedLanToken(roomId: string) {
  if (!inviteRoomIdPattern.test(roomId)) return null;
  try {
    const token = localStorage.getItem(privateRoomKey(roomId));
    return token?.startsWith(`${roomId}:`) ? token : null;
  } catch {
    return null;
  }
}

function tabLanToken() {
  try {
    return sessionStorage.getItem(lanResumeKey);
  } catch {
    return null;
  }
}

export function savedLanToken(roomId?: string) {
  const tabToken = tabLanToken();
  const targetRoomId = roomId ?? tabToken?.split(':', 1)[0];
  const sharedToken = targetRoomId ? sharedLanToken(targetRoomId) : null;
  return sharedToken ?? (roomId === undefined || tabToken?.startsWith(`${roomId}:`) ? tabToken : null);
}

export function ownedLanToken(roomId?: string) {
  const token = tabLanToken();
  return token && token === savedLanToken(roomId) ? token : null;
}

export function watchLanToken(roomId: string, onRotation: (token: string) => void) {
  const key = privateRoomKey(roomId);
  const changed = (event: StorageEvent) => {
    if (event.key === key && event.newValue && event.newValue === sharedLanToken(roomId)) {
      onRotation(event.newValue);
    }
  };
  window.addEventListener('storage', changed);
  return () => window.removeEventListener('storage', changed);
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
