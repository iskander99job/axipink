import { minAimAngle, maxAimAngle } from './weapon-config';

export class AimController {
  private elevation = 0.2;

  get angle() { return this.elevation; }
  setDegrees(value: number) {
    if (Number.isFinite(value)) this.elevation = Math.max(minAimAngle, Math.min(maxAimAngle, value)) * Math.PI / 180;
  }
}
