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

type Candidate = { score: number } & (
  { weapon: string; shot: Shot; facing: Facing; move?: never } |
  { move: BotMove; weapon?: never; shot?: never; facing?: never }
);

function retain(queue: Candidate[], candidate: Candidate, limit: number) {
  queue.push(candidate);
  queue.sort((a, b) => b.score - a.score);
  if (queue.length > limit) queue.pop();
}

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
  fireInstant(onExecuted?: (executed: boolean) => void): boolean;
  readonly teleportInFlight: boolean;
  teleportLanding(impact: Point): Point | undefined;
  canWalk(direction: Facing): boolean;
  face(direction: Facing): boolean;
  aim(degrees: number): boolean;
  equip(id: string): boolean;
  charge(): boolean;
  fire(onExecuted: (executed: boolean) => void): boolean;
  readonly remaining: number;
  readonly teleportRevision: number;
  cancelCharge(): void;
}

type AfterCandidates = 'wait' | 'advance' | 'tactics' | 'hold';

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
  private phase: 'wait' | 'relocate' | 'plan' | 'aim' | 'charge' | 'fired' | 'executing' | 'select' | 'tactics' | 'hold' = 'wait';
  private elapsed = 0;
  private teleportPause?: number;
  private dynamiteRetreat?: { direction: Facing; position: Point };
  private delay = 0;
  private walkUntil = 0;
  private shot?: Shot;
  private search?: Generator<void, Candidate[], void>;
  private move?: BotMove;
  private relocations = 0;
  private readonly checkedPositions: Point[] = [];
  private readonly unreachablePositions: Point[] = [];
  private readonly checkedPreviews: Point[] = [];
  private planningOrigin?: Point;
  private progressAt = 0;
  private progressX = 0;
  private closeWeaponIndex = 0;
  private grenadeSearches = 0;
  private cover?: RetreatPlan;
  private coverAttempts = 0;
  private grenadeTried = false;
  // Kept across turns so the next plan can try the newly opened route.
  private breachRevision?: number;
  private tacticsTried = false;
  private tactics?: Generator<void, Candidate[], void>;
  private candidates: Candidate[] = [];
  private afterCandidates: AfterCandidates = 'tactics';
  private readonly attempted = new Set<string>();
  private replanUsed = false;
  private observation?: { revision: number; target: Point; grounded: boolean };
  private teleportRevision = 0;
  private selectionFacing?: Facing;
  private grenadeSearch?: Generator<void, Candidate[], void>;

  constructor(private readonly config: BotConfig, private readonly controls: BotControls,
    private readonly random = Math.random) {
    this.reset();
  }

  reset() {
    this.dynamiteRetreat = undefined;
    this.elapsed = 0;
    this.teleportPause = undefined;
    this.candidates = [];
    this.attempted.clear();
    this.replanUsed = false;
    this.observation = undefined;
    this.selectionFacing = undefined;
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
    this.closeWeaponIndex = 0;
    this.grenadeTried = false;
    this.phase = 'wait';
  }

  private retry() {
    this.controls.cancelCharge();
    this.shot = undefined;
    this.selectionFacing = undefined;
    this.phase = 'select';
  }

  private queue(candidates: Candidate[], after: AfterCandidates) {
    this.candidates = candidates;
    this.afterCandidates = after;
    this.phase = 'select';
  }

  private selectCandidate(): CharacterCommand {
    const controls = this.controls;
    const origin = controls.position;
    while (this.candidates.length) {
      const candidate = this.candidates.shift()!;
      if (candidate.move) {
        if (controls.grounded && this.relocations < this.config.relocationLimit &&
            controls.remaining > 1.2 && !this.knownPosition(candidate.move.destination)) return this.startMove(candidate.move);
        continue;
      }
      const { angle, power } = candidate.shot;
      const time = Math.abs(angle - controls.aimDegrees) / this.config.aimDegreesPerSecond +
        power * weaponCharge.seconds + 0.15;
      if (time >= this.timeAvailable() || !this.markAttempt(candidate.weapon, candidate.facing, angle, power)) continue;
      if (!controls.equip(candidate.weapon)) continue;
      this.shot = candidate.shot;
      this.selectionFacing = candidate.facing;
      this.phase = 'plan';
      return idle;
    }
    if (this.afterCandidates === 'advance') return this.advanceOrTactics(controls.target.x < origin.x ? -1 : 1);
    if (this.afterCandidates === 'tactics') return this.beginTactics();
    this.phase = this.afterCandidates;
    if (this.phase === 'wait') {
      this.controls.equip(defaultWeapon);
      this.grenadeTried = true;
    }
    return idle;
  }

  private markAttempt(weapon: string, facing: Facing, angle: number, power: number) {
    const { x, y } = this.controls.position;
    const key = [weapon, facing, Math.round(angle), Math.round(power * 20),
      Math.round(x / positionTolerance), Math.round(y / positionTolerance)].join(':');
    if (this.attempted.has(key)) return false;
    this.attempted.add(key);
    return true;
  }

  private timeAvailable() {
    return Math.min(this.controls.remaining, this.config.actionLimit - this.elapsed);
  }

  private observe() {
    const { terrainRevision, target, grounded } = this.controls;
    this.observation = { revision: terrainRevision, target: { ...target }, grounded };
  }

  private confirm(executed: boolean, failure: 'wait' | 'tactics' | 'select', breachRevision?: number) {
    if (!executed) {
      this.phase = failure;
      return;
    }
    this.breachRevision = breachRevision ?? this.breachRevision;
    this.phase = 'fired';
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
    if (this.relocations < this.config.relocationLimit && controls.remaining > 1.2) {
      const kinds = allowJump ? ['walk', 'jump'] as const : ['walk'] as const;
      const directions: Facing[] = allowJump ? [direction, direction === 1 ? -1 : 1] : [direction];
      const blocked = allowJump && !!controls.terrainHit(controls.position, controls.target);
      const moves: Candidate[] = [];
      for (const heading of directions) {
        for (const kind of kinds) {
          const destination = controls.destination(heading, kind, this.config.search ? 3 : 2);
          if (!destination || this.knownPosition(destination)) continue;
          const gain = this.moveGain(controls.position, destination, controls.target, blocked);
          if (gain >= positionTolerance) retain(moves, { move: { direction: heading, kind, destination }, score: gain }, 3);
        }
      }
      const best = moves.shift()?.move;
      if (best) {
        if (allowJump) this.queue(moves, 'tactics');
        return this.startMove(best);
      }
    }
    return allowJump ? this.beginTactics() : idle;
  }

  private beginTactics(): CharacterCommand {
    this.search = undefined;
    this.grenadeSearch = undefined;
    this.observe();
    this.phase = this.tacticsTried ? 'hold' : 'tactics';
    return idle;
  }

  step(seconds: number): CharacterCommand {
    const controls = this.controls;
    if (controls.teleportInFlight || this.phase === 'executing') return idle;
    if (this.phase === 'hold') {
      this.elapsed += seconds;
      const previous = this.observation;
      if (!previous) this.observe();
      if (previous && !controls.grounded) previous.grounded = false;
      if (!previous || this.replanUsed || !controls.grounded || this.timeAvailable() <= 1.5 ||
          (previous.revision === controls.terrainRevision && previous.grounded === controls.grounded &&
           positionDistance(previous.target, controls.target) < 24)) return idle;
      this.replanUsed = true;
      this.tacticsTried = false;
      this.observe();
      this.beginPosition();
      this.grenadeTried = true;
      controls.equip(defaultWeapon);
    }
    if (this.phase === 'fired') {
      if (!controls.weapon.teleport) {
        this.phase = 'hold';
        return idle;
      }
      if (controls.teleportRevision === this.teleportRevision) {
        this.retry();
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
      this.candidates = [];
      if (this.planningOrigin && positionDistance(controls.position, this.planningOrigin) >= positionTolerance) {
        this.beginPosition();
      } else {
        this.phase = 'wait';
      }
    }
    this.elapsed += seconds;
    if (this.timeAvailable() <= 0) {
      controls.cancelCharge();
      this.tactics = this.grenadeSearch = this.search = undefined;
      this.phase = 'hold';
      return idle;
    }
    const facing = controls.target.x < controls.position.x ? -1 : 1;
    if (this.elapsed < this.delay) return idle;
    if (this.phase === 'relocate') return this.relocate();
    if (!controls.ready) return idle;
    if (this.phase === 'select') return this.selectCandidate();
    if (this.phase === 'wait' && !this.tacticsTried && !this.replanUsed && this.timeAvailable() <= 4) {
      this.beginTactics();
      return idle;
    }
    if (this.phase === 'tactics') return this.stepTactics(facing);

    if (this.phase === 'wait' && !this.planningOrigin) {
      if (!controls.grounded) return idle;
      if (this.knownPosition(controls.position) && !this.replanUsed) return this.beginTactics();
      this.planningOrigin = { ...controls.position };
      this.checkedPositions.push(this.planningOrigin);
    }
    if (this.phase === 'wait' && this.closeWeaponIndex < 3 && !this.grenadeSearch) {
      while (this.closeWeaponIndex < 3) {
        const index = this.closeWeaponIndex++;
        const queued = index === 0 ? this.tryDynamite(facing) : index === 1 ? this.tryShotgun(facing) : this.tryUzi(facing);
        if (queued) return idle;
      }
      const breachRevision = this.breachRevision;
      this.breachRevision = undefined;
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
      if (result.value.length) {
        this.queue(result.value, 'wait');
        return idle;
      }
      controls.equip(defaultWeapon);
    }

    if (this.config.search && this.phase === 'wait') {
      if (!controls.grounded) return idle;
      this.search ??= this.planPositions({ ...controls.position }, { ...controls.target }, this.relocations < this.config.relocationLimit);
      const plan = this.search.next();
      if (!plan.done) return idle;
      this.search = undefined;
      this.queue(plan.value, this.replanUsed ? 'advance' : 'tactics');
      return idle;
    }

    if (this.phase === 'wait') {
      const far = Math.abs(controls.target.x - controls.position.x) > this.config.approachDistance;
      const approachFirst = far && this.relocations < this.config.relocationLimit && controls.canWalk(facing);
      if (approachFirst) {
        const approach = this.advanceOrTactics(facing, false);
        if (this.move) return approach;
      }
      const candidates = this.planShot(facing);
      if (!candidates.length) return this.advanceOrTactics(facing);
      this.queue(candidates, 'advance');
      return idle;
    }
    if (this.phase === 'plan') {
      const shot = this.shot;
      if (!shot || !controls.face(this.selectionFacing ?? facing)) {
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
        const revision = shot.purpose === 'breach' ? controls.terrainRevision : undefined;
        this.teleportRevision = controls.teleportRevision;
        this.phase = 'executing';
        if (!controls.fire((executed) => this.confirm(executed, 'select', revision))) this.retry();
      }
    }
    return idle;
  }

  private executeInstant(failure: 'wait' | 'tactics', breachRevision?: number) {
    if (!this.controls.fireInstant((executed) => {
      if (!executed) this.dynamiteRetreat = undefined;
      this.confirm(executed, failure, breachRevision);
    })) return false;
    this.phase = 'executing';
    return true;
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
    if (!this.markAttempt(dynamiteId, facing, 0, 0) || !controls.equip(dynamiteId) || !this.executeInstant('wait')) return false;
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
    return bestHits > 1 && this.markAttempt(shotgunId, facing, bestAngle, 0) && controls.equip(shotgunId) &&
      controls.face(facing) && controls.aim(bestAngle) && this.executeInstant('wait');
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
    return angle !== undefined && this.markAttempt(uziId, facing, angle, 0) && controls.equip(uziId) &&
      controls.face(facing) && controls.aim(angle) && this.executeInstant('wait');
  }

  private tryDrill(facing: Facing) {
    const controls = this.controls;
    const { position, target } = controls;
    const range = Math.abs(target.x - position.x);
    const elevation = Math.atan2(position.y - target.y, range);
    if (!controls.grounded || range < drill.tool.reach || Math.abs(elevation) > drill.tool.maxAngle) return false;
    const obstacle = controls.terrainHit(position, target);
    if (!obstacle || positionDistance(position, obstacle) > drill.tool.reach + drill.tool.contactRadius) return false;
    return this.markAttempt(drillId, facing, elevation / radians, 0) && controls.equip(drillId) &&
      controls.face(facing) && controls.aim(elevation / radians) && this.executeInstant('tactics', controls.terrainRevision);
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

  private moveGain(origin: Point, destination: Point, target: Point, blocked: boolean) {
    const gain = this.positionGain(origin, destination, target);
    return blocked && gain >= -32 && !this.controls.terrainHit(destination, target) ? gain + 48 : gain;
  }

  private *planPositions(origin: Point, target: Point, allowMove: boolean): Generator<void, Candidate[], void> {
    const config = this.config.search!;
    const plans: Candidate[] = [];
    const findShots = (position: Point) =>
      new BotShotSearch(this.controls, config, this.config.trajectorySegments, position, target, origin);
    const toward = target.x < origin.x ? -1 : 1;
    const angles = this.replanUsed ? this.config.shotAngles.filter((_, i) => i % 4 === 0) : this.config.shotAngles;
    for (const candidate of findShots(origin).candidates(angles)) {
      if (candidate && candidate.score > 0) retain(plans,
        { ...candidate, weapon: defaultWeapon, facing: toward }, 3);
      yield;
    }
    if (this.replanUsed || !allowMove || plans[0]?.score >= config.stayScore) return plans;

    const blocked = !!this.controls.terrainHit(origin, target);
    const moves: Candidate[] = [];
    const coarseAngles = this.config.shotAngles.filter((_, i) => i % 2 === 0);
    for (const kind of config.moves) {
      for (const direction of [toward, toward === 1 ? -1 : 1] as const) {
        const destination = this.controls.destination(direction, kind);
        yield;
        if (!destination || this.knownPosition(destination)) continue;
        const move = { kind, direction, destination };
        const gain = this.moveGain(origin, destination, target, blocked);
        let score = gain >= positionTolerance ? Math.min(10, gain / 5) : 0;
        if (!this.checkedPreviews.some((point) => positionDistance(point, destination) < positionTolerance)) {
          this.checkedPreviews.push(destination);
          for (const candidate of findShots(destination).candidates(coarseAngles)) {
            if (candidate) score = Math.max(score, candidate.score - config.movementCost);
            yield;
          }
        }
        if (score > 0) retain(moves, { move, score }, 3);
      }
    }
    return plans.concat(moves).sort((a, b) => b.score - a.score);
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
    if (this.knownPosition(controls.position)) {
      if (this.candidates.length) this.phase = 'select';
      else this.beginTactics();
    } else {
      this.candidates = [];
      this.beginPosition();
    }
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
      this.tactics = this.planTactics(facing);
      if (this.tryDrill(facing)) return idle;
    }
    const result = this.tactics.next();
    if (!result.done) return idle;
    this.tactics = undefined;
    this.queue(result.value, 'hold');
    return idle;
  }

  private *planTactics(facing: Facing): Generator<void, Candidate[], void> {
    const controls = this.controls;
    const position = { ...controls.position }, target = { ...controls.target };
    const breach = new BotBreachSearch(controls, position, target);
    const margin = this.config.search?.blastMargin ?? 8;
    const budget = this.replanUsed ? Math.ceil(this.config.tacticalAngles / 2) : this.config.tacticalAngles;
    const rockets: Candidate[] = [], grenades: Candidate[] = [], teleports: Candidate[] = [];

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
          if (score > 0) retain(rockets, { weapon: defaultWeapon, shot, score, facing }, 2);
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
          if (score > 0) retain(grenades, { weapon: 'grenade', shot, score, facing }, 2);
        }
      }
    }

    if (!controls.equip('portable-teleport')) return rockets.concat(grenades).sort((a, b) => b.score - a.score);
    for (const angle of [30, 50, 68, 78].slice(0, Math.ceil(budget / 2))) {
      for (const power of [0.25, 0.5, 0.8, 1]) {
        yield;
        const shot = { angle, power, purpose: 'teleport' } as const;
        const impact = restingThrowImpact(controls, shot, facing, position);
        const landing = impact && controls.teleportLanding(impact);
        const score = landing ? this.teleportGain(position, landing, target) : 0;
        if (score > 0) retain(teleports, { weapon: 'portable-teleport', shot, score, facing }, 2);
      }
    }
    return rockets.concat(grenades, teleports).sort((a, b) => b.score - a.score);
  }

  private teleportGain(position: Point, landing: Point, target: Point) {
    if (positionDistance(position, landing) < 50 || positionDistance(landing, target) < 32 ||
        this.knownPosition(landing)) return 0;
    const gain = this.positionGain(position, landing, target);
    const opensShot = !!this.controls.terrainHit(position, target) && !this.controls.terrainHit(landing, target);
    return gain >= 36 || (opensShot && gain >= 0) ? Math.min(34, gain * 0.4) + (opensShot ? 18 : 0) : 0;
  }

  private *planThrow(facing: Facing, range: number): Generator<void, Candidate[], void> {
    const controls = this.controls;
    const position = { ...controls.position }, target = { ...controls.target };
    const angles = this.config.shotAngles.filter((_, i) => i % 2 === 0);
    const margin = this.config.search?.blastMargin ?? 8;
    const choices = range >= 145 ? ['sticky-grenade', 'fragmentation-grenade', 'grenade'] : ['grenade'];
    for (const weapon of choices) {
      if (!controls.equip(weapon)) continue;
      const shots = yield* planRestingThrow(controls, position, target, facing, angles, margin);
      if (shots.length) return shots.map(({ shot, score }) => ({ weapon, shot, score, facing }));
    }
    return [];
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

  private planShot(facing: Facing): Candidate[] {
    const { position, target, weapon, gravity, wind } = this.controls;
    if (!weapon.explosion) return [];
    const maxError = weapon.explosion.damageRadius * 0.65;
    const plans: Candidate[] = [];
    const angles = this.replanUsed ? this.config.shotAngles.filter((_, i) => i % 3 === 0) : this.config.shotAngles;
    for (const angle of angles) {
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
      if (error < maxError) retain(plans, { weapon: defaultWeapon, facing,
        shot: { angle, power: powerForSpeed(speed) }, score: maxError - error }, 3);
    }
    return plans;
  }
}
