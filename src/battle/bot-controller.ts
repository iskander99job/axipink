import type { CharacterCommand } from '../character-controller';
import { maxAimAngle, minAimAngle } from '../weapon-config';
import type { Point, WeaponConfig } from '../weapon-config';
import type { BotConfig } from './bot-config';

type Facing = -1 | 1;
interface Shot { angle: number; power: number }

interface BotControls {
  readonly position: Point;
  readonly target: Point;
  readonly weapon: WeaponConfig;
  readonly gravity: number;
  readonly ready: boolean;
  readonly aimDegrees: number;
  readonly power: number;
  canWalk(direction: Facing): boolean;
  ray(angle: number, direction: Facing): { muzzle: Point; direction: Point };
  terrainHit(from: Point, to: Point): Point | undefined;
  face(direction: Facing): boolean;
  aim(degrees: number): boolean;
  charge(): boolean;
  fire(): void;
  end(): void;
}

const idle: CharacterCommand = { direction: 0 };
const radians = Math.PI / 180;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export class BotController {
  private phase: 'wait' | 'walk' | 'plan' | 'aim' | 'charge' | 'fired' = 'wait';
  private elapsed = 0;
  private delay = 0;
  private walkUntil = 0;
  private walkDirection: Facing = 1;
  private shot?: Shot;

  constructor(private readonly config: BotConfig, private readonly controls: BotControls,
    private readonly random = Math.random) {
    this.reset();
  }

  reset() {
    this.phase = 'wait';
    this.elapsed = 0;
    this.delay = this.config.delay[0] + this.random() * (this.config.delay[1] - this.config.delay[0]);
    this.shot = undefined;
  }

  step(seconds: number): CharacterCommand {
    const controls = this.controls;
    this.elapsed += seconds;
    if (this.elapsed >= this.config.actionLimit || this.phase === 'fired') {
      controls.end();
      return idle;
    }
    if (this.elapsed < this.delay || !controls.ready) return idle;

    const facing = controls.target.x < controls.position.x ? -1 : 1;
    if (this.phase === 'wait') {
      const far = Math.abs(controls.target.x - controls.position.x) > this.config.approachDistance;
      const forward = controls.canWalk(facing);
      if (!(far && forward)) this.shot = this.planShot(facing);
      const away = facing === 1 ? -1 : 1;
      if (!this.shot && (forward || controls.canWalk(away))) {
        this.walkDirection = forward ? facing : away;
        this.phase = 'walk';
        this.walkUntil = this.elapsed + this.config.walkSeconds;
      } else {
        this.phase = 'plan';
      }
    }
    if (this.phase === 'walk') {
      if (this.elapsed < this.walkUntil && controls.canWalk(this.walkDirection)) {
        this.shot = undefined;
        return { direction: this.walkDirection };
      }
      this.phase = 'plan';
      return idle;
    }
    if (this.phase === 'plan') {
      const shot = this.shot ?? this.planShot(facing);
      if (!shot || !controls.face(facing)) {
        controls.end();
        return idle;
      }
      this.shot = {
        angle: clamp(shot.angle + (2 * this.random() - 1) * this.config.angleError, minAimAngle, maxAimAngle),
        power: clamp(shot.power + (2 * this.random() - 1) * this.config.powerError, 0.05, 1),
      };
      this.phase = 'aim';
    }
    const shot = this.shot!;
    if (this.phase === 'aim') {
      const difference = shot.angle - controls.aimDegrees;
      const increment = seconds * this.config.aimDegreesPerSecond;
      if (!controls.aim(controls.aimDegrees + clamp(difference, -increment, increment))) {
        controls.end();
      } else if (Math.abs(difference) <= increment) {
        if (controls.charge()) this.phase = 'charge';
        else controls.end();
      }
    } else if (controls.power >= shot.power) {
      controls.fire();
      this.phase = 'fired';
    }
    return idle;
  }

  private planShot(facing: Facing): Shot | undefined {
    const { position, target, weapon, gravity } = this.controls;
    const maxError = weapon.explosion.damageRadius * 0.65;
    let best: Shot | undefined;
    let bestError = maxError;
    for (const angle of this.config.shotAngles) {
      if (angle < minAimAngle || angle > maxAimAngle) continue;
      const { muzzle, direction } = this.controls.ray(angle * radians, facing);
      if (this.controls.terrainHit(position, muzzle)) continue;
      const dx = target.x - muzzle.x;
      const dy = target.y - muzzle.y;
      if (dx * direction.x <= 0 || Math.abs(direction.x) < 0.05) continue;
      // At the target's x, gravity must cover the gap below the straight barrel ray.
      const flight = Math.sqrt(2 * (dy - dx * direction.y / direction.x) / gravity);
      if (!Number.isFinite(flight) || flight <= 0 || flight > weapon.projectile.lifetime) continue;
      const speed = clamp(dx / (direction.x * flight), weapon.minSpeed, weapon.maxSpeed);
      const duration = Math.min(weapon.projectile.lifetime, dx / (direction.x * speed));
      let previous = muzzle;
      let end = muzzle;
      for (let segment = 1; segment <= this.config.trajectorySegments; segment++) {
        const t = duration * segment / this.config.trajectorySegments;
        const next = { x: muzzle.x + direction.x * speed * t, y: muzzle.y + direction.y * speed * t + gravity * t * t / 2 };
        const hit = this.controls.terrainHit(previous, next);
        end = hit ?? next;
        if (hit) break;
        previous = next;
      }
      const error = Math.hypot(end.x - target.x, end.y - target.y);
      if (error < bestError) {
        bestError = error;
        best = { angle, power: (speed - weapon.minSpeed) / (weapon.maxSpeed - weapon.minSpeed) };
      }
    }
    return best;
  }
}
