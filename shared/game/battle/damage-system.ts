import { characterConfig } from '../character/character-config';

export interface DamagePoint { x: number; y: number }
export interface DamageProfile { maxDamage: number; damageRadius: number; projectileRadius?: number }

export interface Blast { origin: DamagePoint; profile: DamageProfile }

export function blastDamage(position: DamagePoint, origin: DamagePoint, profile: DamageProfile) {
  const dx = position.x - origin.x;
  const dy = Math.abs(position.y - origin.y);
  // For round projectiles, measure the gap to the fighter's vertical capsule.
  const distance = profile.projectileRadius === undefined
    ? Math.hypot(dx, dy)
    : Math.max(0, Math.hypot(dx, Math.max(0, dy - characterConfig.halfSegment))
      - characterConfig.radius - profile.projectileRadius);
  if (distance >= profile.damageRadius) return 0;
  return Math.round(profile.maxDamage * (1 - distance / profile.damageRadius));
}

export class DamageSystem {
  private readonly processed = new Set<string>();

  fromExplosion(id: string, origin: DamagePoint, profile: DamageProfile,
    targets: Iterable<{ id: string; position: DamagePoint }>) {
    if (this.processed.has(id)) return [];
    this.processed.add(id);
    const hits: { id: string; amount: number }[] = [];
    for (const target of targets) {
      const amount = blastDamage(target.position, origin, profile);
      if (amount > 0) hits.push({ id: target.id, amount });
    }
    return hits;
  }
}
