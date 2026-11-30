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
const collisionOffset = config.collisionOffset / scale;
const groundReach = config.groundReach / scale;
const groundInset = config.groundProbeInset / scale;
const groundRadius = config.radius / scale;
const height = config.halfSegment + config.radius;
const slopeAngle = config.maxWalkSlopeDegrees * Math.PI / 180;
const minGroundNormal = Math.cos(slopeAngle);
const maxWalkRise = Math.tan(slopeAngle);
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
  private readonly groundRay: Rapier.Ray;
  private readonly groundOrigin = { x: 0, y: 0 };
  private readonly travel = { x: 0, y: 0 };
  private readonly collision: Rapier.CharacterCollision;
  private readonly movement = { x: 0, y: 0 };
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
    this.controller = world.createCharacterController(collisionOffset);
    this.controller.setUp(up);
    this.controller.setMaxSlopeClimbAngle(slopeAngle);
    this.controller.setMinSlopeSlideAngle(slopeAngle);
    this.controller.enableSnapToGround(config.snapDistance / scale);
    this.probe = new api.Ball((config.radius - config.groundProbeInset) / scale);
    this.groundRay = new api.Ray({ x: 0, y: 0 }, down);
    this.collision = new api.CharacterCollision();
  }

  beforeStep(dt: number, readInput: () => CharacterCommand) {
    this.walkDirection = 0;
    this.drilling = false;
    if (this.dead || this.pendingSpawn || this.terrainDirty || this.body.isDynamic()) return;
    const input = readInput();
    if (input.direction) this.direction = input.direction;
    this.blastTime = Math.max(0, this.blastTime - dt);
    const pos = this.body.translation();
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
    } else {
      if (input.direction) this.vx = approach(this.vx, input.direction * config.airSpeed, config.airAcceleration * dt);
      this.vy = Math.min(config.maxFallSpeed, this.vy + config.gravity * dt);
    }

    const movement = this.walkDirection && this.supportNormal
      ? this.walkMovement(this.walkDirection, this.supportNormal, dt)
      : this.computeMovement(this.vx, this.vy, dt);
    if (movement === stopped) this.vx = this.vy = 0;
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
    return this.walkDestination(direction, dt) !== undefined;
  }

  walkDestination(direction: -1 | 1, dt: number) {
    const support = this.supportNormal;
    if (!this.grounded || !support || this.pendingSpawn || this.body.isDynamic()) return;
    const position = this.body.translation();
    const move = this.walkMovement(direction, support, dt);
    if (move.x * direction <= collisionOffset) return;
    const x = position.x + move.x;
    const y = position.y + move.y;
    if (x < groundRadius || x > (this.width - config.radius) / scale) return;
    const normal = this.probeGround(x, y);
    if (normal && -normal.y >= minGroundNormal) return { x: x * scale, y: y * scale };
  }

  private walkMovement(direction: -1 | 1, support: Rapier.Vector, dt: number) {
    const speed = direction * config.walkSpeed;
    const movement = this.computeMovement(-support.y * speed - support.x * config.walkGroundBias,
      support.x * speed - support.y * config.walkGroundBias, dt);
    // Tiny corrections are normal at seams. A larger rise without forward
    // progress would let a held direction push the capsule up a wall.
    const forward = movement.x * direction;
    if (forward <= 0 || -movement.y > forward * maxWalkRise + collisionOffset) return stopped;
    return movement;
  }

  private computeMovement(vx: number, vy: number, dt: number) {
    this.travel.x = vx * dt / scale;
    this.travel.y = vy * dt / scale;
    this.controller.computeColliderMovement(this.collider, this.travel,
      this.api.QueryFilterFlags.EXCLUDE_SENSORS, fighterCollisionGroups, this.characterObstacle);
    return this.controller.computedMovement(this.movement);
  }

  private probeGround(x: number, y: number) {
    const centerY = y + config.halfSegment / scale;
    this.groundOrigin.x = x;
    this.groundOrigin.y = centerY;
    const flags = this.api.QueryFilterFlags.EXCLUDE_SENSORS;
    const ground = this.world.castShape(this.groundOrigin, 0, down, this.probe, groundInset, groundReach, true,
      flags, fighterCollisionGroups, this.collider, undefined, this.characterObstacle);
    if (!ground && !this.supportNormal) return;
    const normal = ground && ground.time_of_impact > 0 && -ground.normal1.y >= minJumpSupportNormal
      ? ground.normal1 : undefined;
    if (normal && -normal.y >= minGroundNormal) return normal;

    // When the rounded foot first meets an edge or overlaps, confirm support
    // directly under its center. Keep shallow side contact for launching a jump.
    const ray = this.groundRay;
    ray.origin.x = x;
    ray.origin.y = centerY;
    const hit = this.world.castRayAndGetNormal(ray, groundRadius + groundReach, false,
      flags, fighterCollisionGroups, this.collider, undefined, this.characterObstacle);
    if (hit && hit.timeOfImpact >= groundRadius - groundInset &&
        -hit.normal.y >= minJumpSupportNormal && hit.normal.y < (normal?.y ?? 0)) return hit.normal;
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
    this.supportNormal = this.vy >= (dynamic ? -1 : 0) ? this.probeGround(pos.x, pos.y) : undefined;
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
    const movement = this.computeMovement(this.vx, this.vy, dt);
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
