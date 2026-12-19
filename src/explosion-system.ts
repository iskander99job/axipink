import type { EmitCue } from './presentation-cue';
import type { TerrainState } from './terrain-state';
import type { ExplosionConfig, Point } from './weapon-config';

export interface ExplosionTarget {
  position: Point;
  accelerate(x: number, y: number): void;
}

export class ExplosionSystem {
  constructor(private readonly terrain: TerrainState, private readonly targets: () => Iterable<ExplosionTarget>,
    private readonly onDamage: (id: string, position: Point, config: ExplosionConfig) => void,
    private readonly emit: EmitCue) {}

  detonate(id: string, position: Point, config: ExplosionConfig, damageOrigin = position) {
    let terrainHit = false;
    this.onDamage(id, damageOrigin, config);
    try {
      terrainHit = this.terrain.cut(position.x, position.y, config.cutRadius) > 0;
    } catch (error: unknown) {
      console.error('Не удалось вырезать кратер.', error);
    }
    for (const target of this.targets()) {
      const x = target.position.x - position.x, y = target.position.y - position.y;
      const distance = Math.hypot(x, y);
      if (distance >= config.forceRadius) continue;
      const force = config.impulseSpeed * (1 - distance / config.forceRadius);
      target.accelerate(distance ? force * x / distance : 0,
        force * (distance ? y / distance - 0.25 : -1));
    }
    this.emit({ type: 'explosion', x: position.x, y: position.y, radius: config.cutRadius, terrainHit });
  }
}
