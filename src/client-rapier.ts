let ready: Promise<typeof import('@dimforge/rapier2d-compat')> | undefined;

export function loadRapier() {
  return ready ??= import('@dimforge/rapier2d-compat').then(async (api) => {
    await api.init();
    return api;
  }).catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
}
