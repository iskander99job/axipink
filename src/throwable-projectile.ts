import type * as Rapier from '@dimforge/rapier2d-compat';
import { unitsPerMeter } from './physics-units';
import type { Point, ThrowableConfig } from './weapon-config';

/** Shared rest detection for a projectile carried by a dynamic Rapier body. */
export class ThrowableProjectile {
  private quiet = 0;
  private madeContact = false;
  private attachment?: { normal: Point; detonationAge: number };

  get surfaceNormal() { return this.attachment?.normal; }

  constructor(private readonly config: ThrowableConfig) {}

  onContact(body: Rapier.RigidBody) {
    if (this.madeContact) return;
    this.madeContact = true;
    body.setLinearDamping(this.config.contactLinearDamping);
  }

  stick(body: Rapier.RigidBody, center: Point, normal: Point, age: number) {
    const spec = this.config.stickToTerrain;
    if (!spec || this.attachment) return;
    this.attachment = { normal, detonationAge: age + spec.delaySeconds };
    body.setLinvel({ x: 0, y: 0 }, false);
    body.setAngvel(0, false);
    body.setTranslation(center, false);
    body.setRotation(Math.atan2(normal.y, normal.x) + Math.PI / 2, false);
    body.setEnabled(false);
  }

  shouldDetonate(dt: number, age: number, world: Rapier.World, body: Rapier.RigidBody, collider: Rapier.Collider) {
    if (this.config.stickToTerrain) {
      return !!this.attachment && age + 1e-9 >= this.attachment.detonationAge;
    }
    const velocity = body.linvel();
    const slow = Math.hypot(velocity.x, velocity.y) * unitsPerMeter <= 5 && Math.abs(body.angvel()) <= 0.6;
    let inContact = body.isSleeping();
    if (slow && !inContact) {
      world.contactPairsWith(collider, (other) => {
        world.contactPair(collider, other, (manifold) => {
          if (manifold.numSolverContacts() > 0) inContact = true;
        });
      });
    }
    this.quiet = slow && inContact ? this.quiet + dt : 0;
    return this.quiet + 1e-9 >= this.config.restSeconds;
  }
}
