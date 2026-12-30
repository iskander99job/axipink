import { minAimAngle, maxAimAngle } from './weapon-config';

export const initialAimAngle = 12 * Math.PI / 180;

export class AimController {
  private min = minAimAngle;
  private max = maxAimAngle;
  private elevation = initialAimAngle;

  get angle() { return this.elevation; }
  setRange(min: number, max: number) {
    this.min = min;
    this.max = max;
    this.setAngle(this.angle);
  }

  setDegrees(value: number) {
    this.setAngle(value * Math.PI / 180);
  }

  clampAngle(value: number) {
    return Math.max(this.min * Math.PI / 180, Math.min(this.max * Math.PI / 180, value));
  }

  setAngle(value: number) {
    if (Number.isFinite(value)) {
      this.elevation = this.clampAngle(value);
    }
  }
}
