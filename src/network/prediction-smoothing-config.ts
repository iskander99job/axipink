// Distances are in map units and durations are in milliseconds.
export const predictionSmoothingConfig = {
  ignoreDistance: 0.1,
  smallDistance: 2,
  mediumDistance: 5,
  snapDistance: 10,
  smallDurationMs: 40,
  mediumDurationMs: 70,
  largeDurationMs: 100,
} as const;
