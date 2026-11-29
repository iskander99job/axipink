import { characterConfig } from '../character-config';
import { powerForSpeed, weaponCharge } from '../weapon-charge';
import type { CharacterCommand } from '../character-controller';
import { defaultWeapon, drill, drillId, dynamite, dynamiteId, maxAimAngle, minAimAngle, shotgun, shotgunId, uzi, uziId } from '../weapon-config';
import type { Point } from '../weapon-config';
import { BotBreachSearch } from './bot-breach-search';
import { findCover } from './bot-cover-search';
import type { BotMove, CoverWorld, Facing } from './bot-cover-search';
import { rocketPosition, speedForTarget, timeToReach } from './rocket-trajectory';
import { BotShotSearch, planRestingThrow, restingThrowImpact, throwSafetyRadius } from './bot-shot-search';
import type { Shot, ThrowWorld } from './bot-shot-search';
import type { BotConfig } from './bot-config';

interface TacticalShot { weapon: string; shot: Shot }

interface BotPlan { shot?: Shot; move?: BotMove }

interface BotControls extends ThrowWorld, CoverWorld {
  readonly position: Point;
  readonly target: Point;
  readonly facing: Facing;
  readonly terrainRevision: number;
  readonly grounded: boolean;
  readonly settled: boolean;
  readonly ready: boolean;
  readonly aimDegrees: number;
  readonly power: number;
  shotgunHits(angle: number, facing: Facing): number;
  uziHits(angle: number, facing: Facing): boolean;
  dynamitePlacement(): (Point & { normalY: number }) | undefined;
  fireInstant(): boolean;
  readonly teleportInFlight: boolean;
  teleportLanding(impact: Point): Point | undefined;
  canWalk(direction: Facing): boolean;
  face(direction: Facing): boolean;
  aim(degrees: number): boolean;
  equip(id: string): boolean;
  charge(): boolean;
  fire(): void;
  cancelCharge(): void;
}

interface RetreatPlan {
  revision: number;
  origin: Point;
  target: Point;
  search?: ReturnType<typeof findCover>;
  move?: BotMove;
  jumpUntil?: number;
}

const positionTolerance = 12;
const positionDistance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const idle: CharacterCommand = { direction: 0 };
const radians = Math.PI / 180;
const dynamiteRetreatDistance = Math.max(dynamite.explosion.forceRadius, dynamite.explosion.damageRadius,
  dynamite.explosion.cutRadius) + 4;
const hitscanAimOffsets = [0, -2, 2, -5, 5, -9, 9, -15, 15, -25, 25, -40, 40];
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export class BotController {
  private phase: 'wait' | 'relocate' | 'plan' | 'aim' | 'charge' | 'fired' | 'tactics' | 'hold' = 'wait';
  private elapsed = 0;
  private teleportPause?: number;
  private dynamiteRetreat?: { direction: Facing; position: Point };
  private delay = 0;
  private walkUntil = 0;
  private shot?: Shot;
  private search?: Generator<void, BotPlan, void>;
  private move?: BotMove;
  private relocations = 0;
  private readonly checkedPositions: Point[] = [];
  private readonly unreachablePositions: Point[] = [];
  private readonly checkedPreviews: Point[] = [];
  private planningOrigin?: Point;
  private progressAt = 0;
  private progressX = 0;
  private closeWeaponsTried = false;
  private grenadeSearches = 0;
  private cover?: RetreatPlan;
  private coverAttempts = 0;
  private grenadeTried = false;
  // Kept across turns so the next plan can try the newly opened route.
  private breachRevision?: number;
  private tacticsTried = false;
  private tactics?: Generator<void, TacticalShot | undefined, void>;
  private grenadeSearch?: ReturnType<typeof planRestingThrow>;

  constructor(private readonly config: BotConfig, private readonly controls: BotControls,
    private readonly random = Math.random) {
    this.reset();
  }

  reset() {
    this.dynamiteRetreat = undefined;
    this.elapsed = 0;
    this.teleportPause = undefined;
    this.delay = this.config.delay[0] + this.random() * (this.config.delay[1] - this.config.delay[0]);
    this.shot = undefined;
    this.search = undefined;
    this.move = undefined;
    this.relocations = 0;
    this.checkedPositions.length = this.unreachablePositions.length = this.checkedPreviews.length = 0;
    this.grenadeSearches = 0;
    this.beginPosition();
    this.cover = undefined;
    this.coverAttempts = 0;
    this.tacticsTried = false;
    this.tactics = undefined;
    this.grenadeSearch = undefined;
  }

  private beginPosition() {
    this.planningOrigin = undefined;
    this.closeWeaponsTried = this.grenadeTried = false;
    this.phase = 'wait';
  }

  private retry() {
    const throwable = this.controls.weapon.projectile.mode === 'throwable';
    this.controls.cancelCharge();
    this.controls.equip(defaultWeapon);
    const wasTactical = !!this.shot?.purpose;
    this.shot = undefined;
    if (wasTactical) {
      this.phase = 'hold';
      return;
    }
    if (throwable) {
      this.phase = 'wait';
      return;
    }
    this.beginTactics();
  }

  private knownPosition(position: Point) {
    return this.checkedPositions.some((point) => positionDistance(point, position) < positionTolerance) ||
      this.unreachablePositions.some((point) => positionDistance(point, position) < positionTolerance);
  }

  private positionGain(origin: Point, destination: Point, target: Point) {
    // Prefer shortening the shot. A modest climb can also make it worthwhile.
    return positionDistance(origin, target) - positionDistance(destination, target) +
      Math.min(24, Math.max(0, origin.y - destination.y)) * 0.5;
  }

  private advanceOrTactics(direction: Facing, allowJump = true): CharacterCommand {
    const controls = this.controls;
    if (this.relocations < this.config.relocationLimit) {
      const kinds = allowJump ? ['walk', 'jump'] as const : ['walk'] as const;
      for (const kind of kinds) {
        const destination = controls.destination(direction, kind, this.config.search ? 3 : 2);
        if (destination && !this.knownPosition(destination) &&
            this.positionGain(controls.position, destination, controls.target) >= positionTolerance) {
          return this.startMove({ direction, kind, destination });
        }
      }
    }
    return allowJump ? this.beginTactics() : idle;
  }

  private beginTactics(): CharacterCommand {
    this.search = undefined;
    this.grenadeSearch = undefined;
    this.phase = this.tacticsTried ? 'hold' : 'tactics';
    return idle;
  }

  step(seconds: number): CharacterCommand {
    const controls = this.controls;
    if (controls.teleportInFlight || this.phase === 'hold') return idle;
    if (this.phase === 'fired') {
      if (!controls.weapon.teleport) {
        this.phase = 'hold';
        return idle;
      }
      if (!controls.settled) {
        this.teleportPause = undefined;
        return idle;
      }
      if (this.teleportPause === undefined) {
        this.teleportPause = 0.8 + this.random() * 0.4;
        return idle;
      }
      this.teleportPause -= seconds;
      if (this.teleportPause > 1e-9) return idle;
      this.teleportPause = undefined;
      if (!controls.equip(defaultWeapon)) {
        this.phase = 'hold';
        return idle;
      }
      this.shot = undefined;
      if (this.planningOrigin && positionDistance(controls.position, this.planningOrigin) >= positionTolerance) {
        this.beginPosition();
      } else {
        this.phase = 'wait';
      }
    }
    this.elapsed += seconds;
    if (this.elapsed >= this.config.actionLimit) {
      controls.cancelCharge();
      this.tactics = this.grenadeSearch = this.search = undefined;
      this.phase = 'hold';
      return idle;
    }
    const facing = controls.target.x < controls.position.x ? -1 : 1;
    if (this.elapsed < this.delay) return idle;
    if (this.phase === 'relocate') return this.relocate();
    if (!controls.ready) return idle;
    if (this.phase === 'wait' && !this.tacticsTried && this.elapsed >= this.config.actionLimit - 4) {
      this.beginTactics();
      return idle;
    }
    if (this.phase === 'tactics') return this.stepTactics(facing);

    if (this.phase === 'wait' && !this.planningOrigin) {
      if (!controls.grounded) return idle;
      if (this.knownPosition(controls.position)) return this.beginTactics();
      this.planningOrigin = { ...controls.position };
      this.checkedPositions.push(this.planningOrigin);
    }
    if (this.phase === 'wait' && !this.closeWeaponsTried && !this.grenadeSearch) {
      this.closeWeaponsTried = true;
      const breachRevision = this.breachRevision;
      this.breachRevision = undefined;
      if (this.tryDynamite(facing) || this.tryShotgun(facing) || this.tryUzi(facing)) return idle;
      if (breachRevision !== undefined && breachRevision !== controls.terrainRevision) {
        const approach = this.advanceOrTactics(facing, false);
        if (this.move) return approach;
      }
    }

    if (this.phase === 'wait' && !this.grenadeTried) {
      if (!controls.grounded && (this.config.search || controls.weapon.projectile.mode === 'throwable')) return idle;
      this.grenadeTried = true;
      const range = Math.abs(controls.target.x - controls.position.x);
      if (controls.grounded && range > 90 && range < 500 && this.grenadeSearches < 2) {
        this.grenadeSearches++;
        this.grenadeSearch = this.planThrow(facing, range);
      } else {
        controls.equip(defaultWeapon);
      }
    }
    if (this.grenadeSearch) {
      const result = this.grenadeSearch.next();
      if (!result.done) return idle;
      this.grenadeSearch = undefined;
      if (result.value) {
        this.shot = result.value;
        this.phase = 'plan';
      } else {
        controls.equip(defaultWeapon);
      }
    }

    if (this.config.search && this.phase === 'wait') {
      if (!controls.grounded) return idle;
      this.search ??= this.planPositions({ ...controls.position }, { ...controls.target }, this.relocations < this.config.relocationLimit);
      const plan = this.search.next();
      if (!plan.done) return idle;
      this.search = undefined;
      const { shot, move } = plan.value;
      if (move) return this.startMove(move);
      if (!shot) return this.beginTactics();
      this.shot = shot;
      this.phase = 'plan';
    }

    if (this.phase === 'wait') {
      const far = Math.abs(controls.target.x - controls.position.x) > this.config.approachDistance;
      const approachFirst = far && this.relocations < this.config.relocationLimit && controls.canWalk(facing);
      if (approachFirst) {
        const approach = this.advanceOrTactics(facing, false);
        if (this.move) return approach;
      }
      this.shot = this.planShot(facing);
      if (!this.shot) return this.advanceOrTactics(facing);
      this.phase = 'plan';
    }
    if (this.phase === 'plan') {
      const shot = this.shot ?? this.planShot(facing);
      if (!shot || !controls.face(facing)) {
        this.retry();
        return idle;
      }
      this.shot = shot.purpose ? shot : {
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
        this.retry();
      } else if (Math.abs(difference) <= increment) {
        if (controls.charge()) this.phase = 'charge';
        else this.retry();
      }
    } else if (controls.power >= shot.power) {
      if ((shot.purpose || this.config.search || controls.weapon.projectile.mode === 'throwable') &&
          !this.safeToFire(shot, controls.power)) {
        this.retry();
      } else {
        if (shot.purpose === 'breach') this.breachRevision = controls.terrainRevision;
        controls.fire();
        this.phase = 'fired';
      }
    }
    return idle;
  }

  private tryDynamite(facing: Facing) {
    const controls = this.controls;
    const { damageRadius } = dynamite.explosion;
    if (!controls.grounded || Math.hypot(controls.target.x - controls.position.x,
      controls.target.y - controls.position.y) > damageRadius * 0.65) return false;
    const position = controls.dynamitePlacement();
    if (!position || position.normalY > -0.95 ||
        Math.hypot(controls.target.x - position.x, controls.target.y - position.y) > damageRadius * 0.5) return false;
    const direction = facing === 1 ? -1 : 1;
    const walkBudget = (dynamite.projectile.lifetime - 0.25) * characterConfig.walkSpeed * 0.8;
    const destination = controls.destination(direction, 'walk', Math.floor(walkBudget / 16));
    if (!destination || Math.abs(destination.x - position.x) < dynamiteRetreatDistance) return false;
    if (!controls.equip(dynamiteId) || !controls.fireInstant()) return false;
    this.dynamiteRetreat = { direction, position };
    return true;
  }

  private tryShotgun(facing: Facing) {
    const controls = this.controls;
    const dx = Math.abs(controls.target.x - controls.position.x);
    const dy = controls.position.y - controls.target.y;
    if (Math.hypot(dx, dy) > shotgun.hitscan.range) return false;
    const center = Math.atan2(dy, dx) / radians;
    let bestAngle = center;
    let bestHits = 1;
    for (const offset of hitscanAimOffsets) {
      const angle = clamp(center + offset, minAimAngle, maxAimAngle);
      const hits = controls.shotgunHits(angle * radians, facing);
      if (hits <= bestHits) continue;
      bestHits = hits;
      bestAngle = angle;
      if (hits === shotgun.hitscan.rounds) break;
    }
    return bestHits > 1 && controls.equip(shotgunId) &&
      controls.face(facing) && controls.aim(bestAngle) && controls.fireInstant();
  }

  private uziAim(facing: Facing) {
    const controls = this.controls;
    const dx = (controls.target.x - controls.position.x) * facing;
    const dy = controls.position.y - controls.target.y;
    const center = clamp(Math.atan2(dy, dx) / radians, minAimAngle, maxAimAngle);
    if (dx < 0 || Math.hypot(dx, dy) > uzi.hitscan.range) return { center };
    for (const offset of hitscanAimOffsets) {
      const angle = clamp(center + offset, minAimAngle, maxAimAngle);
      if (controls.uziHits(angle * radians, facing)) return { center, angle };
    }
    return { center };
  }

  private tryUzi(facing: Facing) {
    const controls = this.controls;
    const { angle } = this.uziAim(facing);
    return angle !== undefined && controls.equip(uziId) &&
      controls.face(facing) && controls.aim(angle) && controls.fireInstant();
  }

  private tryDrill(facing: Facing) {
    const controls = this.controls;
    const { position, target } = controls;
    const range = Math.abs(target.x - position.x);
    const elevation = Math.atan2(position.y - target.y, range);
    if (!controls.grounded || range < drill.tool.reach || Math.abs(elevation) > drill.tool.maxAngle) return false;
    const obstacle = controls.terrainHit(position, target);
    if (!obstacle || positionDistance(position, obstacle) > drill.tool.reach + drill.tool.contactRadius) return false;
    return controls.equip(drillId) && controls.face(facing) && controls.aim(elevation / radians) && controls.fireInstant();
  }

  trackTool(elapsed: number) {
    const { position, target, facing } = this.controls;
    if (elapsed >= 1.25 + this.config.tacticalAngles * 0.15 || (target.x - position.x) * facing < drill.tool.reach - drill.tool.hitRadius) {
      this.controls.fireInstant();
    }
  }

  trackBurst() {
    const controls = this.controls;
    if (!controls.ready) return;
    const { angle, center } = this.uziAim(controls.facing);
    controls.aim(angle ?? center);
  }

  retreat(remaining: number): CharacterCommand {
    const controls = this.controls;
    if (this.dynamiteRetreat) {
      const { direction, position } = this.dynamiteRetreat;
      const stillNear = (controls.position.x - position.x) * direction < dynamiteRetreatDistance;
      return stillNear && controls.canWalk(direction) ? { direction } : idle;
    }
    const tactic = this.config.retreat;
    let plan = this.cover;
    // Let a jump finish without steering, using the same flight as the landing probe.
    if (plan?.jumpUntil !== undefined && remaining > plan.jumpUntil) return idle;
    if (!controls.grounded) return idle;

    const outdated = plan && (plan.revision !== controls.terrainRevision ||
      Math.hypot(controls.target.x - plan.target.x, controls.target.y - plan.target.y) > 32);
    const displaced = plan?.search &&
      Math.hypot(controls.position.x - plan.origin.x, controls.position.y - plan.origin.y) > 8;
    if (!plan || outdated || displaced) {
      if (remaining < 0.4 || this.coverAttempts >= (tactic === 'simple' ? 1 : 3)) return idle;
      const origin = { ...controls.position };
      const target = { ...controls.target };
      plan = { origin, target, revision: controls.terrainRevision,
        search: findCover(controls, tactic, origin, target, remaining) };
      this.cover = plan;
      this.coverAttempts++;
    }

    if (plan.search) {
      const result = plan.search.next();
      if (!result.done) return idle;
      plan.search = undefined;
      plan.move = result.value;
      if (plan.move && plan.move.kind !== 'walk') {
        const move = plan.move;
        plan.move = undefined;
        if (remaining < 1.1) return idle;
        plan.jumpUntil = remaining - 0.2;
        return this.jumpCommand(move);
      }
    }

    const move = plan.move;
    if (move && (move.destination.x - controls.position.x) * move.direction > 2 &&
        controls.canWalk(move.direction)) return { direction: move.direction };
    plan.move = undefined;
    return idle;
  }

  private *planPositions(origin: Point, target: Point, allowMove: boolean): Generator<void, BotPlan, void> {
    const config = this.config.search!;
    let best: BotPlan = {};
    let bestScore = 0;
    const evaluate = function* (search: BotShotSearch, angles: readonly number[], move?: BotMove) {
      for (const candidate of search.candidates(angles)) {
        if (candidate) {
          const score = candidate.score - (move ? config.movementCost : 0);
          if (score > bestScore) {
            bestScore = score;
            best = { shot: candidate.shot, move };
          }
        }
        yield;
      }
    };
    const findShots = (position: Point) =>
      new BotShotSearch(this.controls, config, this.config.trajectorySegments, position, target, origin);
    yield* evaluate(findShots(origin), this.config.shotAngles);
    if (!allowMove || bestScore >= config.stayScore) return best;

    const toward = target.x < origin.x ? -1 : 1;
    const away = toward === 1 ? -1 : 1;
    // Evaluate only every other angle at hypothetical positions. Replan after moving.
    let advance: BotMove | undefined;
    let bestGain = positionTolerance;
    const coarseAngles = this.config.shotAngles.filter((_, i) => i % 2 === 0);
    for (const kind of config.moves) {
      for (const direction of [toward, away] as const) {
        const destination = this.controls.destination(direction, kind);
        yield;
        if (!destination || this.knownPosition(destination)) continue;
        const move = { kind, direction, destination };
        const gain = this.positionGain(origin, destination, target);
        if (gain > bestGain) {
          advance = move;
          bestGain = gain;
        }
        if (this.checkedPreviews.some((point) => positionDistance(point, destination) < positionTolerance)) continue;
        this.checkedPreviews.push(destination);
        yield* evaluate(findShots(destination), coarseAngles, move);
      }
    }
    return best.shot || !advance ? best : { move: advance };
  }

  private startMove(move: BotMove): CharacterCommand {
    this.relocations++;
    this.move = move;
    this.phase = 'relocate';
    this.walkUntil = this.elapsed + (this.config.search ? 1.5 : this.config.walkSeconds);
    this.progressAt = this.elapsed + 0.25;
    this.progressX = this.controls.position.x;
    if (move.kind === 'walk') return this.relocate();
    return this.jumpCommand(move);
  }

  private jumpCommand({ kind, direction }: BotMove): CharacterCommand {
    if (kind === 'backflip') return { direction: direction === 1 ? -1 : 1, jump: kind };
    return { direction, jump: kind === 'jump' ? kind : undefined };
  }

  private relocate(): CharacterCommand {
    const move = this.move!;
    const controls = this.controls;
    const remaining = (move.destination.x - controls.position.x) * move.direction;
    if (this.elapsed < this.walkUntil) {
      if (move.kind !== 'walk') {
        if (!controls.grounded || this.walkUntil - this.elapsed > 1.3) return idle;
      } else if (remaining > 2 && controls.canWalk(move.direction)) {
        if (this.elapsed < this.progressAt) return { direction: move.direction };
        if ((controls.position.x - this.progressX) * move.direction >= 2) {
          this.progressAt = this.elapsed + 0.25;
          this.progressX = controls.position.x;
          return { direction: move.direction };
        }
      }
    }
    if (positionDistance(controls.position, move.destination) >= positionTolerance) {
      this.unreachablePositions.push(move.destination);
    }
    this.move = undefined;
    this.shot = undefined;
    if (this.knownPosition(controls.position)) this.beginTactics();
    else this.beginPosition();
    return idle;
  }

  private stepTactics(facing: Facing): CharacterCommand {
    if (!this.controls.grounded) return idle;
    if (!this.tactics) {
      if (this.tacticsTried) {
        this.phase = 'hold';
        return idle;
      }
      this.tacticsTried = true;
      if (this.tryDrill(facing)) {
        this.breachRevision = this.controls.terrainRevision;
        return idle;
      }
      this.tactics = this.planTactics(facing);
    }
    const result = this.tactics.next();
    if (!result.done) return idle;
    this.tactics = undefined;
    const plan = result.value;
    if (!plan || !this.controls.equip(plan.weapon)) {
      this.controls.equip(defaultWeapon);
      this.phase = 'hold';
    } else {
      this.shot = plan.shot;
      this.phase = 'plan';
    }
    return idle;
  }

  private *planTactics(facing: Facing): Generator<void, TacticalShot | undefined, void> {
    const controls = this.controls;
    const position = { ...controls.position }, target = { ...controls.target };
    const breach = new BotBreachSearch(controls, position, target);
    const margin = this.config.search?.blastMargin ?? 8;
    const budget = this.config.tacticalAngles;
    let best: TacticalShot | undefined;
    let bestScore = 0;

    if (breach.obstacle && controls.equip(defaultWeapon)) {
      const elevation = Math.atan2(position.y - breach.obstacle.y,
        Math.abs(breach.obstacle.x - position.x)) / radians;
      const search = new BotShotSearch(controls, this.config.search, this.config.trajectorySegments,
        position, target, position, facing);
      const explosion = controls.weapon.explosion;
      for (const offset of [0, 12, -12, 27, -25, 48, 65].slice(0, budget)) {
        const angle = clamp(elevation + offset, minAimAngle + 2, maxAimAngle - 2);
        for (const power of [0.35, 0.65, 1]) {
          yield;
          const shot = { angle, power, purpose: 'breach' } as const;
          const impact = search.impact(shot);
          const score = impact && explosion ? breach.score(impact, explosion, margin) : 0;
          if (score > bestScore) {
            bestScore = score;
            best = { weapon: defaultWeapon, shot };
          }
        }
      }
    }

    if (breach.obstacle && controls.equip('grenade')) {
      const explosion = controls.weapon.explosion;
      for (const angle of [24, 46, 68, 80].slice(0, Math.ceil(budget / 2))) {
        for (const power of [0.25, 0.55, 0.85]) {
          yield;
          const shot = { angle, power, purpose: 'breach' } as const;
          const impact = restingThrowImpact(controls, shot, facing, position);
          const score = impact && explosion ? breach.score(impact, explosion, margin) : 0;
          if (score > bestScore) {
            bestScore = score;
            best = { weapon: 'grenade', shot };
          }
        }
      }
    }

    if (bestScore >= 32 || !controls.equip('portable-teleport')) return best;
    for (const angle of [30, 50, 68, 78].slice(0, Math.ceil(budget / 2))) {
      for (const power of [0.25, 0.5, 0.8, 1]) {
        yield;
        const shot = { angle, power, purpose: 'teleport' } as const;
        const impact = restingThrowImpact(controls, shot, facing, position);
        const landing = impact && controls.teleportLanding(impact);
        const score = landing ? this.teleportGain(position, landing, target) : 0;
        if (score > bestScore) {
          bestScore = score;
          best = { weapon: 'portable-teleport', shot };
        }
      }
    }
    return best;
  }

  private teleportGain(position: Point, landing: Point, target: Point) {
    if (positionDistance(position, landing) < 50 || positionDistance(landing, target) < 32 ||
        this.knownPosition(landing)) return 0;
    const gain = this.positionGain(position, landing, target);
    const opensShot = !!this.controls.terrainHit(position, target) && !this.controls.terrainHit(landing, target);
    return gain >= 36 || (opensShot && gain >= 0) ? Math.min(34, gain * 0.4) + (opensShot ? 18 : 0) : 0;
  }

  private *planThrow(facing: Facing, range: number): Generator<void, Shot | undefined, void> {
    const controls = this.controls;
    const position = { ...controls.position }, target = { ...controls.target };
    const angles = this.config.shotAngles.filter((_, i) => i % 2 === 0);
    const margin = this.config.search?.blastMargin ?? 8;
    const choices = range >= 145 ? ['sticky-grenade', 'fragmentation-grenade', 'grenade'] : ['grenade'];
    for (const weapon of choices) {
      if (!controls.equip(weapon)) continue;
      const shot = yield* planRestingThrow(controls, position, target, facing, angles, margin);
      if (shot) return shot;
    }
  }

  private safeToFire(shot: Shot, power: number) {
    const controls = this.controls;
    if (controls.weapon.projectile.mode === 'throwable') {
      const impact = restingThrowImpact(controls, { angle: shot.angle, power }, controls.facing, controls.position);
      const { position, target, weapon } = controls;
      if (!impact) return false;
      if (weapon.teleport) {
        const landing = controls.teleportLanding(impact);
        return !!landing && this.teleportGain(position, landing, target) > 0;
      }
      if (shot.purpose === 'breach') {
        return new BotBreachSearch(controls, position, target).score(impact, weapon.explosion, this.config.search?.blastMargin ?? 8) > 0;
      }
      return Math.hypot(impact.x - position.x, impact.y - position.y) >= throwSafetyRadius(controls) &&
        Math.hypot(impact.x - target.x, impact.y - target.y) < weapon.explosion.damageRadius;
    }
    const { position, target, weapon } = controls;
    const search = new BotShotSearch(controls, this.config.search, this.config.trajectorySegments,
      position, target, position, controls.facing);
    if (shot.purpose === 'breach') {
      const impact = search.impact({ angle: shot.angle, power });
      return !!impact && !!weapon.explosion &&
        new BotBreachSearch(controls, position, target).score(impact, weapon.explosion, this.config.search?.blastMargin ?? 8) > 0;
    }
    return search.isSafe({ angle: shot.angle, power });
  }

  private planShot(facing: Facing): Shot | undefined {
    const { position, target, weapon, gravity, wind } = this.controls;
    if (!weapon.explosion) return;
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
      const solution = speedForTarget(dx, dy, direction, wind, gravity, weapon.projectile.lifetime);
      if (solution === undefined) continue;
      const speed = clamp(solution, weaponCharge.minSpeed, weaponCharge.maxSpeed);
      const duration = timeToReach(dx * facing, direction.x * speed * facing, wind * facing, weapon.projectile.lifetime);
      let previous = muzzle;
      let end = muzzle;
      for (let segment = 1; segment <= this.config.trajectorySegments; segment++) {
        const t = duration * segment / this.config.trajectorySegments;
        const next = rocketPosition(muzzle, direction.x * speed, direction.y * speed, wind, gravity, t);
        const hit = this.controls.terrainHit(previous, next);
        end = hit ?? next;
        if (hit) break;
        previous = next;
      }
      const error = Math.hypot(end.x - target.x, end.y - target.y);
      if (error < bestError) {
        bestError = error;
        best = { angle, power: powerForSpeed(speed) };
      }
    }
    return best;
  }
}
