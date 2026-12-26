const MAX_BATTLE_ASSET_BYTES = 16 * 1024 * 1024;

interface Consumer {
  resolve(data: ArrayBuffer): void;
  reject(error: unknown): void;
}

interface Load {
  controller: AbortController;
  consumers: Set<Consumer>;
}

const assets = new Map<string, ArrayBuffer>();
const loading = new Map<string, Load>();
let cachedBytes = 0;

function remember(url: string, data: ArrayBuffer) {
  if (data.byteLength > MAX_BATTLE_ASSET_BYTES) return;
  for (const [oldest, buffer] of assets) {
    if (cachedBytes + data.byteLength <= MAX_BATTLE_ASSET_BYTES) break;
    assets.delete(oldest);
    cachedBytes -= buffer.byteLength;
  }
  assets.set(url, data);
  cachedBytes += data.byteLength;
}

async function fetchAsset(url: string, load: Load, label: string, validate: (data: ArrayBuffer) => void) {
  const { signal } = load.controller;
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw Error(`${label}: HTTP ${response.status}`);
    const data = await response.arrayBuffer();
    signal.throwIfAborted();
    validate(data);
    remember(url, data);
    for (const consumer of load.consumers) consumer.resolve(data);
  } catch (error) {
    for (const consumer of load.consumers) consumer.reject(error);
  } finally {
    if (loading.get(url) === load) loading.delete(url);
  }
}

// Consumers may create views over the returned bytes, which must remain read-only.
export async function loadBattleAsset(assetUrl: string, signal: AbortSignal, label: string,
  validate: (data: ArrayBuffer) => void) {
  signal.throwIfAborted();
  const url = new URL(assetUrl, location.href).href;
  const cached = assets.get(url);
  if (cached) {
    assets.delete(url);
    assets.set(url, cached);
    return cached;
  }

  const pending = loading.get(url);
  const load: Load = pending ?? { controller: new AbortController(), consumers: new Set() };
  const result = new Promise<ArrayBuffer>((resolve, reject) => {
    const unsubscribe = () => {
      signal.removeEventListener('abort', abort);
      load.consumers.delete(consumer);
    };
    const abort = () => {
      consumer.reject(signal.reason);
      if (load.consumers.size || loading.get(url) !== load) return;
      loading.delete(url);
      load.controller.abort();
    };
    const consumer: Consumer = {
      resolve(data) { unsubscribe(); resolve(data); },
      reject(error) { unsubscribe(); reject(error); },
    };
    load.consumers.add(consumer);
    signal.addEventListener('abort', abort, { once: true });
  });

  if (!pending) {
    loading.set(url, load);
    void fetchAsset(url, load, label, validate);
  }
  return result;
}
