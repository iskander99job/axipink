export interface DamagePoint { x: number; y: number }
export interface DamageProfile { maxDamage: number; damageRadius: number }

export class DamageSystem {
  private readonly processed = new Set<string>();

  fromExplosion(id: string, origin: DamagePoint, profile: DamageProfile,
    targets: Iterable<{ id: string; position: DamagePoint }>, directId?: string) {
    if (this.processed.has(id)) return [];
    this.processed.add(id);
    const hits: { id: string; amount: number }[] = [];
    for (const target of targets) {
      if (target.id === directId) {
        hits.push({ id: target.id, amount: profile.maxDamage });
        continue;
      }
      const distance = Math.hypot(target.position.x - origin.x, target.position.y - origin.y);
      if (distance >= profile.damageRadius) continue;
      const amount = Math.round(profile.maxDamage * (1 - distance / profile.damageRadius));
      if (amount > 0) hits.push({ id: target.id, amount });
    }
    return hits;
  }
}
