import { rocketPosition, speedForTarget, timeToReach } from './rocket-trajectory';
import { characterConfig } from '../character-config';
import type { Point, WeaponConfig } from '../weapon-config';
import type { BotSearchConfig } from './bot-config';

type Facing = -1 | 1;
export interface Shot { angle: number; power: number }

export interface ShotWorld {
  readonly weapon: WeaponConfig;
  readonly wind: number;
  readonly gravity: number;
  readonly width: number;
  readonly height: number;
  ray(angle: number, facing: Facing): { muzzle: Point; direction: Point };
  terrainHit(from: Point, to: Point): Point | undefined;
  projectileHit(from: Point, to: Point): Point | undefined;
}

const radians = Math.PI / 180;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

// Use the first intersection, so the impact stays on the incoming side of the fighter.
function hitFighter(from: Point, to: Point, target: Point, radius: number): Point | undefined {
  const dx = to.x - from.x, dy = to.y - from.y;
  const x = from.x - target.x, y = from.y - target.y;
  const length = dx * dx + dy * dy;
  const projection = x * dx + y * dy;
  const offset = x * x + y * y - radius * radius;
  if (offset <= 0) return from;
  const discriminant = projection * projection - length * offset;
  if (length === 0 || discriminant < 0) return;
  const t = (-projection - Math.sqrt(discriminant)) / length;
  if (t >= 0 && t <= 1) return { x: from.x + dx * t, y: from.y + dy * t };
}

export class BotShotSearch {
  private readonly facing: Facing;
  private readonly offset: Point;

  constructor(private readonly world: ShotWorld, private readonly config: BotSearchConfig,
    private readonly segments: number, private readonly position: Point, private readonly target: Point,
    origin: Point, facing?: Facing) {
    this.facing = facing ?? (target.x < position.x ? -1 : 1);
    this.offset = { x: position.x - origin.x, y: position.y - origin.y };
  }

  *candidates(angles: readonly number[]) {
    const { minSpeed, maxSpeed, projectile } = this.world.weapon;
    for (const angle of angles) {
      for (const offset of this.config.aimOffsets) {
        const { muzzle, direction } = this.launchRay(angle);
        const dx = this.target.x + offset * this.facing - muzzle.x;
        const dy = this.target.y + (offset === 0 ? 0 : 9) - muzzle.y;
        const solution = speedForTarget(dx, dy, direction, this.world.wind, this.world.gravity, projectile.lifetime);
        if (solution !== undefined) {
          const speed = Math.max(minSpeed, Math.min(maxSpeed, solution));
          const shot = { angle, power: (speed - minSpeed) / (maxSpeed - minSpeed) };
          yield { shot, score: this.score(shot) };
        } else {
          yield undefined;
        }
      }
    }
  }

  isSafe(shot: Shot) {
    const impact = this.impact(shot);
    return !impact || this.clearOfBlast(impact);
  }

  private clearOfBlast(impact: Point) {
    const { explosion } = this.world.weapon;
    return distance(this.position, impact) >= Math.max(explosion.damageRadius, explosion.forceRadius) + this.config.blastMargin;
  }

  score(shot: Shot) {
    const impact = this.impact(shot);
    if (!impact) return 0;
    const { explosion } = this.world.weapon;
    if (!this.clearOfBlast(impact)) return 0;
    const separation = distance(this.target, impact);
    const damage = explosion.maxDamage * (1 - separation / explosion.damageRadius);
    if (damage < this.config.minDamage) return 0;
    return damage + (this.config.knockbackBonus && this.knockout(impact, separation)
      ? this.config.knockbackBonus : 0);
  }

  private launchRay(degrees: number) {
    const { muzzle, direction } = this.world.ray(degrees * radians, this.facing);
    return { muzzle: { x: muzzle.x + this.offset.x, y: muzzle.y + this.offset.y }, direction };
  }

  private impact({ angle, power }: Shot) {
    const { muzzle, direction } = this.launchRay(angle);
    const { minSpeed, maxSpeed, projectile, explosion } = this.world.weapon;
    const launchHit = this.world.projectileHit(this.position, muzzle);
    if (launchHit) return launchHit;
    const speed = minSpeed + (maxSpeed - minSpeed) * power;
    if (direction.x * this.facing <= 0.05) return;
    const reach = (this.target.x - muzzle.x) * this.facing + explosion.damageRadius;
    if (reach <= 0) return;
    const duration = timeToReach(reach, direction.x * speed * this.facing, this.world.wind * this.facing, projectile.lifetime);
    let from = muzzle;
    for (let i = 1; i <= this.segments; i++) {
      const t = duration * i / this.segments;
      const to = rocketPosition(muzzle, direction.x * speed, direction.y * speed, this.world.wind, this.world.gravity, t);
      const terrain = this.world.projectileHit(from, to);
      const end = terrain ?? to;
      const radius = characterConfig.radius + projectile.radius;
      let impact = terrain;
      for (const offset of [0, -characterConfig.halfSegment, characterConfig.halfSegment]) {
        const part = { x: this.target.x, y: this.target.y + offset };
        const hit = hitFighter(from, end, part, radius);
        if (hit && (!impact || distance(from, hit) < distance(from, impact))) impact = hit;
      }
      if (impact) return impact;
      from = to;
    }
  }

  private knockout(impact: Point, separation: number) {
    const { forceRadius, impulseSpeed, cutRadius } = this.world.weapon.explosion;
    if (separation <= 0 || separation >= forceRadius) return false;
    const force = impulseSpeed * (1 - separation / forceRadius);
    const vx = force * (this.target.x - impact.x) / separation;
    const vy = force * ((this.target.y - impact.y) / separation - 0.25);
    const { radius, halfSegment, gravity, respawnMargin } = characterConfig;
    const feet = radius + halfSegment;
    let from = { x: this.target.x, y: this.target.y + feet };
    for (let i = 1; i <= 12; i++) {
      const t = i * 0.1;
      const to = { x: this.target.x + vx * t, y: this.target.y + feet + vy * t + gravity * t * t / 2 };
      const ground = this.world.terrainHit(from, to);
      // Terrain within the blast crater is removed before the impulse is applied.
      if (ground && distance(ground, impact) > cutRadius - radius) return false;
      if (to.x < -respawnMargin || to.x > this.world.width + respawnMargin ||
          to.y > this.world.height + respawnMargin + feet) return true;
      from = to;
    }
    return false;
  }
}

// The timed throw is planned along an unobstructed arc. Bounced shots remain
// possible for players, but a bot doesn't rely on a predicted terrain bounce.
export function timedThrowImpact(world: ShotWorld, shot: Shot, facing: Facing, position: Point, segments: number) {
  const { weapon } = world;
  const { projectile } = weapon;
  if (projectile.mode !== 'throwable') return;
  const { muzzle, direction } = world.ray(shot.angle * radians, facing);
  if (world.projectileHit(position, muzzle)) return;
  const speed = weapon.minSpeed + (weapon.maxSpeed - weapon.minSpeed) * shot.power;
  const { fuseSeconds, linearDamping } = projectile.throwable;
  const traveled = (time: number) => linearDamping ? -Math.expm1(-linearDamping * time) / linearDamping : time;
  let from = muzzle;
  for (let i = 1; i <= segments; i++) {
    const time = fuseSeconds * i / segments;
    const distance = traveled(time);
    const drop = linearDamping ? world.gravity * (time - distance) / linearDamping : world.gravity * time * time / 2;
    const to = { x: muzzle.x + speed * direction.x * distance, y: muzzle.y + speed * direction.y * distance + drop };
    if (world.projectileHit(from, to)) return;
    from = to;
  }
  return from;
}

export function* planTimedThrow(world: ShotWorld, position: Point, target: Point, facing: Facing,
  angles: readonly number[], segments: number, margin: number): Generator<void, Shot | undefined, void> {
  const { weapon } = world;
  const { projectile } = weapon;
  if (projectile.mode !== 'throwable') return;
  const { fuseSeconds, linearDamping } = projectile.throwable;
  const travel = linearDamping ? -Math.expm1(-linearDamping * fuseSeconds) / linearDamping : fuseSeconds;
  let best: Shot | undefined;
  let error = weapon.explosion.damageRadius * 0.65;
  for (const angle of angles) {
    yield;
    const { muzzle, direction } = world.ray(angle * radians, facing);
    if (Math.abs(direction.x) < 0.05) continue;
    const speed = (target.x - muzzle.x) / (direction.x * travel);
    if (speed < weapon.minSpeed || speed > weapon.maxSpeed) continue;
    const shot = { angle, power: (speed - weapon.minSpeed) / (weapon.maxSpeed - weapon.minSpeed) };
    const impact = timedThrowImpact(world, shot, facing, position, segments);
    if (!impact || distance(position, impact) < weapon.explosion.forceRadius + margin) continue;
    const miss = distance(target, impact);
    if (miss < error) {
      best = shot;
      error = miss;
    }
  }
  return best;
}
