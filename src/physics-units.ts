import type * as Rapier from '@dimforge/rapier2d-compat';

export const fighterGroup = 1;
export const unitsPerMeter = 32;
export const timestep = 1 / 60;

export function createMovementWorld(api: typeof Rapier) {
  const world = new api.World({ x: 0, y: 9.81 });
  world.timestep = timestep;
  world.maxCcdSubsteps = 2;
  return world;
}
