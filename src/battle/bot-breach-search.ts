import { characterConfig } from '../character-config';
import type { ExplosionConfig, Point } from '../weapon-config';
import type { ShotWorld } from './bot-shot-search';

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export class BotBreachSearch {
  private readonly lanes: { first: Point; last: Point; x: number; y: number; weight: number }[] = [];
  readonly obstacle?: Point;

  constructor(world: Pick<ShotWorld, 'terrainHit'>, private readonly origin: Point, private readonly target: Point) {
    const length = distance(origin, target);
    if (length < characterConfig.radius * 2) return;
    const x = (target.x - origin.x) / length;
    const y = (target.y - origin.y) / length;
    // Sample the center and the top/bottom of the fighter's route.
    for (const dy of [0, -characterConfig.halfSegment, characterConfig.halfSegment]) {
      const from = { x: origin.x, y: origin.y + dy };
      const to = { x: target.x, y: target.y + dy };
      const first = world.terrainHit(from, to);
      if (!first) continue;
      const last = world.terrainHit(to, from) ?? first;
      if (!this.obstacle) this.obstacle = first;
      this.lanes.push({ first, last, x, y, weight: dy ? 0.5 : 1 });
    }
  }

  score(impact: Point, explosion: ExplosionConfig, margin: number) {
    if (distance(this.origin, impact) < Math.max(explosion.damageRadius, explosion.forceRadius) + margin) return 0;
    // Leave room for the capsule and for error in the predicted impact.
    const radius = explosion.cutRadius - characterConfig.radius - 3;
    let opening = 0;
    for (const { first, last, x, y, weight } of this.lanes) {
      if (distance(first, impact) >= radius) continue;
      if (distance(last, impact) < radius) {
        opening += 28 * weight;
      } else {
        const dx = impact.x - first.x;
        const dy = impact.y - first.y;
        const lateral = dx * y - dy * x;
        const depth = dx * x + Math.sqrt(radius ** 2 - lateral ** 2);
        if (depth > characterConfig.radius * 2) opening += Math.min(16, depth * 0.35) * weight;
      }
    }
    if (opening < 8) return 0;
    const damage = explosion.maxDamage * Math.max(0, 1 - distance(this.target, impact) / explosion.damageRadius);
    return opening + damage * 0.5;
  }
}
