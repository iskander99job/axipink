export interface WindConfig {
  min: number;
  max: number;
  accelerationPerLevel: number;
  rocketAccelerationPerLevel: number;
}

// One level per HUD arrow. Acceleration is in map units per second squared.
export const windConfig: WindConfig = {
  min: -5,
  max: 5,
  accelerationPerLevel: 32,
  rocketAccelerationPerLevel: 65.82857142857142,
};

export function windAcceleration(level: number) {
  return level * windConfig.accelerationPerLevel;
}

export function rocketWindAcceleration(level: number) {
  return level * windConfig.rocketAccelerationPerLevel;
}

export function rollWind(random: () => number) {
  return windConfig.min + Math.floor(random() * (windConfig.max - windConfig.min + 1));
}
