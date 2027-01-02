import { blastDamage } from '../../shared/game/battle/damage-system';
import { rocketPosition, speedForTarget, timeToReach } from './rocket-trajectory';
import { characterConfig } from '../../shared/game/character/character-config';
import type { Point, bazookaAt } from '../../shared/game/weapons/weapon-config';
import type { BotSearchConfig } from '../../shared/game/battle/bot-config';

type Facing = -1 | 1;
export interface Shot { angle: number; power: number }
interface Impact { point: Point; terrain: boolean; advancing: boolean }

export interface ShotWorld {
  readonly weapon: ReturnType<typeof bazookaAt>;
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

  *solutions(angles: readonly number[]) {
    const { minSpeed, maxSpeed, projectile } = this.world.weapon;
    for (const angle of angles) {
      for (const offset of this.config.aimOffsets) {
        const { muzzle, direction } = this.launchRay(angle);
        const dx = this.target.x + offset * this.facing - muzzle.x;
        const dy = this.target.y + (offset === 0 ? 0 : 9) - muzzle.y;
        const solution = speedForTarget(dx, dy, direction, this.world.wind, this.world.gravity, projectile.lifetime);
        if (solution !== undefined) {
          const speed = Math.max(minSpeed, Math.min(maxSpeed, solution));
          yield { angle, power: (speed - minSpeed) / (maxSpeed - minSpeed) };
        } else {
          yield undefined;
        }
      }
    }
  }

  evaluate(shot: Shot, requireObstacle = false) {
    const impact = this.impact(shot);
    if (!impact || !this.clearOfBlast(impact.point)) {
      return { safe: !impact, damage: 0, obstacle: 0 };
    }
    const { explosion } = this.world.weapon;
    const separation = distance(this.target, impact.point);
    const damage = blastDamage(this.target, impact.point, explosion);
    const score = damage >= this.config.minDamage
      ? damage + (this.config.knockbackBonus && this.knockout(impact.point, separation) ? this.config.knockbackBonus : 0)
      : 0;
    return { safe: true, damage: score, obstacle: (!score || requireObstacle) ? this.obstacleScore(impact) : 0 };
  }

  private obstacleScore({ point, terrain, advancing }: Impact) {
    const progress = (point.x - this.position.x) * this.facing;
    const span = (this.target.x - this.position.x) * this.facing;
    if (!terrain || !advancing || progress <= 0 || progress >= span ||
        point.x < 0 || point.x > this.world.width || point.y < 0 || point.y >= this.world.height) return 0;

    // A horizontal probe toward the body-height lane distinguishes a wall
    // inside the crater from the flat ground a missed rocket can land on.
    const { cutRadius } = this.world.weapon.explosion;
    const laneY = this.position.y + (this.target.y - this.position.y) * progress / span;
    const offset = Math.abs(point.y - laneY);
    if (point.y > laneY + cutRadius) return 0;
    const probeY = point.y < laneY - cutRadius / 2 ? point.y + cutRadius / 2 : Math.min(laneY, point.y - 8);
    if (!this.world.terrainHit({ x: point.x - this.facing * cutRadius / 2, y: probeY },
      { x: point.x + this.facing * cutRadius / 2, y: probeY })) return 0;
    return 1 + progress / span + Math.max(0, 1 - offset / cutRadius);
  }

  private clearOfBlast(impact: Point) {
    const { explosion } = this.world.weapon;
    return distance(this.position, impact) >= Math.max(explosion.damageRadius, explosion.forceRadius) + this.config.blastMargin;
  }

  private launchRay(degrees: number) {
    const { muzzle, direction } = this.world.ray(degrees * radians, this.facing);
    return { muzzle: { x: muzzle.x + this.offset.x, y: muzzle.y + this.offset.y }, direction };
  }

  private impact({ angle, power }: Shot): Impact | undefined {
    const { muzzle, direction } = this.launchRay(angle);
    const { minSpeed, maxSpeed, projectile, explosion } = this.world.weapon;
    const speed = minSpeed + (maxSpeed - minSpeed) * power;
    const reach = Math.max(explosion.damageRadius, (this.target.x - muzzle.x) * this.facing + explosion.damageRadius);
    const duration = timeToReach(reach, direction.x * speed * this.facing, this.world.wind * this.facing, projectile.lifetime);
    const interval = Math.max(1 / 60, duration / this.segments);
    const radius = characterConfig.radius + projectile.radius;
    const targetParts = [this.target, { x: this.target.x, y: this.target.y - characterConfig.halfSegment },
      { x: this.target.x, y: this.target.y + characterConfig.halfSegment }];
    const firstHit = (from: Point, to: Point, returning = false): Impact | undefined => {
      const terrain = this.world.projectileHit(from, to);
      const end = terrain ?? to;
      let point = terrain;
      for (const part of targetParts) {
        const hit = hitFighter(from, end, part, radius);
        if (hit && (!point || distance(from, hit) < distance(from, point))) point = hit;
      }
      if (returning) {
        for (const offset of [0, -characterConfig.halfSegment, characterConfig.halfSegment]) {
          const hit = hitFighter(from, end, { x: this.position.x, y: this.position.y + offset }, radius);
          if (hit && (!point || distance(from, hit) < distance(from, point))) point = hit;
        }
      }
      if (point) return { point, terrain: point === terrain, advancing: (to.x - from.x) * this.facing > 0 };
    };

    const launch = firstHit(this.position, muzzle);
    if (launch) return launch;
    const keepsAdvancing = direction.x * speed * this.facing +
      Math.min(0, this.world.wind * this.facing) * projectile.lifetime > 0;
    let from = muzzle;
    for (let t = interval; ; t += interval) {
      const to = rocketPosition(muzzle, direction.x * speed, direction.y * speed, this.world.wind, this.world.gravity,
        Math.min(t, projectile.lifetime));
      const hit = firstHit(from, to, (to.x - from.x) * this.facing < 0);
      if (hit) return hit;
      if (keepsAdvancing && (to.x - muzzle.x) * this.facing >= reach) return;
      if (t >= projectile.lifetime || to.x < -220 || to.x > this.world.width + 220 ||
          to.y > this.world.height + 220 || to.y < -600) return;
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
