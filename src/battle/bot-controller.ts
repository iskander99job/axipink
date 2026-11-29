import { characterConfig } from '../character-config';
import { powerForSpeed, weaponCharge } from '../weapon-charge';
import type { CharacterCommand } from '../character-controller';
import { defaultWeapon, drill, drillId, dynamite, dynamiteId, maxAimAngle, minAimAngle, shotgun, shotgunId, uzi, uziId } from '../weapon-config';
import type { Point } from '../weapon-config';
import { findCover } from './bot-cover-search';
import type { BotMove, CoverWorld, Facing } from './bot-cover-search';
import { rocketPosition, speedForTarget, timeToReach } from './rocket-trajectory';
import { BotShotSearch, planRestingThrow, restingThrowImpact, throwSafetyRadius } from './bot-shot-search';
import type { Shot, ThrowWorld } from './bot-shot-search';
import type { BotConfig } from './bot-config';

interface BotPlan { shot?: Shot; move?: BotMove }

interface BotControls extends ThrowWorld, CoverWorld {
  readonly position: Point;
  readonly target: Point;
  readonly facing: Facing;
  readonly terrainRevision: number;
  readonly grounded: boolean;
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
  private phase: 'wait' | 'relocate' | 'plan' | 'aim' | 'charge' | 'fired' | 'hold' = 'wait';
  private elapsed = 0;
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
  private teleportTried = false;
  private teleportSearch?: Generator<void, Shot | undefined, void>;
  private grenadeSearch?: ReturnType<typeof planRestingThrow>;

  constructor(private readonly config: BotConfig, private readonly controls: BotControls,
    private readonly random = Math.random) {
    this.reset();
  }

  reset() {
    this.dynamiteRetreat = undefined;
    this.elapsed = 0;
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
    this.teleportTried = false;
    this.teleportSearch = undefined;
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
    this.shot = undefined;
    if (throwable) {
      this.phase = 'wait';
      return;
    }
    this.advanceOrHold(this.controls.target.x < this.controls.position.x ? -1 : 1);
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

  private advanceOrHold(direction: Facing): CharacterCommand {
    const controls = this.controls;
    if (this.relocations < this.config.relocationLimit) {
      const destination = controls.destination(direction, 'walk', this.config.search ? 3 : 2);
      if (destination && !this.knownPosition(destination) &&
          this.positionGain(controls.position, destination, controls.target) >= positionTolerance) {
        return this.startMove({ direction, kind: 'walk', destination });
      }
    }
    this.phase = 'hold';
    return idle;
  }

  step(seconds: number): CharacterCommand {
    const controls = this.controls;
    if (controls.teleportInFlight || this.phase === 'hold') return idle;
    this.elapsed += seconds;
    const facing = controls.target.x < controls.position.x ? -1 : 1;
    if (this.elapsed >= this.config.actionLimit) {
      controls.cancelCharge();
      this.phase = 'hold';
      return idle;
    }
    if (this.phase === 'fired') {
      if (!controls.weapon.teleport) {
        this.phase = 'hold';
        return idle;
      }
      controls.equip(defaultWeapon);
      this.shot = undefined;
      if (this.planningOrigin && positionDistance(controls.position, this.planningOrigin) >= positionTolerance) {
        this.beginPosition();
      } else {
        this.phase = 'wait';
      }
    }
    if (this.elapsed < this.delay) return idle;
    if (this.phase === 'relocate') return this.relocate();
    if (!controls.ready) return idle;

    if (this.phase === 'wait' && !this.planningOrigin) {
      if (!controls.grounded) return idle;
      if (this.knownPosition(controls.position)) {
        this.phase = 'hold';
        return idle;
      }
      this.planningOrigin = { ...controls.position };
      this.checkedPositions.push(this.planningOrigin);
    }
    if (this.phase === 'wait' && !this.closeWeaponsTried && !this.teleportSearch && !this.grenadeSearch) {
      this.closeWeaponsTried = true;
      if (this.tryDrill(facing) || this.tryDynamite(facing) || this.tryShotgun(facing) || this.tryUzi(facing)) return idle;
    }
    if (this.phase === 'wait' && !this.teleportTried && controls.grounded) {
      this.teleportTried = true;
      if (!controls.canWalk(1) && !controls.canWalk(-1) && controls.equip('portable-teleport')) {
        this.teleportSearch = this.planTeleport(facing);
      }
    }
    if (this.teleportSearch) {
      const result = this.teleportSearch.next();
      if (!result.done) return idle;
      this.teleportSearch = undefined;
      if (result.value) {
        this.shot = result.value;
        this.phase = 'plan';
      } else {
        controls.equip(defaultWeapon);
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
      if (!shot) {
        this.phase = 'hold';
        return idle;
      }
      this.shot = shot;
      this.phase = 'plan';
    }

    if (this.phase === 'wait') {
      const far = Math.abs(controls.target.x - controls.position.x) > this.config.approachDistance;
      const approachFirst = far && this.relocations < this.config.relocationLimit && controls.canWalk(facing);
      if (approachFirst) {
        const approach = this.advanceOrHold(facing);
        if (this.move) return approach;
      }
      this.shot = this.planShot(facing);
      if (!this.shot) return approachFirst ? idle : this.advanceOrHold(facing);
      this.phase = 'plan';
    }
    if (this.phase === 'plan') {
      const shot = this.shot ?? this.planShot(facing);
      if (!shot || !controls.face(facing)) {
        this.retry();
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
        this.retry();
      } else if (Math.abs(difference) <= increment) {
        if (controls.charge()) this.phase = 'charge';
        else this.retry();
      }
    } else if (controls.power >= shot.power) {
      if ((this.config.search || controls.weapon.projectile.mode === 'throwable') &&
          !this.safeToFire(shot, controls.power)) {
        this.retry();
      } else {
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
    if (!controls.grounded || range < drill.tool.reach || range > drill.tool.reach + drill.tool.speed * 1.6 ||
        Math.abs(elevation) > drill.tool.maxAngle || !controls.terrainHit(position, target)) return false;
    return controls.equip(drillId) && controls.face(facing) && controls.aim(elevation / radians) && controls.fireInstant();
  }

  trackTool(elapsed: number) {
    const { position, target, facing } = this.controls;
    if (elapsed >= 2 || (target.x - position.x) * facing < drill.tool.reach - drill.tool.hitRadius) {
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
    if (this.knownPosition(controls.position)) this.phase = 'hold';
    else this.beginPosition();
    return idle;
  }

  private *planTeleport(facing: Facing): Generator<void, Shot | undefined, void> {
    const controls = this.controls;
    const { position, target } = controls;
    const distance = Math.hypot(target.x - position.x, target.y - position.y);
    let best: Shot | undefined;
    let bestScore = 20;
    for (const angle of [25, 43, 61, 77]) {
      for (const power of [0.2, 0.45, 0.7, 1]) {
        yield;
        const shot = { angle, power };
        const impact = restingThrowImpact(controls, shot, facing, position);
        const landing = impact && controls.teleportLanding(impact);
        if (!landing || Math.hypot(landing.x - position.x, landing.y - position.y) < 50) continue;
        const score = distance - Math.hypot(target.x - landing.x, target.y - landing.y) +
          Math.max(0, position.y - landing.y) * 0.5;
        if (score > bestScore) {
          best = shot;
          bestScore = score;
        }
      }
    }
    return best;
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
        return !!landing && Math.hypot(landing.x - position.x, landing.y - position.y) >= 50;
      }
      return Math.hypot(impact.x - position.x, impact.y - position.y) >= throwSafetyRadius(controls) &&
        Math.hypot(impact.x - target.x, impact.y - target.y) < weapon.explosion.damageRadius;
    }
    const search = new BotShotSearch(controls, this.config.search!, this.config.trajectorySegments,
      controls.position, controls.target, controls.position, controls.facing);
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
