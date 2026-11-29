import { launchSpeed, powerForSpeed, weaponCharge } from '../weapon-charge';
import { rocketPosition, speedForTarget, timeToReach } from './rocket-trajectory';
import { characterConfig } from '../character-config';
import type { Point, ProjectileWeaponConfig, WeaponConfig } from '../weapon-config';
import type { BotSearchConfig } from './bot-config';

type Facing = -1 | 1;
export interface Shot { angle: number; power: number; purpose?: 'breach' | 'teleport' }

export interface ShotWorld {
  readonly weapon: ProjectileWeaponConfig & Pick<WeaponConfig, 'held'>;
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

  constructor(private readonly world: ShotWorld, private readonly config: BotSearchConfig | undefined,
    private readonly segments: number, private readonly position: Point, private readonly target: Point,
    origin: Point, facing?: Facing) {
    this.facing = facing ?? (target.x < position.x ? -1 : 1);
    this.offset = { x: position.x - origin.x, y: position.y - origin.y };
  }

  *candidates(angles: readonly number[]) {
    const { projectile } = this.world.weapon;
    const { minSpeed, maxSpeed } = weaponCharge;
    for (const angle of angles) {
      for (const offset of this.config?.aimOffsets ?? [0]) {
        const { muzzle, direction } = this.launchRay(angle);
        const dx = this.target.x + offset * this.facing - muzzle.x;
        const dy = this.target.y + (offset === 0 ? 0 : 9) - muzzle.y;
        const solution = speedForTarget(dx, dy, direction, this.world.wind, this.world.gravity, projectile.lifetime);
        if (solution !== undefined) {
          const speed = Math.max(minSpeed, Math.min(maxSpeed, solution));
          const shot = { angle, power: powerForSpeed(speed) };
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
    return !!explosion && distance(this.position, impact) >= Math.max(explosion.damageRadius, explosion.forceRadius) + (this.config?.blastMargin ?? 8);
  }

  score(shot: Shot) {
    const impact = this.impact(shot);
    if (!impact) return 0;
    const { explosion } = this.world.weapon;
    if (!explosion || !this.clearOfBlast(impact)) return 0;
    const separation = distance(this.target, impact);
    const damage = explosion.maxDamage * (1 - separation / explosion.damageRadius);
    if (damage < (this.config?.minDamage ?? 0)) return 0;
    return damage + (this.config?.knockbackBonus && this.knockout(impact, separation)
      ? this.config.knockbackBonus : 0);
  }

  private launchRay(degrees: number) {
    const { muzzle, direction } = this.world.ray(degrees * radians, this.facing);
    return { muzzle: { x: muzzle.x + this.offset.x, y: muzzle.y + this.offset.y }, direction };
  }

  impact({ angle, power }: Shot) {
    const { muzzle, direction } = this.launchRay(angle);
    const { projectile, explosion } = this.world.weapon;
    if (!explosion) return;
    const launchHit = this.world.projectileHit(this.position, muzzle);
    if (launchHit) return launchHit;
    const speed = launchSpeed(power);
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
    const { explosion } = this.world.weapon;
    if (!explosion) return false;
    const { forceRadius, impulseSpeed, cutRadius } = explosion;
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

export interface ThrowWorld extends ShotWorld {
  throwTerrainHit(from: Point, to: Point): { position: Point; normalX: number; normalY: number } | undefined;
}

export function restingThrowImpact(world: ThrowWorld, shot: Shot, facing: Facing, position: Point) {
  const { projectile } = world.weapon;
  if (projectile.mode !== 'throwable') return;
  const { muzzle, direction } = world.ray(shot.angle * radians, facing);
  const sticky = projectile.throwable.stickToTerrain;
  const launchHit = world.throwTerrainHit(position, muzzle);
  if (launchHit) return sticky ? launchHit.position : undefined;
  const speed = launchSpeed(shot.power);
  let vx = speed * direction.x, vy = speed * direction.y;
  let from = muzzle;
  // Coarse terrain sweeps estimate landing; the real shot always uses Rapier.
  const step = 0.08;
  const contactDamping = 1 / (1 + projectile.throwable.contactLinearDamping * step);
  let damping = 1;
  for (let time = 0; time < projectile.lifetime; time += step) {
    vx *= damping;
    const nextVy = (vy + world.gravity * step) * damping;
    const to = { x: from.x + vx * step, y: from.y + (vy + nextVy) * step / 2 };
    vy = nextVy;
    const hit = world.throwTerrainHit(from, to);
    if (hit) {
      if (sticky) return hit.position;
      damping = contactDamping;
      const { normalX: nx, normalY: ny } = hit;
      const normalSpeed = vx * nx + vy * ny;
      const normalBounce = -Math.min(0, normalSpeed) * projectile.restitution;
      vx = 0.68 * (vx - normalSpeed * nx) + normalBounce * nx;
      vy = 0.68 * (vy - normalSpeed * ny) + normalBounce * ny;
      if (ny < -0.6 && Math.hypot(vx, vy) < 20) return hit.position;
      from = { x: hit.position.x + nx * 0.3, y: hit.position.y + ny * 0.3 };
    } else {
      if (to.x < -40 || to.x > world.width + 40 || to.y > world.height + 40) return;
      from = to;
    }
  }
  return sticky || world.weapon.teleport ? undefined : from;
}

export function throwSafetyRadius(world: ThrowWorld) {
  const { explosion, fragments } = world.weapon;
  if (!explosion) return 0;
  if (!fragments) return explosion.forceRadius;
  // Estimate the widest same-height arc, then include the secondary blast.
  const spread = fragments.speed ** 2 / Math.max(1, world.gravity);
  return Math.max(explosion.forceRadius, spread + fragments.explosion.forceRadius);
}

export function* planRestingThrow(world: ThrowWorld, position: Point, target: Point, facing: Facing,
  angles: readonly number[], margin: number): Generator<void, { shot: Shot; score: number }[], void> {
  const { explosion } = world.weapon;
  if (!explosion) return [];
  const safetyRadius = throwSafetyRadius(world);
  const best: { shot: Shot; score: number }[] = [];
  const error = explosion.damageRadius * 0.65;
  for (const angle of angles) {
    for (const power of [0.05, 0.25, 0.5, 0.75, 1]) {
      yield;
      const shot = { angle, power };
      const impact = restingThrowImpact(world, shot, facing, position);
      if (!impact || distance(position, impact) < safetyRadius + margin) continue;
      const miss = distance(target, impact);
      if (miss < error) {
        best.push({ shot, score: error - miss });
        best.sort((a, b) => b.score - a.score);
        if (best.length > 3) best.pop();
      }
    }
  }
  return best;
}
