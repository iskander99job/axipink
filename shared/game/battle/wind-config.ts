export interface WindConfig {
  min: number;
  max: number;
  accelerationPerLevel: number;
}

// Acceleration is in map units per second squared.
export const windConfig: WindConfig = { min: -10, max: 10, accelerationPerLevel: 8 };

export function windAcceleration(level: number) {
  return level * windConfig.accelerationPerLevel;
}

export function rocketWindAcceleration(level: number) {
  // Scale rocket travel by arena width from Geometry Map to Underground Casino.
  return windAcceleration(level) * (2880 / 1400);
}

export function rollWind(random: () => number) {
  return windConfig.min + Math.floor(random() * (windConfig.max - windConfig.min + 1));
}
