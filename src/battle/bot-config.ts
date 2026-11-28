export interface BotConfig {
  delay: readonly [number, number];
  walkSeconds: number;
  approachDistance: number;
  aimDegreesPerSecond: number;
  angleError: number;
  powerError: number;
  shotAngles: readonly number[];
  trajectorySegments: number;
  actionLimit: number;
}

export const easyBot: BotConfig = {
  delay: [0.55, 1.25],
  walkSeconds: 0.65,
  approachDistance: 420,
  aimDegreesPerSecond: 55,
  angleError: 4,
  powerError: 0.1,
  shotAngles: [12, 20, 28, 36, 44, 52, 60, 68, 76, 4, -8, -20, -32],
  trajectorySegments: 24,
  actionLimit: 7,
};
