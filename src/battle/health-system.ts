export class HealthSystem {
  private readonly values = new Map<string, number>();

  constructor(ids: Iterable<string>, readonly maxHp: number) {
    for (const id of ids) this.values.set(id, maxHp);
  }

  hp(id: string) { return this.values.get(id) ?? 0; }

  damage(id: string, amount: number) {
    const before = this.hp(id);
    if (before <= 0 || !Number.isFinite(amount) || amount <= 0) return 0;
    const after = Math.max(0, before - amount);
    this.values.set(id, after);
    return before - after;
  }
}
