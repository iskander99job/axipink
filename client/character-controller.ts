import { weaponRay, neutralBody } from './weapon-pose';
import type { WeaponConfig } from './weapon-config';
import type { EmitCue } from './presentation-cue';
import type * as Rapier from '@dimforge/rapier2d-compat';
import { characterConfig as config } from '../shared/game/character/character-config';
import { fighterGroup, unitsPerMeter as scale } from '../shared/game/physics/physics-units';

export type Jump = 'jump' | 'backflip';
export type MovementState = ReturnType<CharacterController['exportMovementState']>;
export interface CharacterCommand {
  direction: -1 | 0 | 1;
  jump?: Jump;
}

// The ground ray resolves the actual foot height after terrain destruction.
const stationary = { x: 0, y: 0 };
const up = { x: 0, y: -1 };
const down = { x: 0, y: 1 };
const height = config.halfSegment + config.radius;
const blastSlideSeconds = 0.18;
const slopeAngle = config.maxSlopeDegrees * Math.PI / 180;
const minGroundNormal = Math.cos(slopeAngle);
const minJumpSupportNormal = Math.cos(config.maxJumpSupportDegrees * Math.PI / 180);
// Reserve one membership bit for fighters and exclude it from their contact mask.
const fighterCollisionGroups = (fighterGroup << 16) | (0xffff & ~fighterGroup);

function approach(value: number, target: number, amount: number) {
  return value + Math.max(-amount, Math.min(amount, target - value));
}

export class CharacterController {
  visible = false;
  private blastTime = 0;
  private dustCooldown = 0;
  private dead = false;
  private readonly body: Rapier.RigidBody;
  private readonly collider: Rapier.Collider;
  private readonly controller: Rapier.KinematicCharacterController;
  private readonly probe: Rapier.Ball;
  private readonly collision: Rapier.CharacterCollision;
  private readonly movement = { x: 0, y: 0 };
  private readonly retryMovement = { x: 0, y: 0 };
  private readonly fallbackMovement = { x: 0, y: 0 };
  private previous = { x: 0, y: 0 };
  private current = { x: 0, y: 0 };
  private vx = 0;
  private vy = 0;
  private motionX = 0;
  private motionY = 0;
  private walkDirection = 0;
  private previousWalkDistance = 0;
  private walkDistance = 0;
  private renderedWalkDistance = 0;
  private direction: -1 | 1 = 1;
  private grounded = false;
  private supportNormal?: Rapier.Vector;
  private airborne?: Jump;
  private flipDirection = 1;
  private flipTime = 0;
  private pendingSpawn = true;
  private terrainDirty = false;

  constructor(
    private readonly api: typeof Rapier,
    private readonly world: Rapier.World,
    private readonly width: number,
    private readonly mapHeight: number,
    private readonly overlapsSolid: (x: number, y: number, radius: number) => boolean,
    private readonly index: number,
    private readonly occupiedSpawn: (x: number, y: number) => boolean,
    private readonly characterObstacle: (collider: Rapier.Collider) => boolean,
    private readonly onFall: (touchesWater: boolean) => boolean,
    private readonly emit: EmitCue,
    private readonly spawnColumns: readonly number[],
    private readonly waterY?: number,
  ) {
    this.body = world.createRigidBody(api.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(width / scale / 2, -config.respawnMargin / scale).lockRotations());
    this.collider = world.createCollider(
      api.ColliderDesc.capsule(config.halfSegment / scale, config.radius / scale)
        .setCollisionGroups(fighterCollisionGroups), this.body,
    );
    this.controller = world.createCharacterController(config.collisionOffset / scale);
    this.controller.setUp(up);
    this.controller.setMaxSlopeClimbAngle(slopeAngle);
    this.controller.setMinSlopeSlideAngle(slopeAngle);
    this.controller.enableAutostep(config.stepHeight / scale, config.stepWidth / scale, false);
    this.controller.enableSnapToGround(config.snapDistance / scale);
    this.probe = new api.Ball((config.radius - config.groundProbeInset) / scale);
    this.collision = new api.CharacterCollision();

  }

  beforeStep(dt: number, readInput: () => CharacterCommand) {
    this.walkDirection = 0;
    if (this.dead || this.pendingSpawn || this.terrainDirty) return;
    const input = readInput();
    if (input.direction) this.direction = input.direction;
    const blasted = this.blastTime > 0;
    if (!blasted && input.jump && (this.grounded || this.supportNormal)) {
      const flip = input.jump === 'backflip';
      this.vx = this.direction * (flip ? -config.backflipBackwardSpeed : config.jumpForwardSpeed);
      this.vy = -(flip ? config.backflipSpeed : config.jumpSpeed);
      this.airborne = input.jump;
      this.emit({ type: 'jump' });
      this.flipDirection = -this.direction;
      this.flipTime = 0;
      this.grounded = false;
      this.supportNormal = undefined;
    } else if (this.grounded) {
      if (!blasted) {
        this.walkDirection = input.direction;
        this.vx = input.direction * config.walkSpeed;
      }
      // A confirmed idle contact needs no sweep into the slope.
      this.vy = !blasted && !input.direction && this.supportNormal ? 0 : config.groundStickSpeed;
    } else {
      if (!blasted && input.direction) {
        // Let the player reverse immediately down a steep face.
        if (this.supportNormal && input.direction * this.supportNormal.x > 0) {
          this.vx = input.direction * config.walkSpeed;
        } else {
          this.vx = approach(this.vx, input.direction * config.airSpeed, config.airAcceleration * dt);
        }
      }
      this.vy = Math.min(config.maxFallSpeed, this.vy + config.gravity * dt);
    }

    const normal = this.supportNormal;
    let vx = this.vx;
    let vy = this.vy;
    const walking = this.walkDirection !== 0 && normal;
    const tangentX = walking ? -normal.y * this.walkDirection : 0;
    const tangentY = walking && normal.x ? normal.x * this.walkDirection : 0;
    const blastDirection = blasted && this.grounded && normal ? Math.sign(vx) : 0;
    if (walking) {
      vx = tangentX * config.walkSpeed - normal.x * config.walkGroundBias;
      vy = tangentY * config.walkSpeed - normal.y * config.walkGroundBias;
    } else if (blastDirection && normal) {
      const downhill = normal.x * vx;
      if (downhill > 0) vx *= -normal.y;
      vy = Math.max(0, downhill) + config.walkGroundBias;
    }

    let movement = this.computeMovement(vx, vy, dt, this.movement);
    if (!this.grounded) {
      movement = this.resolveAirborneWall(vx, vy, dt, movement, blasted);
    }
    if (walking) {
      const requested = config.walkSpeed * dt / scale;
      const minimum = requested * config.walkMinProgressRatio;
      const tolerance = config.walkAnimationMinSpeed * dt / scale;
      const pos = this.body.translation();
      let best = this.walkProgress(movement, pos, tangentX, tangentY, minimum);
      const along = movement.x * tangentX + movement.y * tangentY;
      if (best >= minimum && along > requested + tolerance) {
        // Ground snapping can add tangential travel near the climb limit.
        // Prefer a new collision sweep without the contact bias in that case.
        const retry = this.computeMovement(tangentX * config.walkSpeed, tangentY * config.walkSpeed,
          dt, this.retryMovement);
        const retryAlong = retry.x * tangentX + retry.y * tangentY;
        if (Math.abs(retryAlong - requested) < along - requested &&
          this.walkProgress(retry, pos, tangentX, tangentY, minimum) >= minimum) movement = retry;
      } else if (best < minimum) {
        const retry = this.computeMovement(tangentX * config.walkSpeed, tangentY * config.walkSpeed,
          dt, this.retryMovement);
        const retryProgress = this.walkProgress(retry, pos, tangentX, tangentY, minimum);
        if (retryProgress > best + tolerance) {
          movement = retry;
          best = retryProgress;
        }
        if (best < minimum && tangentY !== 0) {
          const fallback = this.computeMovement(this.vx, 0, dt, this.fallbackMovement);
          const fallbackProgress = this.walkProgress(fallback, pos, tangentX, tangentY, minimum);
          if (fallbackProgress > best + tolerance) {
            movement = fallback;
            best = fallbackProgress;
          }
        }
        // Keep the current contact if every sweep only moves us around the
        // obstacle without making useful progress along the supporting face.
        if (best < minimum) movement = this.retryAutostep(pos, dt, minimum) ?? stationary;
      }
    } else if (blastDirection &&
      movement.x * blastDirection * scale < Math.abs(vx) * dt * config.walkMinProgressRatio) {
      const retry = this.computeMovement(this.vx, 0, dt, this.retryMovement);
      if ((retry.x - movement.x) * blastDirection > 0) movement = retry;
    }
    const pos = this.body.translation();
    this.body.setNextKinematicTranslation({ x: pos.x + movement.x, y: pos.y + movement.y });
    if (this.vy < 0) {
      for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
        if ((this.controller.computedCollision(i, this.collision)?.normal1.y ?? 0) > 0.5) {
          this.vy = 0;
          break;
        }
      }
    }
  }

  private walkProgress(delta: Rapier.Vector, pos: Rapier.Vector, tangentX: number, tangentY: number, minimum: number) {
    const direction = this.walkDirection;
    const forward = delta.x * direction;
    if (forward <= 0) return 0;

    // Require both forward travel and progress along the supporting face.
    const progress = Math.min(delta.x / tangentX, delta.x * tangentX + delta.y * tangentY);
    let needsSupport = progress < minimum;
    if (progress >= minimum && delta.y < 0) {
      for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
        const normal = this.controller.computedCollision(i, this.collision)?.normal1;
        if (normal && normal.x * direction < 0 && -normal.y < minGroundNormal) {
          needsSupport = true;
          break;
        }
      }
    }
    if (!needsSupport) return progress;
    // Even the steepest walkable face needs this much horizontal travel.
    // Avoid probing on a stopped sweep or a numerical correction.
    if (forward < minimum * minGroundNormal) return 0;

    return this.walkEndpointProgress(delta, pos, forward);
  }

  private walkEndpointProgress(delta: Rapier.Vector, pos: Rapier.Vector, forward: number) {
    const support = this.probeGround({ x: pos.x + delta.x, y: pos.y + delta.y });
    if (!support || -support.y < minGroundNormal) return 0;
    return Math.min(forward / -support.y,
      this.walkDirection * (support.x * delta.y - support.y * delta.x));
  }

  private retryAutostep(pos: Rapier.Vector, dt: number, minimum: number) {
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const normal = this.controller.computedCollision(i, this.collision)?.normal1;
      if (!normal || normal.x * this.walkDirection >= 0 || -normal.y >= minGroundNormal) continue;

      // A contact within Rapier's clearance band can suppress its step-up.
      // Retry the stock autostep with a small tolerance on that margin alone.
      const offset = this.controller.offset();
      this.controller.setOffset(offset * 0.92);
      let step: Rapier.Vector;
      try {
        step = this.computeMovement(this.vx, 0, dt, this.fallbackMovement);
      } finally {
        this.controller.setOffset(offset);
      }
      const lift = -step.y * scale;
      const forward = step.x * this.walkDirection;
      if (forward < minimum * minGroundNormal ||
        lift <= config.walkSpeed * dt || lift > config.stepHeight) return;
      if (this.walkEndpointProgress(step, pos, forward) >= minimum) return step;
      return;
    }
  }

  private resolveAirborneWall(vx: number, vy: number, dt: number, movement: Rapier.Vector, blasted: boolean) {
    const direction = Math.sign(this.vx);
    let remaining = Math.abs(this.vx);
    let wall: Rapier.Vector | undefined;
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const normal = this.controller.computedCollision(i, this.collision)?.normal1;
      if (!normal || Math.abs(normal.y) >= minGroundNormal) continue;
      const inward = vx * normal.x + vy * normal.y;
      if (inward >= 0) continue;
      if (blasted && normal.x * direction < 0) {
        remaining = Math.min(remaining, Math.max(0, Math.abs(this.vx) - inward * normal.x * direction));
      }
      if (!wall) wall = { ...normal };
    }
    if (blasted) this.vx = remaining * direction;
    if (!wall) return movement;
    const requestedY = vy * dt / scale;
    const verticalError = Math.abs(movement.y - requestedY);
    const verticalWall = Math.abs(wall.y) * config.radius < config.collisionOffset * 0.01;
    if (verticalWall && verticalError * scale <= config.collisionOffset * 0.01) return movement;
    if (!verticalWall && (vy <= 0 || movement.y >= requestedY * config.walkMinProgressRatio)) return movement;

    // Recheck the tangential motion against every obstacle and keep gravity
    // in the stored vertical velocity.
    const approachX = Math.sign(vx) * Math.max(0, Math.sign(vx) * movement.x) * scale / dt;
    const residualX = verticalWall ? approachX : blasted ? this.vx : vx;
    const intoWall = verticalWall ? 0 : Math.min(0, residualX * wall.x + vy * wall.y);
    const retryX = residualX - intoWall * wall.x;
    const retryY = vy - intoWall * wall.y;
    const retry = this.computeMovement(retryX, retryY, dt, this.retryMovement);
    let best = Math.abs(retry.y - requestedY) < verticalError ? retry : movement;
    if (vy > 0 && best.y < requestedY * config.walkMinProgressRatio) {
      // At a segment endpoint Rapier can still block a tangent at time zero.
      // Resolve the contact with a swept separation within the collision margin.
      const separation = config.collisionOffset / dt;
      const separated = this.computeMovement(retryX + wall.x * separation, retryY, dt, this.fallbackMovement);
      if (Math.abs(separated.y - requestedY) < Math.abs(best.y - requestedY)) best = separated;
    }
    return best;
  }

  private computeMovement(vx: number, vy: number, dt: number, out: Rapier.Vector) {
    this.controller.computeColliderMovement(this.collider, { x: vx * dt / scale, y: vy * dt / scale },
      this.api.QueryFilterFlags.EXCLUDE_SENSORS, fighterCollisionGroups, this.characterObstacle);
    return this.controller.computedMovement(out);
  }

  private probeGround(pos: Rapier.Vector) {
    const centerY = pos.y + config.halfSegment / scale;
    const radius = config.radius / scale;
    const reach = config.groundReach / scale;
    const inset = config.groundProbeInset / scale;
    const ground = this.world.castShape(
      { x: pos.x, y: centerY }, 0, down, this.probe, inset, reach, true,
      this.api.QueryFilterFlags.EXCLUDE_SENSORS, fighterCollisionGroups, this.collider, undefined, this.characterObstacle,
    );
    let normal = ground && -ground.normal1.y >= minJumpSupportNormal ? ground.normal1 : undefined;
    if ((!ground && !this.supportNormal) || normal?.y === -1) return normal;

    // A shape cast reports only its first hit. At a corner this can be a side
    // face, so also look for upward-facing support at actual points under the cap.
    const ray = new this.api.Ray({ x: pos.x, y: centerY }, down);
    for (const fraction of config.groundProbeFractions) {
      const dx = radius * fraction;
      ray.origin.x = pos.x + dx;
      const foot = radius * Math.sqrt(1 - fraction * fraction);
      const hit = this.world.castRayAndGetNormal(ray, foot + reach, false,
        this.api.QueryFilterFlags.EXCLUDE_SENSORS, fighterCollisionGroups,
        this.collider, undefined, this.characterObstacle);
      if (hit && hit.timeOfImpact >= foot - inset &&
        -hit.normal.y >= minJumpSupportNormal && hit.normal.y < (normal?.y ?? 0)) {
        normal = hit.normal;
      }
    }
    return normal;
  }

  afterStep(dt: number) {
    if (this.dead) return;
    const pos = this.body.translation();
    const x = pos.x * scale, y = pos.y * scale;
    const margin = config.respawnMargin;
    const touchesWater = this.waterY !== undefined && y + height >= this.waterY;
    if (this.pendingSpawn || touchesWater || x < -margin || x > this.width + margin || y > this.mapHeight + margin) {
      if (!this.pendingSpawn && touchesWater) this.emit({ type: 'water-splash', projectile: false });
      if (this.pendingSpawn || !this.onFall(touchesWater)) this.respawn();
      return;
    }
    this.terrainDirty = false;
    Object.assign(this.previous, this.current);
    this.motionX = (x - this.current.x) / dt;
    this.motionY = (y - this.current.y) / dt;
    this.current.x = x;
    this.current.y = y;

    const wasGrounded = this.grounded;
    this.supportNormal = this.vy >= 0 ? this.probeGround(pos) : undefined;
    this.grounded = !!this.supportNormal && -this.supportNormal.y >= minGroundNormal;
    if (this.blastTime > 0 && this.supportNormal) {
      // Preserve the impulse in the air; fade the remaining slide on contact.
      const remaining = Math.max(0, this.blastTime - dt);
      this.vx *= remaining / this.blastTime;
      this.blastTime = remaining;
    }
    this.previousWalkDistance = this.walkDistance;
    if (this.grounded && this.walkDirection && this.supportNormal) {
      const normal = this.supportNormal;
      const tangentSpeed = (this.motionY * normal.x - this.motionX * normal.y) * this.walkDirection;
      if (this.motionX * this.walkDirection > config.walkAnimationMinSpeed * -normal.y &&
        tangentSpeed > config.walkAnimationMinSpeed) this.walkDistance += tangentSpeed * dt;
    }
    this.dustCooldown = Math.max(0, this.dustCooldown - dt);
    if (this.grounded) {
      if (!wasGrounded && this.vy > 34) {
        this.emit({ type: 'land', x, y: y + height });
        this.dustCooldown = 0.12;
      } else if (Math.abs(this.motionX) > 20 && this.dustCooldown === 0) {
        this.emit({ type: 'footstep', x, y: y + height });
        this.dustCooldown = 0.09;
      }
      this.vy = 0;
      this.airborne = undefined;
    }
    if (this.airborne === 'backflip') this.flipTime += dt;
  }

  terrainChanged(restored: boolean) {
    if (this.dead) return;
    this.terrainDirty = true;
    this.grounded = false;
    this.supportNormal = undefined;
    const pos = this.body.translation();
    this.body.setNextKinematicTranslation(pos);
    if (restored) {
      const x = pos.x * scale, y = pos.y * scale;
      const radius = config.radius - config.groundProbeInset;
      if ([-config.halfSegment, 0, config.halfSegment].some((offset) => this.overlapsSolid(x, y + offset, radius))) {
        this.pendingSpawn = true;
      }
    }
  }

  private respawn() {
    const { spawnColumns } = this;
    const start = this.index % spawnColumns.length;
    const preferred = [...spawnColumns.slice(start), ...spawnColumns.slice(0, start)];
    let spawn = this.findSpawn(preferred);
    if (!spawn) {
      const columns = Math.ceil(this.width / config.spawnScanStride);
      const scan = Array.from({ length: columns }, (_, i) => this.width * (i + 0.5) / columns);
      spawn = this.findSpawn(scan);
    }
    this.spawnAt(spawn ?? { x: preferred[0], y: -height }, this.direction);
  }

  spawnAt({ x, y }: { x: number; y: number }, facing: -1 | 1) {
    this.direction = facing;
    const position = { x: x / scale, y: y / scale };
    this.body.setTranslation(position, true);
    this.body.setNextKinematicTranslation(position);
    this.current = { x, y };
    this.resetInterpolation();
    this.vx = this.vy = this.motionX = this.motionY = 0;
    this.grounded = false;
    this.supportNormal = undefined;
    this.airborne = undefined;
    this.flipTime = 0;
    this.blastTime = 0;
    this.pendingSpawn = this.terrainDirty = false;
    this.visible = true;
  }

  teleportSequence = 0;

  teleportTo(position: { x: number; y: number }) {
    this.spawnAt(position, this.facing);
    this.world.propagateModifiedBodyPositionsToColliders();
    this.supportNormal = this.probeGround(this.body.translation());
    this.grounded = !!this.supportNormal && -this.supportNormal.y >= minGroundNormal;
    this.walkDirection = 0;
    this.teleportSequence++;
  }

  private findSpawn(columns: readonly number[]) {
    for (const x of columns) {
      const ray = new this.api.Ray({ x: x / scale, y: -config.respawnMargin / scale }, down);
      const hit = this.world.castRayAndGetNormal(ray, (this.mapHeight + config.respawnMargin) / scale, true,
        this.api.QueryFilterFlags.ONLY_FIXED, undefined, this.collider);
      if (!hit || -hit.normal.y < minGroundNormal) continue;
      const groundY = hit.timeOfImpact * scale - config.respawnMargin;
      if (this.waterY !== undefined && groundY >= this.waterY) continue;
      const y = groundY - height - config.spawnClearance;
      if (!this.overlapsSolid(x, y, height) && !this.occupiedSpawn(x, y)) return { x, y };
    }
  }

  interpolatedPosition(alpha: number) {
    return {
      x: this.previous.x + (this.current.x - this.previous.x) * alpha,
      y: this.previous.y + (this.current.y - this.previous.y) * alpha,
    };
  }

  animationFrame(alpha: number, step: number, active: boolean) {
    const distance = this.previousWalkDistance + (this.walkDistance - this.previousWalkDistance) * alpha;
    const walkDelta = distance - this.renderedWalkDistance;
    this.renderedWalkDistance = distance;
    return this.pose(alpha, step, active, walkDelta);
  }

  movementPose(step: number) {
    return this.pose(1, step, true, this.walkDistance - this.previousWalkDistance);
  }

  private pose(alpha: number, step: number, active: boolean, walkDelta: number) {
    const walking = active && this.grounded && this.walkDistance > this.previousWalkDistance;
    return {
      grounded: this.grounded,
      facing: this.direction,
      walking,
      walkNormal: walking ? this.supportNormal : undefined,
      walkDistance: active ? walkDelta : 0,
      rising: this.vy < 0,
      flipProgress: this.airborne === 'backflip'
        ? Math.min(1, Math.max(0, this.flipTime - (1 - alpha) * step) / config.backflipDuration)
        : undefined,
      flipDirection: this.flipDirection,
    };
  }

  weaponRay(held: WeaponConfig['held'], aim: number, facing: number) {
    return weaponRay(held, aim, facing, neutralBody, 0, 1, 0, undefined, held.shotOriginScale);
  }

  get position() { return this.current; }
  get facing() { return this.direction; }

  checkpointState() {
    const body = this.body.translation();
    return {
      position: { ...this.current },
      bodyPosition: { x: body.x * scale, y: body.y * scale },
      velocity: { x: this.vx, y: this.vy },
      motion: { x: this.motionX, y: this.motionY },
      facing: this.direction, grounded: this.grounded, visible: this.visible, dead: this.dead,
      supportNormal: this.supportNormal ? { ...this.supportNormal } : null,
      airborne: this.airborne ?? null, blastTime: this.blastTime,
      flipDirection: this.flipDirection, flipTime: this.flipTime,
      pendingSpawn: this.pendingSpawn, terrainDirty: this.terrainDirty,
    };
  }

  exportMovementState() {
    return { ...this.checkpointState(), walkDirection: this.walkDirection };
  }

  restoreMovementState(state: MovementState) {
    const position = { x: state.bodyPosition.x / scale, y: state.bodyPosition.y / scale };
    this.body.setEnabled(!state.dead);
    this.body.setTranslation(position, true);
    this.body.setNextKinematicTranslation(position);
    this.world.propagateModifiedBodyPositionsToColliders();
    Object.assign(this.current, state.position);
    this.vx = state.velocity.x;
    this.vy = state.velocity.y;
    this.motionX = state.motion.x;
    this.motionY = state.motion.y;
    this.direction = state.facing;
    this.grounded = state.grounded;
    this.supportNormal = state.supportNormal ?? undefined;
    this.airborne = state.airborne ?? undefined;
    this.blastTime = state.blastTime;
    this.flipDirection = state.flipDirection;
    this.flipTime = state.flipTime;
    this.walkDirection = state.walkDirection;
    this.pendingSpawn = state.pendingSpawn;
    this.terrainDirty = state.terrainDirty;
    this.dead = state.dead;
    this.visible = state.visible;
    this.walkDistance = this.dustCooldown = 0;
    this.resetInterpolation();
  }

  get colliderHandle() { return this.collider.handle; }
  get onGround() { return this.grounded; }
  get activeJump() { return this.airborne; }
  get rising() { return this.vy < 0; }
  get canAim() { return this.visible && !this.pendingSpawn && this.airborne !== 'backflip'; }

  get moving() {
    return !this.dead && (this.pendingSpawn || Math.hypot(this.motionX, this.motionY) > 5);
  }
  get enabled() { return !this.dead; }

  kill() {
    this.dead = true;
    this.visible = false;
    this.body.setEnabled(false);
  }

  face(direction: -1 | 1) { this.direction = direction; }

  applyUziHit(horizontal: number, lift: number, airLiftLimit: number) {
    // Air hits can soften a fall or add a small lift without stacking upward speed.
    const vertical = this.grounded ? -lift : Math.min(0, Math.max(-airLiftLimit, -airLiftLimit - this.vy));
    this.applyBlast(horizontal, vertical);
  }

  applyBlast(x: number, y: number) {
    this.vx += x;
    this.vy += y;
    this.grounded = false;
    this.supportNormal = undefined;
    this.blastTime = blastSlideSeconds;
  }

  resetInterpolation() {
    Object.assign(this.previous, this.current);
    this.previousWalkDistance = this.renderedWalkDistance = this.walkDistance;
  }

  blocksSpawn(x: number, y: number, radius: number) {
    return this.visible && Math.hypot(x - this.current.x, y - this.current.y) < radius + height;
  }

  dispose() {
    this.world.removeCharacterController(this.controller);
    this.world.removeRigidBody(this.body);
  }
}
