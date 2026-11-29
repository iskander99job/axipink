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
  private readonly teleportProbe: Rapier.Capsule;
  private readonly collision: Rapier.CharacterCollision;
  private readonly movement = { x: 0, y: 0 };
  private readonly retryMovement = { x: 0, y: 0 };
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
  private teleportExit?: 'contact' | 'fall';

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
    this.controller = world.createCharacterController(config.collisionOffset / scale);
    this.controller.setUp(up);
    this.controller.setMaxSlopeClimbAngle(slopeAngle);
    this.controller.setMinSlopeSlideAngle(slopeAngle);
    this.controller.enableAutostep(config.stepHeight / scale, config.stepWidth / scale, false);
    this.controller.enableSnapToGround(config.snapDistance / scale);
    this.probe = new api.Ball((config.radius - config.groundProbeInset) / scale);
    this.collision = new api.CharacterCollision();
    this.teleportProbe = new api.Capsule(config.halfSegment / scale, (config.radius + config.collisionOffset) / scale);

  }

  beforeStep(dt: number, readInput: () => CharacterCommand) {
    this.walkDirection = 0;
    if (this.dead || this.pendingSpawn || this.terrainDirty) return;
    const position = this.body.translation();
    if (this.teleportExit && this.resolveTeleportOverlap(position)) return;
    const input = readInput();
    if (input.direction) this.direction = input.direction;
    this.blastTime = Math.max(0, this.blastTime - dt);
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

    const normal = this.supportNormal;
    let vx = this.vx;
    let vy = this.vy;
    if (this.walkDirection && normal) {
      // Follow the downhill tangent. For uphill motion, let Rapier project
      // horizontal intent onto the face it actually hits at this position.
      const downhill = normal.x * vx;
      if (downhill > 0) vx *= -normal.y;
      vy = Math.max(0, downhill) + config.walkGroundBias;
    }

    let movement = this.computeMovement(vx, vy, dt, this.movement);
    if (this.walkDirection &&
      movement.x * this.walkDirection * scale < Math.abs(vx) * dt * config.walkMinProgressRatio) {
      // Remove the downward bias when it pins the capsule in a corner.
      // Both candidates are swept from the same position with all obstacles enabled.
      const retry = this.computeMovement(this.vx, 0, dt, this.retryMovement);
      if ((retry.x - movement.x) * this.walkDirection > 0) movement = retry;
    }
    this.body.setNextKinematicTranslation({ x: position.x + movement.x, y: position.y + movement.y });
    if (this.vy < 0) {
      for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
        if ((this.controller.computedCollision(i, this.collision)?.normal1.y ?? 0) > 0.5) {
          this.vy = 0;
          break;
        }
      }
    }
  }

  private computeMovement(vx: number, vy: number, dt: number, out: Rapier.Vector) {
    this.controller.computeColliderMovement(this.collider, { x: vx * dt / scale, y: vy * dt / scale },
      this.api.QueryFilterFlags.EXCLUDE_SENSORS, fighterCollisionGroups, this.movementObstacle);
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
    this.supportNormal = !this.teleportExit && this.vy >= 0 ? this.probeGround(pos) : undefined;
    this.grounded = !!this.supportNormal && -this.supportNormal.y >= minGroundNormal;
    this.previousWalkDistance = this.walkDistance;
    if (this.grounded && this.walkDirection) {
      this.walkDistance += Math.max(0, (x - this.previous.x) * this.walkDirection);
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
    this.teleportCount++;
    this.teleportExit = 'contact';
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
    this.teleportExit = undefined;
    this.visible = true;
  }

  private readonly movementObstacle = (collider: Rapier.Collider) =>
    (this.teleportExit !== 'fall' || !!collider.parent()) && this.characterObstacle(collider);

  private resolveTeleportOverlap(position: Rapier.Vector) {
    const inside = this.overlapsSolid(position.x * scale, position.y * scale, 0);
    const terrain = this.world.intersectionWithShape(position, 0, this.teleportProbe,
      this.api.QueryFilterFlags.ONLY_FIXED, undefined, this.collider, undefined, (collider) => !collider.parent());
    if (!inside && !terrain) {
      this.teleportExit = undefined;
      return false;
    }

    // Resolve a surface overlap as a contact after placing the capsule at the impact point.
    const contact = this.teleportExit === 'contact' && !inside && terrain?.contactShape(this.teleportProbe, position, 0, 0);
    this.teleportExit = 'fall';
    if (!contact) return false;
    const separation = Math.max(0, -contact.distance) + config.collisionOffset / scale;
    this.body.setNextKinematicTranslation({
      x: position.x + contact.normal1.x * separation,
      y: position.y + contact.normal1.y * separation,
    });
    // If several contours still overlap, gravity takes the capsule through until it clears them.
    return true;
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
      walking: active && this.grounded && this.walkDirection * this.motionX > config.walkAnimationMinSpeed,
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

  applyBlast(x: number, y: number) {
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
