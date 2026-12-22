export interface WindConfig {
  min: number;
  max: number;
  accelerationPerLevel: number;
}

// Acceleration is in map units per second squared.
export const windConfig: WindConfig = { min: -5, max: 5, accelerationPerLevel: 8 };

export function windAcceleration(level: number) {
  return level * windConfig.accelerationPerLevel;
}

export function rocketWindAcceleration(level: number) {
  // Match the trajectory scale from the 2160-unit arena to the 2880-unit arena.
  return windAcceleration(level) * 4 / 3;
}

export function rollWind(random: () => number) {
  return windConfig.min + Math.floor(random() * (windConfig.max - windConfig.min + 1));
}
