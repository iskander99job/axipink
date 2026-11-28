import { Graphics } from 'pixi.js';
import type { Point, WeaponConfig } from './weapon-config';

export function heldPoint(held: WeaponConfig['held'], angle: number, point: Point): Point {
  const x = -(point.x - held.pivot.x) * held.scale;
  const y = (point.y - held.pivot.y) * held.scale;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  return { x: held.mount.x + x * cos - y * sin, y: held.mount.y + x * sin + y * cos };
}

export class AimController {
  readonly view = new Graphics().circle(0, 0, 4).moveTo(-6, 0).lineTo(-2, 0)
    .moveTo(2, 0).lineTo(6, 0).moveTo(0, -6).lineTo(0, -2).moveTo(0, 2).lineTo(0, 6)
    .stroke({ color: 0xffedaa, width: 1 });
  private elevation = 0.2;

  get angle() { return this.elevation; }
  setDegrees(value: number) {
    if (Number.isFinite(value)) this.elevation = Math.max(-70, Math.min(80, value)) * Math.PI / 180;
  }

  direction(facing: number) {
    return { x: facing * Math.cos(this.elevation), y: -Math.sin(this.elevation) };
  }
}
