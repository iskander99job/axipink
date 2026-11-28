import { characterConfig } from '../character-config';
import type { Point } from '../weapon-config';
import type { BotConfig } from './bot-config';
import type { ShotWorld } from './bot-shot-search';

export type Facing = -1 | 1;
export type MoveKind = 'walk' | 'jump' | 'backflip';
export interface BotMove { kind: MoveKind; direction: Facing; destination: Point }

export interface CoverWorld extends Omit<ShotWorld, 'ray'> {
  destination(direction: Facing, kind: MoveKind, walkSteps?: number): Point | undefined;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const coveredDamage = 10;
const jumpBudget = 1.1;

export function* findCover(world: CoverWorld, tactic: BotConfig['retreat'], origin: Point, opponent: Point,
  remaining: number): Generator<void, BotMove | undefined, void> {
  // Let Rapier refresh its queries if the previous step rebuilt terrain after an impact.
  yield;
  const thorough = tactic === 'ballistic';
  const current = exposure(world, origin, opponent, thorough);
  const away: Facing = opponent.x < origin.x ? 1 : -1;
  if (tactic === 'simple') {
    if (current <= coveredDamage || remaining < 1) return;
    const destination = world.destination(away, 'walk');
    if (destination) return { kind: 'walk', direction: away, destination };
    return;
  }
  if (current <= (thorough ? 4 : coveredDamage)) return;

  let best: BotMove | undefined;
  let bestScore = current;
  const directions: readonly Facing[] = [away, away === 1 ? -1 : 1];
  const kinds: readonly MoveKind[] = thorough ? ['walk', 'jump', 'backflip'] : ['walk', 'jump'];
  const walkDistances = thorough ? [2, 5, 8] : [1, 2, 3, 4, 6, 8];
  const walkSpeed = characterConfig.walkSpeed * 0.8;
  // Reserve time for the fixed-step search and for slowing down on slopes.
  const budget = remaining - 0.35;
  for (const kind of kinds) {
    const steps = kind === 'walk' ? walkDistances : [0];
    for (const slots of steps) {
      if ((kind === 'walk' ? slots * 16 / walkSpeed : jumpBudget) > budget) continue;
      for (const direction of directions) {
        const destination = world.destination(direction, kind, slots);
        if (destination) {
          const time = kind === 'walk' ? Math.abs(destination.x - origin.x) / walkSpeed : jumpBudget;
          const danger = exposure(world, destination, opponent, thorough);
          // Medium prefers the closest viable shield, then falls back to lower exposure.
          const score = !thorough && danger <= coveredDamage ? time : danger + 2 + time * 3;
          if (score < bestScore) {
            bestScore = score;
            best = { kind, direction, destination };
          }
        }
        yield;
      }
    }
  }
  return best;
}

function exposure(world: CoverWorld, position: Point, opponent: Point, thorough: boolean) {
  const sign = position.x < opponent.x ? -1 : 1;
  const muzzle = { x: opponent.x + sign * Math.min(14, Math.abs(position.x - opponent.x) * 0.5), y: opponent.y - 5 };
  const { maxDamage, damageRadius } = world.weapon.explosion;
  const damageAt = (impact: Point) => maxDamage * Math.max(0, 1 - distance(position, impact) / damageRadius);
  const direct = world.projectileHit(muzzle, position);
  const directDamage = direct ? damageAt(direct) : maxDamage;
  if (!thorough) return directDamage;

  const { minSpeed, maxSpeed, projectile } = world.weapon;
  let peak = directDamage;
  let total = directDamage;
  let count = 1;
  const dx = position.x - muzzle.x;
  const dy = position.y - muzzle.y;
  for (const time of [0.8, 1.4, 2.2, 3]) {
    const vx = dx / time;
    const vy = dy / time - world.gravity * time / 2;
    const speed = Math.hypot(vx, vy);
    if (vy >= 0 || time > projectile.lifetime || speed < minSpeed || speed > maxSpeed) continue;

    let from = muzzle;
    let impact = position;
    for (let segment = 1; segment <= 12; segment++) {
      const t = time * segment / 12;
      const to = { x: muzzle.x + vx * t, y: muzzle.y + vy * t + world.gravity * t * t / 2 };
      const hit = world.projectileHit(from, to);
      if (hit) {
        impact = hit;
        break;
      }
      from = to;
    }
    const damage = damageAt(impact);
    peak = Math.max(peak, damage);
    total += damage;
    count++;
  }

  const { halfSegment, radius } = characterConfig;
  const edge = Math.min(position.x, world.width - position.x, world.height - position.y);
  let footingRisk = Math.max(0, 32 - edge);
  for (const offset of [-20, 20]) {
    const from = { x: position.x + offset, y: position.y + halfSegment + radius - 6 };
    if (!world.terrainHit(from, { x: from.x, y: from.y + 38 })) footingRisk += 8;
  }
  return peak * 0.65 + 0.35 * total / count + footingRisk;
}
