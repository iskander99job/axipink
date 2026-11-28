import { Graphics } from 'pixi.js';
import { minAimAngle, maxAimAngle } from './weapon-config';

export class AimController {
  readonly view = new Graphics().circle(0, 0, 4).moveTo(-6, 0).lineTo(-2, 0)
    .moveTo(2, 0).lineTo(6, 0).moveTo(0, -6).lineTo(0, -2).moveTo(0, 2).lineTo(0, 6)
    .stroke({ color: 0xffedaa, width: 1 });
  private elevation = 0.2;

  get angle() { return this.elevation; }
  setDegrees(value: number) {
    if (Number.isFinite(value)) this.elevation = Math.max(minAimAngle, Math.min(maxAimAngle, value)) * Math.PI / 180;
  }
}
