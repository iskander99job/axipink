import { guestIdPattern, InviteError } from './protocol';

export async function privateGuestId() {
  try {
    return await new Promise<string>((resolve, reject) => {
      const open = indexedDB.open('wormix-guest', 1);
      open.onupgradeneeded = () => { open.result.createObjectStore('identity'); };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        // A read-write transaction serializes initialization across tabs.
        const transaction = db.transaction('identity', 'readwrite');
        const store = transaction.objectStore('identity');
        const read = store.get('id');
        let guestId: string;
        read.onsuccess = () => {
          const saved: unknown = read.result;
          if (typeof saved === 'string' && guestIdPattern.test(saved)) {
            guestId = saved;
          } else {
            const bytes = crypto.getRandomValues(new Uint8Array(32));
            guestId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
            store.put(guestId, 'id');
          }
        };
        transaction.oncomplete = () => { db.close(); resolve(guestId); };
        transaction.onabort = () => { db.close(); reject(transaction.error); };
      };
    });
  } catch {
    throw new InviteError('Для приватного поединка разрешите сохранение данных сайта в браузере.');
  }
}
