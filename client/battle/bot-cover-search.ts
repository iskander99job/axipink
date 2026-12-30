import { blastDamage } from '../../shared/game/battle/damage-system';
import type { Blast } from '../../shared/game/battle/damage-system';
import { rocketPosition } from './rocket-trajectory';
import { rocketWindAcceleration, windConfig } from '../../shared/game/battle/wind-config';
import { characterConfig } from '../../shared/game/character/character-config';
import type { Point } from '../../shared/game/weapons/weapon-config';
import type { BotConfig } from '../../shared/game/battle/bot-config';
import type { ShotWorld } from './bot-shot-search';

export type Facing = -1 | 1;
export type MoveKind = 'walk' | 'jump' | 'backflip';
export interface BotMove { kind: MoveKind; direction: Facing; destination: Point }

export interface CoverWorld extends Omit<ShotWorld, 'ray' | 'wind'> {
  destination(direction: Facing, kind: MoveKind, walkSteps?: number): Point | undefined;
}

const coveredDamage = 10;
const safetyTolerance = 4;
const walkProbeDistance = 16;
const walkSpeed = characterConfig.walkSpeed * 0.8;
const jumpBudget = 1.1;

export function retreatMoveSeconds(kind: MoveKind, distance: number) {
  return kind === 'walk' ? distance / walkSpeed : jumpBudget;
}

export function* findCover(world: CoverWorld, tactic: BotConfig['retreat'], origin: Point, opponent: Point,
  seconds: number, random: () => number, lastHit?: Blast, preferredDirection?: Facing, allowReverse = false):
  Generator<void, BotMove | undefined, number> {
  // Let Rapier refresh its queries after a terrain rebuild.
  let remaining = yield;
  const thorough = tactic === 'ballistic';
  const current = exposure(world, origin, opponent, tactic);
  const repeatDamage = (position: Point) => lastHit ? blastDamage(position, lastHit.origin, lastHit.profile) : 0;
  const currentRepeat = repeatDamage(origin);
  const away: Facing = opponent.x < origin.x ? 1 : -1;
  const first = preferredDirection ?? away;
  const directions: readonly Facing[] = preferredDirection && !allowReverse ? [first] : [first, first === 1 ? -1 : 1];
  const walkDistances = tactic === 'simple' ? [1, 3] : thorough ? [2, 5, 8] : [1, 2, 3, 4, 6, 8];
  const probes: { kind: MoveKind; steps: number }[] = walkDistances.map((steps) => ({ kind: 'walk', steps }));
  if (tactic !== 'simple') probes.push({ kind: 'jump', steps: 0 });
  if (thorough) probes.push({ kind: 'backflip', steps: 0 });

  const candidates: { move: BotMove; score: number; repeat: number }[] = [];
  let ticksLeft = probes.length * directions.length;
  for (const { kind, steps } of probes) {
    for (const direction of directions) {
      // Allow the remaining queries to finish before committing to this move.
      const budget = remaining - (ticksLeft-- + 2) * seconds;
      const minimumTime = retreatMoveSeconds(kind, walkProbeDistance);
      const destination = budget >= minimumTime ? world.destination(direction, kind, steps) : undefined;
      if (destination) {
        const shift = (destination.x - origin.x) * direction;
        const time = retreatMoveSeconds(kind, shift);
        if (shift > 2 && time <= budget) {
          const next = exposure(world, destination, opponent, tactic);
          const repeat = repeatDamage(destination);
          const keepsCover = current.direct > coveredDamage || next.direct <= current.direct + safetyTolerance;
          const safe = keepsCover && next.footing <= current.footing && next.score <= current.score + safetyTolerance;
          const improves = next.score + repeat < current.score + currentRepeat - 1;
          const avoidsRepeat = repeat < currentRepeat && next.score <= current.score + 2;
          const comparablePosition = shift >= walkProbeDistance && repeat <= currentRepeat &&
            next.direct <= current.direct + safetyTolerance && next.score <= current.score + 1;
          if (safe && (improves || avoidsRepeat || comparablePosition)) {
            candidates.push({ move: { kind, direction, destination }, score: next.score + repeat + time, repeat });
          }
        }
      }
      remaining = yield;
    }
  }

  if (candidates.length === 0) return;
  const continuing = candidates.filter(({ move }) => move.direction === preferredDirection);
  const eligible = continuing.length > 0 ? continuing : candidates;
  const best = Math.min(...eligible.map(({ score }) => score));
  const comparable = eligible.filter(({ score }) => score <= best + 2);
  const leastRepeat = Math.min(...comparable.map(({ repeat }) => repeat));
  const choices = comparable.filter(({ repeat }) => repeat === leastRepeat);
  return choices[Math.floor(random() * choices.length)].move;
}

function exposure(world: CoverWorld, position: Point, opponent: Point, tactic: BotConfig['retreat']) {
  const thorough = tactic === 'ballistic';
  const sign = position.x < opponent.x ? -1 : 1;
  const muzzle = { x: opponent.x + sign * Math.min(14, Math.abs(position.x - opponent.x) * 0.5), y: opponent.y - 5 };
  const { maxDamage, damageRadius } = world.weapon.explosion;
  const damageAt = (impact: Point) => maxDamage * Math.max(0, 1 - Math.hypot(position.x - impact.x, position.y - impact.y) / damageRadius);
  const direct = world.projectileHit(muzzle, position);
  const directDamage = direct ? damageAt(direct) : maxDamage;
  const edge = Math.min(position.x, world.width - position.x, world.height - position.y);
  let footingRisk = Math.max(0, 32 - edge);
  if (tactic === 'simple' || (!thorough && !direct)) {
    return { score: directDamage + footingRisk, direct: directDamage, footing: footingRisk };
  }

  const { minSpeed, maxSpeed, projectile } = world.weapon;
  let peak = directDamage;
  let total = directDamage;
  let count = 1;
  const dx = position.x - muzzle.x;
  const dy = position.y - muzzle.y;
  // Sample plausible wind values within the existing arc budget. The next turn has no wind roll yet.
  const tailwind = sign > 0 ? windConfig.max : windConfig.min;
  const headwind = sign > 0 ? windConfig.min : windConfig.max;
  const directTime = Math.max(0.4, Math.hypot(dx, dy) / (maxSpeed * 0.9));
  const scenarios = thorough
    ? [[0.8, tailwind], [1.4, headwind], [2.2, 0], [3, tailwind]]
    : [[directTime, tailwind], [directTime, headwind]];
  const segments = thorough ? 12 : 6;
  for (const [time, level] of scenarios) {
    const wind = rocketWindAcceleration(level);
    const vx = dx / time - wind * time / 2;
    const vy = dy / time - world.gravity * time / 2;
    const speed = Math.hypot(vx, vy);
    if ((thorough && vy >= 0) || vx * sign <= 0 || time > projectile.lifetime || speed < minSpeed || speed > maxSpeed) continue;

    let from = muzzle;
    let impact = position;
    for (let segment = 1; segment <= segments; segment++) {
      const t = time * segment / segments;
      const to = rocketPosition(muzzle, vx, vy, wind, world.gravity, t);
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

  if (!thorough) return { score: peak + footingRisk, direct: directDamage, footing: footingRisk };

  const { halfSegment, radius } = characterConfig;
  for (const offset of [-20, 20]) {
    const from = { x: position.x + offset, y: position.y + halfSegment + radius - 6 };
    if (!world.terrainHit(from, { x: from.x, y: from.y + 38 })) footingRisk += 8;
  }
  return { score: peak * 0.65 + 0.35 * total / count + footingRisk, direct: directDamage, footing: footingRisk };
}
