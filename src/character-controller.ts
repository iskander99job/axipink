import { weaponRay, neutralBody } from './weapon-pose';
import type { WeaponConfig } from './weapon-config';
import type { EmitCue } from './presentation-cue';
import type * as Rapier from '@dimforge/rapier2d-compat';
import mapConfig from './assets/geometry-map/map_config.json';
import { characterConfig as config } from './character-config';
import { fighterGroup, unitsPerMeter as scale } from './physics-units';

export type Jump = 'jump' | 'backflip';
export interface CharacterCommand {
  direction: -1 | 0 | 1;
  jump?: Jump;
}

// The ground ray resolves the actual foot height after terrain destruction.
const spawnColumns = mapConfig.spawnPoints.map(({ x }) => x);
const up = { x: 0, y: -1 };
const down = { x: 0, y: 1 };
const height = config.halfSegment + config.radius;
const slopeAngle = config.maxSlopeDegrees * Math.PI / 180;
const minGroundNormal = Math.cos(slopeAngle);
const minJumpSupportNormal = Math.cos(config.maxJumpSupportDegrees * Math.PI / 180);
// Steep slopes keep their tangent motion. Only near-vertical contacts stop horizontal flight.
const maxWallNormalY = 0.1;
const stopped = { x: 0, y: 0 };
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
  private readonly standingFriction: number;
  private readonly controller: Rapier.KinematicCharacterController;
  private readonly probe: Rapier.Ball;
  private readonly capsule: Rapier.Capsule;
  private readonly collision: Rapier.CharacterCollision;
  private readonly movement = { x: 0, y: 0 };
  private readonly retryMovement = { x: 0, y: 0 };
  private previous = { x: 0, y: 0 };
  private current = { x: 0, y: 0 };
  private vx = 0;
  private vy = 0;
  private motionX = 0;
  private motionY = 0;
  private drilling = false;
  private walkDirection: CharacterCommand['direction'] = 0;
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
    private readonly onFall: () => boolean,
    private readonly emit: EmitCue,
  ) {
    this.body = world.createRigidBody(api.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(width / scale / 2, -config.respawnMargin / scale).lockRotations());
    this.collider = world.createCollider(
      api.ColliderDesc.capsule(config.halfSegment / scale, config.radius / scale)
        .setCollisionGroups(fighterCollisionGroups), this.body,
    );
    this.standingFriction = this.collider.friction();
    this.controller = world.createCharacterController(config.collisionOffset / scale);
    this.controller.setUp(up);
    this.controller.setMaxSlopeClimbAngle(slopeAngle);
    this.controller.setMinSlopeSlideAngle(slopeAngle);
    this.controller.enableAutostep(config.stepHeight / scale, config.stepWidth / scale, false);
    this.controller.enableSnapToGround(config.snapDistance / scale);
    this.capsule = new api.Capsule(config.halfSegment / scale, config.radius / scale);
    this.probe = new api.Ball((config.radius - config.groundProbeInset) / scale);
    this.collision = new api.CharacterCollision();

  }

  beforeStep(dt: number, readInput: () => CharacterCommand) {
    this.walkDirection = 0;
    this.drilling = false;
    if (this.dead || this.pendingSpawn || this.terrainDirty || this.body.isDynamic()) return;
    const input = readInput();
    if (input.direction) this.direction = input.direction;
    this.blastTime = Math.max(0, this.blastTime - dt);
    let edgeStep: Rapier.Vector | undefined;
    if (input.jump && (this.grounded || (this.supportNormal && !this.blastTime))) {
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
      if (!this.blastTime) {
        this.walkDirection = input.direction;
        this.vx = input.direction * config.walkSpeed;
      }
      this.vy = config.groundStickSpeed;
    } else if (!this.blastTime && input.direction && this.supportNormal &&
        input.direction * this.supportNormal.x < 0 &&
        (edgeStep = this.stepUp(input.direction * config.walkSpeed * dt / scale))) {
      // The rounded foot can still be on the steep part of a short lip.
      this.walkDirection = input.direction;
      this.vx = input.direction * config.walkSpeed;
      this.vy = 0;
    } else {
      if (input.direction) {
        // Let the player reverse immediately down a steep face. Keep gravity
        // and the existing air acceleration during jumps and explosion flight.
        if (!this.blastTime && this.supportNormal && input.direction * this.supportNormal.x > 0) {
          this.vx = input.direction * config.walkSpeed;
        } else {
          this.vx = approach(this.vx, input.direction * config.airSpeed, config.airAcceleration * dt);
        }
      }
      this.vy = Math.min(config.maxFallSpeed, this.vy + config.gravity * dt);
    }

    const movement = edgeStep ?? (this.walkDirection && this.supportNormal
      ? this.walkMovement(this.walkDirection, this.supportNormal, dt)
      : this.computeMovement(this.vx, this.vy, dt, this.movement));
    if (movement === stopped) this.vx = this.vy = 0;
    const pos = this.body.translation();
    this.body.setNextKinematicTranslation({ x: pos.x + movement.x, y: pos.y + movement.y });
    if (!this.walkDirection || this.vy < 0) {
      for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
        const normal = this.controller.computedCollision(i, this.collision)?.normal1;
        if (!normal) continue;
        if (!this.walkDirection && Math.abs(normal.y) <= maxWallNormalY && this.vx * normal.x < 0) {
          this.vx = 0;
        }
        if (this.vy < 0 && normal.y > 0.5) this.vy = 0;
      }
    }
  }

  canWalk(direction: -1 | 1, dt: number) {
    if (!this.supportNormal || this.pendingSpawn || this.body.isDynamic()) return false;
    const move = this.grounded ? this.walkMovement(direction, this.supportNormal, dt) :
      direction * this.supportNormal.x < 0 ? this.stepUp(direction * config.walkSpeed * dt / scale) : undefined;
    if (!move || move.x * direction <= config.collisionOffset / scale) return false;
    const position = this.body.translation();
    const x = position.x + move.x;
    const normal = this.probeGround({ x, y: position.y + move.y });
    return x >= config.radius / scale && x <= (this.width - config.radius) / scale &&
      !!normal && (-normal.y >= minGroundNormal || move.y < 0);
  }

  private walkMovement(direction: -1 | 1, support: Rapier.Vector, dt: number) {
    // Let the walk solver classify the faces before attempting a step. Native
    // autostep can otherwise boost the capsule onto an unwalkable crater face.
    this.controller.disableAutostep();
    try {
      return this.solveWalkMovement(direction, support, dt);
    } finally {
      this.controller.enableAutostep(config.stepHeight / scale, config.stepWidth / scale, false);
    }
  }

  private solveWalkMovement(direction: -1 | 1, support: Rapier.Vector, dt: number) {
    const speed = direction * config.walkSpeed;
    const tangentX = -support.y * speed;
    const tangentY = support.x * speed;
    const expectedProgress = Math.abs(tangentX) * dt / scale;
    const minProgress = expectedProgress * config.walkMinProgressRatio;
    let move = this.computeMovement(tangentX - support.x * config.walkGroundBias,
      tangentY - support.y * config.walkGroundBias, dt, this.movement);

    let climbNormal: Rapier.Vector | undefined;
    let steepFace = false;
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const normal = this.controller.computedCollision(i, this.collision)?.normal1;
      if (!normal || normal.x * direction >= support.x * direction) continue;
      const upDot = -normal.y;
      if (upDot > maxWallNormalY && upDot < minGroundNormal) steepFace = true;
      if (!climbNormal && upDot >= minGroundNormal) climbNormal = normal;
    }

    const stepDx = speed * dt / scale;
    // A steep contact can be a short rim. Require a clear capsule path to
    // walkable ground before letting the character climb it.
    if (steepFace) return this.stepUp(stepDx) ?? stopped;

    const position = this.body.translation();
    const supported = (candidate: Rapier.Vector) => {
      const ground = this.probeGround({ x: position.x + candidate.x, y: position.y + candidate.y });
      return !!ground && -ground.y >= minGroundNormal;
    };
    // Upward movement must still end on walkable support. A downhill edge
    // can be walked off normally and is handled by gravity on the next step.
    if (move.y < 0 && !supported(move)) move = stopped;
    if (move.x * direction >= expectedProgress * 0.9) return move;

    if (climbNormal) {
      const uphill = this.computeMovement(-climbNormal.y * speed, climbNormal.x * speed, dt, this.retryMovement);
      const progress = uphill.x * direction;
      if (progress >= minProgress && progress > move.x * direction && supported(uphill)) return uphill;
    }

    const retry = this.computeMovement(tangentX, tangentY, dt, this.retryMovement);
    const best = retry.x * direction > move.x * direction && (retry.y >= 0 || supported(retry)) ? retry : move;
    if (best.x * direction >= minProgress) return best;
    // At a blocked face Rapier can return separation or ground snap with
    // almost no forward travel. Applying it would change the next support
    // probe and let held input push the capsule back into the same contact.
    return this.stepUp(stepDx) ?? stopped;
  }

  private stepUp(dx: number) {
    const position = this.body.translation();
    const maxLift = config.stepHeight / scale;
    const offset = config.collisionOffset / scale;
    const flags = this.api.QueryFilterFlags.EXCLUDE_SENSORS;
    const sweep = (from: Rapier.Vector, travel: Rapier.Vector, distance: number, clearance = 0) =>
      this.world.castShape(from, 0, travel, this.capsule, clearance, distance, false,
        flags, fighterCollisionGroups, this.collider, undefined, this.characterObstacle);

    // Use the rounded capsule for both clearance and landing. The first
    // contact at the new position may still be on the side of an edge.
    const ceiling = sweep(position, up, maxLift, offset);
    const lift = ceiling ? ceiling.time_of_impact - offset * 0.1 : maxLift;
    if (lift <= 0) return;
    const raised = { x: position.x, y: position.y - lift };
    const direction = Math.sign(dx);
    const across = { x: direction, y: 0 };
    if (sweep(raised, across, Math.abs(dx), offset)) return;
    const ground = sweep({ x: raised.x + dx, y: raised.y }, down, lift, offset);
    if (!ground || ground.time_of_impact >= lift) return;
    const dy = ground.time_of_impact - lift;
    const landing = this.probeGround({ x: position.x + dx, y: position.y + dy });
    if (!landing) return;
    if (-ground.normal1.y < minGroundNormal || -landing.y < minGroundNormal) {
      const ahead = dx + direction * config.stepWidth / scale;
      if (sweep(raised, across, Math.abs(ahead), offset)) return;
      const top = sweep({ x: raised.x + ahead, y: raised.y }, down, lift, offset);
      if (!top || -top.normal1.y < minGroundNormal) return;
    }
    return { x: dx, y: dy };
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
    // An initial overlap can yield a separation normal instead of the surface normal.
    // In that case the rays below must confirm support under the feet.
    let normal = ground && ground.time_of_impact > 0 && -ground.normal1.y >= minJumpSupportNormal
      ? ground.normal1 : undefined;
    if ((!ground && !this.supportNormal) || (normal && -normal.y >= minGroundNormal)) return normal;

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
    if (this.pendingSpawn || x < -margin || x > this.width + margin || y > this.mapHeight + margin) {
      if (this.pendingSpawn || !this.onFall()) this.respawn();
      return;
    }
    this.terrainDirty = false;
    Object.assign(this.previous, this.current);
    this.motionX = (x - this.current.x) / dt;
    this.motionY = (y - this.current.y) / dt;
    this.current.x = x;
    this.current.y = y;

    const wasGrounded = this.grounded;
    const dynamic = this.body.isDynamic();
    if (dynamic) {
      const velocity = this.body.linvel();
      this.vx = velocity.x * scale;
      this.vy = velocity.y * scale;
    }
    this.supportNormal = this.vy >= (dynamic ? -1 : 0) ? this.probeGround(pos) : undefined;
    this.grounded = !!this.supportNormal && -this.supportNormal.y >= minGroundNormal;
    this.previousWalkDistance = this.walkDistance;
    const forward = (x - this.previous.x) * this.walkDirection;
    if (forward > 0 && (this.grounded || this.drilling)) {
      this.walkDistance += this.drilling ? Math.hypot(forward, y - this.previous.y) : forward;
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
    if (dynamic && (this.grounded || this.body.isSleeping())) this.resumeKinematicMovement();
    if (this.airborne === 'backflip') this.flipTime += dt;
  }

  terrainChanged(restored: boolean) {
    if (this.dead) return;
    this.terrainDirty = true;
    this.grounded = false;
    this.supportNormal = undefined;
    const pos = this.body.translation();
    if (this.body.isDynamic()) this.body.wakeUp();
    else this.body.setNextKinematicTranslation(pos);
    if (restored) {
      const x = pos.x * scale, y = pos.y * scale;
      const radius = config.radius - config.groundProbeInset;
      if ([-config.halfSegment, 0, config.halfSegment].some((offset) => this.overlapsSolid(x, y + offset, radius))) {
        this.pendingSpawn = true;
      }
    }
  }

  private respawn() {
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

  private teleportCount = 0;
  get teleportRevision() { return this.teleportCount; }

  teleportTo(position: { x: number; y: number }) {
    this.spawnAt(position, this.direction);
    this.body.setLinvel({ x: 0, y: 0 }, true);
    this.body.setAngvel(0, true);
    this.world.propagateModifiedBodyPositionsToColliders();
    this.teleportCount++;
  }

  spawnAt({ x, y }: { x: number; y: number }, facing: -1 | 1) {
    if (this.body.isDynamic()) this.resumeKinematicMovement();
    this.direction = facing;
    this.drilling = false;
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

  private findSpawn(columns: readonly number[]) {
    for (const x of columns) {
      const ray = new this.api.Ray({ x: x / scale, y: -config.respawnMargin / scale }, down);
      const hit = this.world.castRayAndGetNormal(ray, (this.mapHeight + config.respawnMargin) / scale, true,
        this.api.QueryFilterFlags.ONLY_FIXED, undefined, this.collider);
      if (!hit || -hit.normal.y < minGroundNormal) continue;
      const y = hit.timeOfImpact * scale - config.respawnMargin - height - config.spawnClearance;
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
    return {
      grounded: this.grounded,
      facing: this.direction,
      drilling: active && this.drilling,
      walking: active && (this.grounded || this.drilling) && this.walkDirection * this.motionX > config.walkAnimationMinSpeed,
      walkDistance: active ? walkDelta : 0,
      rising: this.vy < 0,
      flipProgress: this.airborne === 'backflip'
        ? Math.min(1, Math.max(0, this.flipTime - (1 - alpha) * step) / config.backflipDuration)
        : undefined,
      flipDirection: this.flipDirection,
    };
  }

  weaponRay(held: WeaponConfig['held'], aim: number, facing: number) {
    return weaponRay(held, aim, facing, neutralBody, 0, 1, 0);
  }

  get position() { return this.current; }
  get facing() { return this.direction; }
  get colliderHandle() { return this.collider.handle; }
  get onGround() { return this.grounded; }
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

  applyBulletImpulse(x: number, y: number, limits: { horizontal: number; upward: number }) {
    if (!this.body.isDynamic()) this.resumeDynamicMovement();
    const v = this.body.linvel();
    const horizontal = limits.horizontal / scale;
    const vx = Math.max(-horizontal, Math.min(horizontal, v.x + x / scale));
    const vy = Math.max(-limits.upward / scale, v.y + y / scale);
    this.applyVelocityImpulse(vx - v.x, vy - v.y);
    this.grounded = false;
    this.supportNormal = undefined;
  }

  checkpointMotion() {
    return { vx: this.vx, vy: this.vy, dynamic: this.body.isDynamic(), blastTime: this.blastTime };
  }

  restoreMotion({ vx, vy, dynamic, blastTime }: ReturnType<CharacterController['checkpointMotion']>) {
    this.vx = vx;
    this.vy = vy;
    this.blastTime = blastTime;
    if (dynamic) this.resumeDynamicMovement();
  }

  private resumeDynamicMovement() {
    this.body.setBodyType(this.api.RigidBodyType.Dynamic, true);
    // Let Rapier resolve the wall's normal impulse without friction braking the fall.
    this.collider.setFriction(0);
    this.collider.setFrictionCombineRule(this.api.CoefficientCombineRule.Min);
    this.body.setGravityScale(config.gravity / (this.world.gravity.y * scale), true);
    this.body.enableCcd(true);
    this.body.recomputeMassPropertiesFromColliders();
    this.body.setLinvel({ x: this.vx / scale, y: this.grounded ? 0 : this.vy / scale }, true);
  }

  private applyVelocityImpulse(x: number, y: number) {
    const mass = this.body.mass();
    this.body.applyImpulse({ x: x * mass, y: y * mass }, true);
  }

  private resumeKinematicMovement() {
    this.body.setBodyType(this.api.RigidBodyType.KinematicPositionBased, true);
    this.collider.setFriction(this.standingFriction);
    this.collider.setFrictionCombineRule(this.api.CoefficientCombineRule.Average);
    this.body.enableCcd(false);
    this.body.setNextKinematicTranslation(this.body.translation());
    this.blastTime = 0;
  }

  moveWithTerrainTool(speed: number, dt: number) {
    this.drilling = this.grounded;
    this.walkDirection = speed < 0 ? -1 : 1;
    this.vx = speed;
    this.vy = this.grounded ? config.groundStickSpeed : Math.min(config.maxFallSpeed, this.vy + config.gravity * dt);
    const movement = this.computeMovement(this.vx, this.vy, dt, this.movement);
    const position = this.body.translation();
    this.body.setNextKinematicTranslation({ x: position.x + movement.x, y: position.y + movement.y });
    return { x: (position.x + movement.x) * scale, y: (position.y + movement.y) * scale };
  }

  driveThroughTerrain(position: Rapier.Vector) {
    this.drilling = true;
    this.walkDirection = position.x < this.current.x ? -1 : 1;
    this.body.setNextKinematicTranslation({ x: position.x / scale, y: position.y / scale });
    this.vx = this.vy = 0;
  }

  get canDriveTerrainTool() { return this.enabled && this.visible && !this.blastTime && !this.body.isDynamic(); }

  applyBlast(x: number, y: number) {
    if (this.body.isDynamic()) this.applyVelocityImpulse(x / scale, y / scale);
    this.vx += x;
    this.vy += y;
    this.grounded = false;
    this.blastTime = 0.18;
  }

  resetInterpolation() {
    Object.assign(this.previous, this.current);
    this.previousWalkDistance = this.renderedWalkDistance = this.walkDistance;
  }

  blocksSpawn(x: number, y: number, radius: number) {
    return this.visible && Math.hypot(x - this.current.x, y - this.current.y) < radius + height;
  }

  stats() {
    const state = this.grounded ? (Math.abs(this.motionX) > 1 ? 'ходьба' : 'покой')
      : this.airborne === 'backflip' ? 'backflip' : this.vy < 0 ? 'прыжок' : 'падение';
    const normal = this.supportNormal;
    const angle = normal && Math.atan2(normal.x, -normal.y) * 180 / Math.PI;
    return { grounded: this.grounded, state, angle, x: this.current.x, y: this.current.y,
      vx: this.motionX, vy: this.motionY };
  }

  dispose() {
    this.world.removeCharacterController(this.controller);
    this.world.removeRigidBody(this.body);
  }
}
