import bazookaLevel1 from './assets/weapons/bazooka/level1/weapon.config.json';
import bazookaLevel2 from './assets/weapons/bazooka/level2/weapon.config.json';
import bazookaLevel3 from './assets/weapons/bazooka/level3/weapon.config.json';

export const minAimAngle = bazookaLevel1.props.minAimAngle.value;
export const maxAimAngle = bazookaLevel1.props.maxAimAngle.value;

// Distances and speeds use map units, time uses seconds.
export interface Point { x: number; y: number }

export interface ExplosionConfig {
  cutRadius: number;
  forceRadius: number;
  impulseSpeed: number;
  maxDamage: number;
  damageRadius: number;
}

export interface WeaponConfig {
  label: string;
  held: { art: string; minAimAngle: number; maxAimAngle: number; scale: number; nativeDirection?: -1 | 1; pivot: Point; mount: Point; nearGrip: Point; farGrip?: Point; muzzle: Point };
  projectile: { art: string; width: number; pivot: Point; radius: number; gravityScale: number; restitution: number;
    mode: 'impact' | 'timer'; lifetime: number; orientToVelocity: boolean };
  minSpeed: number;
  maxSpeed: number;
  chargeSeconds: number;
  explosion: ExplosionConfig;
}

export interface WeaponStat {
  name: string;
  value: number;
  hiddenInShop?: boolean;
}

interface BazookaLevelConfig {
  level: number;
  displayName: string;
  nativeFacing: string;
  scale: number;
  pivot: Point;
  offset: Point;
  grip_near: Point;
  grip_far: Point;
  muzzle: Point;
  props: Record<keyof ExplosionConfig | 'minSpeed' | 'maxSpeed' | 'chargeSeconds' |
    'projectileRadius' | 'projectileWidth' | 'projectilePivotX' | 'projectilePivotY' |
    'gravityScale' | 'restitution' | 'lifetime' | 'minAimAngle' | 'maxAimAngle', WeaponStat>;
}

function createBazooka(config: BazookaLevelConfig): WeaponConfig {
  const { props } = config;
  const directory = `bazooka/level${config.level}`;
  return {
    label: config.displayName,
    held: { art: `${directory}/bazooka`, minAimAngle: props.minAimAngle.value, maxAimAngle: props.maxAimAngle.value,
      scale: config.scale, pivot: config.pivot, mount: config.offset,
      nativeDirection: config.nativeFacing === 'right' ? 1 : -1,
      nearGrip: config.grip_near, farGrip: config.grip_far, muzzle: config.muzzle },
    projectile: {
      art: `${directory}/rocket`, width: props.projectileWidth.value,
      pivot: { x: props.projectilePivotX.value, y: props.projectilePivotY.value },
      radius: props.projectileRadius.value, gravityScale: props.gravityScale.value,
      restitution: props.restitution.value, mode: 'impact', lifetime: props.lifetime.value, orientToVelocity: true,
    },
    minSpeed: props.minSpeed.value, maxSpeed: props.maxSpeed.value, chargeSeconds: props.chargeSeconds.value,
    explosion: {
      cutRadius: props.cutRadius.value, forceRadius: props.forceRadius.value, impulseSpeed: props.impulseSpeed.value,
      maxDamage: props.maxDamage.value, damageRadius: props.damageRadius.value,
    },
  };
}

export const bazookaLevels = [bazookaLevel1, bazookaLevel2, bazookaLevel3].map(createBazooka);

export function bazookaAt(level?: number) {
  return bazookaLevels[(level ?? 1) - 1] ?? bazookaLevels[0];
}
