import type * as Rapier from '@dimforge/rapier2d-compat';
import { unitsPerMeter } from './physics-units';
import type { ThrowableConfig } from './weapon-config';

/** Shared rest detection for a projectile carried by a dynamic Rapier body. */
export class ThrowableProjectile {
  private quiet = 0;
  private madeContact = false;

  constructor(private readonly config: ThrowableConfig) {}

  onContact(body: Rapier.RigidBody) {
    if (this.madeContact) return;
    this.madeContact = true;
    body.setLinearDamping(this.config.contactLinearDamping);
  }

  shouldDetonate(dt: number, world: Rapier.World, body: Rapier.RigidBody, collider: Rapier.Collider) {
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
