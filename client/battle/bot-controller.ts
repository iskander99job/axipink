import type { CharacterCommand } from '../../shared/game/character/character-controller';
import { maxAimAngle, minAimAngle } from '../../shared/game/weapons/weapon-config';
import type { Point } from '../../shared/game/weapons/weapon-config';
import type { Blast } from '../../shared/game/battle/damage-system';
import { findCover, retreatMoveSeconds } from './bot-cover-search';
import type { BotMove, CoverWorld, Facing } from './bot-cover-search';
import { BotShotSearch } from './bot-shot-search';
import type { Shot, ShotWorld } from './bot-shot-search';
import type { BotConfig } from '../../shared/game/battle/bot-config';

interface Candidate { shot: Shot; score: number; obstacle: boolean }
interface MoveShot { move: BotMove; shot: Shot; score: number }

interface SearchPlan {
  origin: Point;
  target: Point;
  revision: number;
  attacks: Candidate[];
  obstacles: Candidate[];
  attackMove?: MoveShot;
  obstacleMove?: MoveShot;
  advance?: BotMove;
  scan?: Generator<void>;
}

interface BotControls extends ShotWorld, CoverWorld {
  readonly position: Point;
  readonly target: Point;
  readonly facing: Facing;
  readonly terrainRevision: number;
  readonly grounded: boolean;
  readonly ready: boolean;
  readonly aimDegrees: number;
  readonly power: number;
  canWalk(direction: Facing): boolean;
  face(direction: Facing): boolean;
  aim(degrees: number): boolean;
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

const idle: CharacterCommand = { direction: 0 };
const moveSeconds = 1.5;
const candidateLimit = 3;
const obstaclePowers = [0, 0.25, 0.5, 0.75, 1];
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function remember(candidates: Candidate[], candidate: Candidate) {
  const similar = candidates.findIndex(({ shot }) =>
    Math.abs(shot.angle - candidate.shot.angle) < 2 && Math.abs(shot.power - candidate.shot.power) < 0.05);
  if (similar !== -1) {
    if (candidates[similar].score >= candidate.score) return;
    candidates.splice(similar, 1);
  }
  candidates.push(candidate);
  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length > candidateLimit) candidates.pop();
}

export class BotController {
  private phase: 'search' | 'relocate' | 'aim' | 'charge' | 'fired' = 'search';
  private elapsed = 0;
  private delay = 0;
  private walkUntil = 0;
  private chosen?: Candidate;
  private shot?: Shot;
  private plan?: SearchPlan;
  private move?: BotMove;
  private moved = false;
  private landingShot?: Shot;
  private cover?: RetreatPlan;
  private coverAttempts = 0;
  private retreatDirection?: Facing;
  private retreatRevision?: number;
  private retreatReversed = false;
  private lastPlayerHit?: Blast;
  private chargeLevels: number[] = [];
  private stepSeconds = 0;
  private remaining = 0;

  constructor(private readonly config: BotConfig, private readonly controls: BotControls,
    private readonly random = Math.random) {
    this.reset();
  }

  reset() {
    this.phase = 'search';
    this.elapsed = 0;
    this.delay = this.config.delay[0] + this.random() * (this.config.delay[1] - this.config.delay[0]);
    this.chosen = undefined;
    this.shot = undefined;
    this.plan = undefined;
    this.move = undefined;
    this.moved = false;
    this.landingShot = undefined;
    this.cover = undefined;
    this.coverAttempts = 0;
    this.retreatDirection = undefined;
    this.retreatRevision = undefined;
    this.retreatReversed = false;
  }

  rememberHit({ origin, profile }: Blast) {
    this.lastPlayerHit = { origin: { ...origin }, profile: { ...profile } };
  }

  step(seconds: number, remaining: number): CharacterCommand {
    const controls = this.controls;
    this.elapsed += seconds;
    this.remaining = remaining;
    if (this.phase === 'fired' || this.elapsed < this.delay) return idle;
    if (this.phase === 'relocate') return this.relocate();
    if (!controls.ready || !controls.grounded) {
      if (this.phase === 'aim' || this.phase === 'charge') this.abandon();
      return idle;
    }

    if (this.phase === 'search') {
      this.prepareChargeLevels(seconds);
      let plan = this.plan;
      if (!plan || plan.revision !== controls.terrainRevision ||
          distance(plan.origin, controls.position) > 8 || distance(plan.target, controls.target) > 8) {
        plan = {
          origin: { ...controls.position }, target: { ...controls.target }, revision: controls.terrainRevision,
          attacks: [], obstacles: [],
        };
        plan.scan = this.planPositions(plan);
        this.plan = plan;
      }

      if (plan.scan?.next().done) plan.scan = undefined;
      const available = [...plan.attacks, ...plan.obstacles].filter(({ shot }) =>
        this.shotSeconds(shot) <= remaining);
      const shotReserve = available.reduce((time, candidate) => Math.max(time, this.shotSeconds(candidate.shot)), 0);
      const moveBudget = this.moveBudget();
      const canMove = !this.moved && remaining >= moveBudget;
      const moveReserve = canMove && (plan.attackMove || plan.obstacleMove) ? moveBudget : 0;
      // Stop while the saved move still fits, before another tick can rule it out.
      const reserve = Math.max(shotReserve, moveReserve);
      if (plan.scan && remaining > reserve + 2 * seconds) return idle;
      plan.scan = undefined;
      if (canMove && plan.attackMove) return this.startMove(plan.attackMove.move, plan.attackMove.shot);
      for (const candidate of available) {
        if (this.selectShot(candidate, remaining)) break;
        this.discard(candidate);
      }
      if (!this.shot) {
        if (canMove && plan.obstacleMove) return this.startMove(plan.obstacleMove.move, plan.obstacleMove.shot);
        if (canMove && plan.advance) return this.startMove(plan.advance);
        return idle;
      }
    }

    const shot = this.shot!;
    if (this.phase === 'aim') {
      const difference = shot.angle - controls.aimDegrees;
      const increment = seconds * this.config.aimDegreesPerSecond;
      if (!controls.aim(controls.aimDegrees + clamp(difference, -increment, increment))) {
        this.abandon();
      } else if (Math.abs(difference) <= increment) {
        if (controls.charge()) this.phase = 'charge';
        else this.abandon();
      }
    } else if (controls.power >= shot.power) {
      const candidate = this.chosen!;
      const actual = { angle: controls.aimDegrees, power: controls.power };
      if (controls.facing === this.targetFacing() && this.validShot(candidate, actual)) {
        controls.fire();
        this.phase = 'fired';
      } else if (shot !== candidate.shot) {
        controls.cancelCharge();
        if (!this.selectShot(candidate, remaining, false)) this.abandon();
      } else {
        this.abandon();
      }
    }
    return idle;
  }

  private prepareChargeLevels(seconds: number) {
    if (seconds === this.stepSeconds) return;
    this.stepSeconds = seconds;
    const increment = seconds / this.controls.weapon.chargeSeconds;
    this.chargeLevels = [0];
    for (let power = increment; ; power += increment) {
      this.chargeLevels.push(Math.min(1, power));
      if (power >= 1) break;
    }
  }

  private quantize(shot: Shot): Shot {
    const ticks = Math.round(shot.power * this.controls.weapon.chargeSeconds / this.stepSeconds);
    // Charge is advanced once in the physics step that starts it.
    return { angle: shot.angle, power: this.chargeLevels[clamp(ticks, 1, this.chargeLevels.length - 1)] };
  }

  private shotSeconds(shot: Shot) {
    const aim = Math.abs(shot.angle - this.controls.aimDegrees) / this.config.aimDegreesPerSecond;
    const aimTicks = Math.max(1, Math.ceil(aim / this.stepSeconds));
    const chargeTicks = Math.round(shot.power * this.controls.weapon.chargeSeconds / this.stepSeconds);
    // Include a step to release and a spare step for rounding at the phase boundary.
    return (aimTicks + Math.max(1, chargeTicks) + 1) * this.stepSeconds;
  }

  private moveBudget() {
    // Budget for relocation, checking the landing shot and rescanning from
    // the actual position, then aiming, charging and releasing.
    const scanTicks = this.config.shotAngles.length * (this.config.search.aimOffsets.length + obstaclePowers.length);
    const aim = (maxAimAngle - minAimAngle) / this.config.aimDegreesPerSecond;
    return moveSeconds + aim + this.controls.weapon.chargeSeconds + (scanTicks + 4) * this.stepSeconds;
  }

  private selectShot(candidate: Candidate, remaining: number, vary = true) {
    const { angle, power } = candidate.shot;
    let shot = candidate.shot;
    if (vary) {
      const adjusted = this.quantize({
        angle: clamp(angle + (2 * this.random() - 1) * this.config.angleError, minAimAngle, maxAimAngle),
        power: clamp(power + (2 * this.random() - 1) * this.config.powerError, 0.05, 1),
      });
      if (this.shotSeconds(adjusted) <= remaining && this.validShot(candidate, adjusted)) shot = adjusted;
    }
    if (shot === candidate.shot && (this.shotSeconds(shot) > remaining || !this.validShot(candidate, shot))) return false;
    if (!this.controls.face(this.targetFacing())) return false;
    this.chosen = candidate;
    this.shot = shot;
    this.phase = 'aim';
    return true;
  }

  private targetFacing(): Facing {
    return this.controls.target.x < this.controls.position.x ? -1 : 1;
  }

  private validShot(candidate: Candidate, shot: Shot) {
    const controls = this.controls;
    const search = new BotShotSearch(controls, this.config.search, this.config.trajectorySegments,
      controls.position, controls.target, controls.position, this.targetFacing());
    const result = search.evaluate(shot, candidate.obstacle);
    return result.safe && (!candidate.obstacle || result.obstacle > 0);
  }

  private discard(candidate: Candidate) {
    const candidates = candidate.obstacle ? this.plan?.obstacles : this.plan?.attacks;
    const index = candidates?.indexOf(candidate) ?? -1;
    if (index >= 0) candidates?.splice(index, 1);
  }

  private abandon() {
    this.controls.cancelCharge();
    if (this.chosen) this.discard(this.chosen);
    this.chosen = this.shot = undefined;
    this.phase = 'search';
  }

  retreat(remaining: number, seconds: number): CharacterCommand {
    const controls = this.controls;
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
      if (remaining < 0.4 || this.coverAttempts >= 3) return idle;
      const origin = { ...controls.position };
      const target = { ...controls.target };
      const allowReverse = this.retreatRevision !== undefined &&
        this.retreatRevision !== controls.terrainRevision && !this.retreatReversed;
      plan = { origin, target, revision: controls.terrainRevision,
        search: findCover(controls, tactic, origin, target, seconds, this.random, this.lastPlayerHit,
          this.retreatDirection, allowReverse) };
      this.cover = plan;
      this.coverAttempts++;
    }

    if (plan.search) {
      const result = plan.search.next(remaining);
      if (!result.done) return idle;
      plan.search = undefined;
      const move = result.value;
      if (!move || retreatMoveSeconds(move.kind, Math.abs(move.destination.x - controls.position.x)) + seconds > remaining) {
        return idle;
      }
      if (move.kind !== 'walk') {
        this.commitRetreatDirection(move.direction);
        plan.jumpUntil = remaining - 0.2;
        return this.jumpCommand(move);
      }
      plan.move = move;
    }

    const move = plan.move;
    if (move && (move.destination.x - controls.position.x) * move.direction > 2 &&
        controls.canWalk(move.direction)) {
      this.commitRetreatDirection(move.direction);
      return { direction: move.direction };
    }
    plan.move = undefined;
    return idle;
  }

  private commitRetreatDirection(direction: Facing) {
    if (this.retreatDirection !== undefined && this.retreatDirection !== direction) this.retreatReversed = true;
    this.retreatDirection = direction;
    this.retreatRevision = this.controls.terrainRevision;
  }

  private *planPositions(plan: SearchPlan): Generator<void> {
    const { origin, target } = plan;
    const { search: config, shotAngles, trajectorySegments } = this.config;
    const findShots = (position: Point) =>
      new BotShotSearch(this.controls, config, trajectorySegments, position, target, origin);
    const current = findShots(origin);
    const evaluateCurrent = (solution: Shot) => {
      const shot = this.quantize(solution);
      if (this.shotSeconds(shot) > this.remaining) return;
      const { damage, obstacle } = current.evaluate(shot);
      if (damage > 0) remember(plan.attacks, { shot, score: damage, obstacle: false });
      if (obstacle > 0) remember(plan.obstacles, { shot, score: obstacle, obstacle: true });
    };
    if (this.landingShot) {
      evaluateCurrent(this.landingShot);
      this.landingShot = undefined;
      yield;
    }
    for (const solution of current.solutions(shotAngles)) {
      if (solution) evaluateCurrent(solution);
      yield;
    }
    if ((plan.attacks[0]?.score ?? 0) >= config.stayScore) return;

    // Target-derived speeds can be unavailable behind tall terrain.
    if (plan.attacks.length === 0 && plan.obstacles.length < candidateLimit) {
      for (const angle of shotAngles) {
        for (const power of obstaclePowers) {
          evaluateCurrent({ angle, power });
          yield;
        }
      }
    }
    if (this.moved || (plan.attacks[0]?.score ?? 0) >= config.stayScore) return;

    const toward = target.x < origin.x ? -1 : 1;
    const away = toward === 1 ? -1 : 1;
    const coarseAngles = shotAngles.filter((_, i) => i % 2 === 0);
    const currentAttack = plan.attacks[0]?.score ?? 0;
    const probeObstaclePowers = plan.attacks.length === 0 && plan.obstacles.length === 0;
    const moveBudget = this.moveBudget();
    for (const kind of config.moves) {
      for (const direction of [away, toward] as const) {
        if (this.remaining < moveBudget) return;
        const destination = this.controls.destination(direction, kind);
        yield;
        if (!destination) continue;
        const move = { kind, direction, destination };
        plan.advance ??= move;
        const search = findShots(destination);
        const evaluateMove = (solution: Shot) => {
          const shot = this.quantize(solution);
          const { damage, obstacle } = search.evaluate(shot);
          const score = damage - config.movementCost;
          if (score > (plan.attackMove?.score ?? currentAttack)) plan.attackMove = { move, shot, score };
          if (obstacle > (plan.obstacleMove?.score ?? 0)) plan.obstacleMove = { move, shot, score: obstacle };
        };
        for (const solution of search.solutions(coarseAngles)) {
          if (this.remaining < moveBudget) return;
          if (solution) evaluateMove(solution);
          yield;
        }
        // Some heights and angles have no target-derived speed. Probe other
        // charges when the bot needs to find a way out from its current spot.
        if (probeObstaclePowers && !plan.attackMove) {
          for (const angle of coarseAngles) {
            for (const power of obstaclePowers) {
              if (this.remaining < moveBudget) return;
              evaluateMove({ angle, power });
              yield;
            }
          }
        }
      }
    }
  }

  private startMove(move: BotMove, shot?: Shot): CharacterCommand {
    this.landingShot = shot;
    this.moved = true;
    this.move = move;
    this.phase = 'relocate';
    this.walkUntil = this.elapsed + moveSeconds;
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
    if (this.elapsed < this.walkUntil) {
      if (move.kind === 'walk' && (move.destination.x - controls.position.x) * move.direction > 2 &&
          controls.canWalk(move.direction)) return { direction: move.direction };
      if (move.kind !== 'walk' && (!controls.grounded || this.walkUntil - this.elapsed > moveSeconds - 0.2)) return idle;
    }
    this.move = undefined;
    if (this.plan && distance(this.plan.origin, controls.position) <= 8) {
      // Keep the stationary result after a blocked move, with a fresh check before firing.
      this.landingShot = undefined;
      this.plan.attackMove = this.plan.obstacleMove = this.plan.advance = undefined;
    } else {
      this.plan = undefined;
    }
    this.phase = 'search';
    return idle;
  }
}
