import type { Point } from '../../shared/game/weapons/weapon-config';

export function rocketPosition(origin: Point, vx: number, vy: number, wind: number, gravity: number, time: number) {
  return { x: origin.x + vx * time + wind * time * time / 2,
    y: origin.y + vy * time + gravity * time * time / 2 };
}

export function speedForTarget(dx: number, dy: number, direction: Point, wind: number, gravity: number, lifetime: number) {
  if (dx * direction.x <= 0 || Math.abs(direction.x) < 0.05) return;
  const slope = direction.y / direction.x;
  const time = Math.sqrt(2 * (dy - dx * slope) / (gravity - wind * slope));
  if (!(time > 0 && time <= lifetime)) return;
  const speed = (dx / time - wind * time / 2) / direction.x;
  if (speed > 0) return speed;
}

export function timeToReach(distance: number, speed: number, acceleration: number, lifetime: number) {
  const discriminant = speed * speed + 2 * acceleration * distance;
  if (discriminant < 0) return Math.min(lifetime, -speed / acceleration);
  return Math.min(lifetime, 2 * distance / (speed + Math.sqrt(discriminant)));
}
