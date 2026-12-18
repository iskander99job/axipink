import { bearScale } from './weapon-pose';
import grenadeLevel1 from './assets/weapons/grenade/level1/weapon.config.json';
import grenadeLevel2 from './assets/weapons/grenade/level2/weapon.config.json';
import grenadeLevel3 from './assets/weapons/grenade/level3/weapon.config.json';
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

export type WeaponId = 'bazooka' | 'grenade';
export type WeaponLevels = Readonly<Partial<Record<WeaponId, number>>>;
export const defaultWeapon: WeaponId = 'bazooka';

export function isBattleWeapon(id: unknown): id is WeaponId {
  return id === 'bazooka' || id === 'grenade';
}

export function ownedWeapons(items: readonly { weapon_key: string; level: number }[]): WeaponLevels {
  const levels: Partial<Record<WeaponId, number>> = { bazooka: 1 };
  for (const { weapon_key, level } of items) {
    if (isBattleWeapon(weapon_key) && weaponConfigs[weapon_key][level - 1]) levels[weapon_key] = level;
  }
  return levels;
}

type ProjectileBehavior =
  { mode: 'impact'; lifetime: number } |
  { mode: 'timer'; fuseSeconds: number; friction: number; spinSpeed: number; angularDamping: number; warningSeconds: number };

interface ProjectileGeometry {
  art: string;
  width: number;
  pivot: Point;
  radius: number;
  gravityScale: number;
  restitution: number;
}

export interface WeaponConfig<Behavior extends ProjectileBehavior = ProjectileBehavior> {
  id: WeaponId;
  level: number;
  label: string;
  aimIndicator: { mode: 'muzzle' | 'character'; offset: number };
  held: { art: string; minAimAngle: number; maxAimAngle: number; scale: number; nativeDirection?: -1 | 1; pivot: Point; mount: Point; nearGrip: Point; farGrip?: Point; muzzle: Point;
    oneHand?: { arm: 'arm_near' | 'arm_far'; renderBefore: 'arm_near' | 'arm_far';
      poseOffset: Point & { angle: number }; motionWeight: number } };
  projectile: ProjectileGeometry & Behavior;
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

interface WeaponLevelConfig {
  level: number;
  displayName: string;
  nativeFacing: string;
  aimIndicator: { mode: string; offset: number };
  offset: Point;
  grip_near: Point;
  props: Record<keyof ExplosionConfig | 'minSpeed' | 'maxSpeed' | 'chargeSeconds' |
    'projectileRadius' | 'projectileWidth' | 'projectilePivotX' | 'projectilePivotY' |
    'gravityScale' | 'restitution' | 'minAimAngle' | 'maxAimAngle', WeaponStat>;
}

interface BazookaLevelConfig extends WeaponLevelConfig {
  scale: number;
  pivot: Point;
  grip_far: Point;
  muzzle: Point;
  props: WeaponLevelConfig['props'] & { lifetime: WeaponStat };
}

interface GrenadeLevelConfig extends WeaponLevelConfig {
  assetViewBox: number[];
  visualHold: string;
  arm: string;
  renderOrder: string;
  armPoseOffset: Point & { angle: number };
  nearArmMotionWeight: number;
  props: WeaponLevelConfig['props'] & Record<'fuseSeconds' | 'friction' | 'spinSpeed' | 'angularDamping' | 'warningSeconds', WeaponStat>;
}

function createWeapon<Behavior extends ProjectileBehavior>(id: WeaponId, config: WeaponLevelConfig,
  placement: Pick<WeaponConfig['held'], 'scale' | 'pivot' | 'muzzle' | 'farGrip' | 'oneHand'>,
  behavior: Behavior,
): WeaponConfig<Behavior> {
  const { props, level } = config;
  const { mode, offset } = config.aimIndicator;
  if (mode !== 'muzzle' && mode !== 'character') throw Error('Некорректная привязка индикатора прицеливания.');
  const directory = `${id}/level${level}`;
  return {
    id, level, label: config.displayName, aimIndicator: { mode, offset },
    held: { art: `${directory}/${id}`, minAimAngle: props.minAimAngle.value, maxAimAngle: props.maxAimAngle.value,
      mount: config.offset, nativeDirection: config.nativeFacing === 'right' ? 1 : -1,
      nearGrip: config.grip_near, ...placement },
    projectile: {
      art: `${directory}/${behavior.mode === 'impact' ? 'rocket' : id}`, width: props.projectileWidth.value,
      pivot: { x: props.projectilePivotX.value, y: props.projectilePivotY.value },
      radius: props.projectileRadius.value, gravityScale: props.gravityScale.value,
      restitution: props.restitution.value, ...behavior,
    },
    minSpeed: props.minSpeed.value, maxSpeed: props.maxSpeed.value, chargeSeconds: props.chargeSeconds.value,
    explosion: {
      cutRadius: props.cutRadius.value, forceRadius: props.forceRadius.value, impulseSpeed: props.impulseSpeed.value,
      maxDamage: props.maxDamage.value, damageRadius: props.damageRadius.value,
    },
  };
}

function createBazooka(config: BazookaLevelConfig) {
  return createWeapon('bazooka', config, { scale: config.scale, pivot: config.pivot, farGrip: config.grip_far, muzzle: config.muzzle },
    { mode: 'impact', lifetime: config.props.lifetime.value });
}

function createGrenade(config: GrenadeLevelConfig) {
  const { arm, props } = config;
  if (config.visualHold !== 'one-handed' || (arm !== 'arm_near' && arm !== 'arm_far') ||
      config.renderOrder !== `before:${arm}`) throw Error('Некорректная конфигурация одноручного оружия.');
  return createWeapon('grenade', config, {
    scale: props.projectileWidth.value / (config.assetViewBox[2] * bearScale),
    pivot: config.grip_near, muzzle: { x: props.projectilePivotX.value, y: props.projectilePivotY.value },
    oneHand: { arm, renderBefore: arm, poseOffset: config.armPoseOffset, motionWeight: config.nearArmMotionWeight },
  }, {
    mode: 'timer', fuseSeconds: props.fuseSeconds.value, friction: props.friction.value,
    spinSpeed: props.spinSpeed.value, angularDamping: props.angularDamping.value, warningSeconds: props.warningSeconds.value,
  });
}

export const bazookaLevels = [bazookaLevel1, bazookaLevel2, bazookaLevel3].map(createBazooka);
export const weaponConfigs = {
  bazooka: bazookaLevels,
  grenade: [grenadeLevel1, grenadeLevel2, grenadeLevel3].map(createGrenade),
};

export function weaponAt(id: WeaponId, level?: number) {
  return weaponConfigs[id][(level ?? 1) - 1] ?? weaponConfigs[id][0];
}

export function bazookaAt(level?: number) {
  return bazookaLevels[(level ?? 1) - 1] ?? bazookaLevels[0];
}
