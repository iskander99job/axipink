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

export function rollWind(random: () => number) {
  return windConfig.min + Math.floor(random() * (windConfig.max - windConfig.min + 1));
}
