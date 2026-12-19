export class HealthSystem {
  private readonly fighters = new Map<string, { hp: number; readonly maxHp: number }>();

  constructor(fighters: Iterable<{ id: string; maxHp: number }>) {
    for (const { id, maxHp } of fighters) this.fighters.set(id, { hp: maxHp, maxHp });
  }

  hp(id: string) { return this.fighters.get(id)?.hp ?? 0; }
  maxHp(id: string) { return this.fighters.get(id)?.maxHp ?? 0; }

  damage(id: string, amount: number) {
    const fighter = this.fighters.get(id);
    if (!fighter || fighter.hp <= 0 || !Number.isFinite(amount) || amount <= 0) return 0;
    const before = fighter.hp;
    fighter.hp = Math.max(0, before - amount);
    return before - fighter.hp;
  }
}
