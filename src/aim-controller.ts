import { minAimAngle, maxAimAngle } from './weapon-config';

export class AimController {
  private min = minAimAngle;
  private max = maxAimAngle;
  private elevation = 0.2;

  get angle() { return this.elevation; }
  setRange(min: number, max: number) {
    this.min = min;
    this.max = max;
    this.setDegrees(this.angle * 180 / Math.PI);
  }

  setDegrees(value: number) {
    if (Number.isFinite(value)) this.elevation = Math.max(this.min, Math.min(this.max, value)) * Math.PI / 180;
  }
}
