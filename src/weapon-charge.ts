// Impact and throwable weapons use the same held-attack charge curve.
export const weaponCharge = {
  seconds: 1.1,
  minSpeed: 170,
  maxSpeed: 540,
} as const;

export function launchSpeed(power: number) {
  return weaponCharge.minSpeed + (weaponCharge.maxSpeed - weaponCharge.minSpeed) * power;
}

export function powerForSpeed(speed: number) {
  return (speed - weaponCharge.minSpeed) / (weaponCharge.maxSpeed - weaponCharge.minSpeed);
}
