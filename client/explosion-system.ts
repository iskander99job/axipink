import type { EmitCue } from '../shared/game/battle/presentation-cue';
import type { TerrainState } from '../shared/game/terrain/terrain-state';
import type { ExplosionConfig, Point } from './weapon-config';

export interface ExplosionTarget {
  position: Point;
  accelerate(x: number, y: number): void;
}

export class ExplosionSystem {
  constructor(private readonly terrain: TerrainState, private readonly targets: () => Iterable<ExplosionTarget>,
    private readonly onDamage: (id: string, position: Point, config: ExplosionConfig) => void,
    private readonly emit: EmitCue) {}

  cut(position: Point, radius: number) {
    try {
      return this.terrain.cut(position.x, position.y, radius) > 0;
    } catch (error: unknown) {
      console.error('Не удалось вырезать кратер.', error);
      return false;
    }
  }

  detonate(id: string, position: Point, config: ExplosionConfig, damageOrigin = position,
    { hitscan = false, underwater = false }: { hitscan?: boolean; underwater?: boolean } = {}) {
    this.onDamage(id, damageOrigin, config);
    const terrainHit = this.cut(position, config.cutRadius);
    for (const target of this.targets()) {
      const x = target.position.x - position.x, y = target.position.y - position.y;
      const distance = Math.hypot(x, y);
      if (distance >= config.forceRadius) continue;
      const force = config.impulseSpeed * (1 - distance / config.forceRadius);
      target.accelerate(distance ? force * x / distance : 0,
        force * (distance ? y / distance - 0.25 : -1));
    }
    this.emit({ type: 'explosion', x: position.x, y: position.y,
      radius: config.effectRadius ?? config.cutRadius, terrainHit, hitscan, underwater });
  }
}
