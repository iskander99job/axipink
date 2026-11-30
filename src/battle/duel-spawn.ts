export interface SpawnPosition { x: number; y: number }
export interface DuelSpawn extends SpawnPosition { facing: -1 | 1 }

export function chooseDuelSpawns(
  positions: readonly SpawnPosition[],
  worldWidth: number,
  resolve: (position: SpawnPosition) => SpawnPosition | undefined,
  canShareArena: (left: SpawnPosition, right: SpawnPosition) => boolean,
  random: () => number,
): [DuelSpawn, DuelSpawn] {
  const middle = worldWidth / 2;
  const left: DuelSpawn[] = [];
  const right: DuelSpawn[] = [];
  for (const position of positions) {
    if (position.x === middle) continue;
    const spawn = resolve(position);
    if (!spawn) continue;
    if (spawn.x < middle) left.push({ ...spawn, facing: 1 });
    if (spawn.x > middle) right.push({ ...spawn, facing: -1 });
  }

  const pairs: [DuelSpawn, DuelSpawn][] = [];
  for (const a of left) {
    for (const b of right) {
      if (canShareArena(a, b)) pairs.push([a, b]);
    }
  }
  if (!pairs.length) throw new Error('На карте нет безопасной пары точек появления для дуэли.');
  const [a, b] = pairs[Math.floor(random() * pairs.length)];
  return random() < 0.5 ? [a, b] : [b, a];
}
