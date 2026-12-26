import { characterConfig } from './character-config';
import { bearScale } from './weapon-pose';
import { weaponLevels } from './generated/weapon-levels';

// Distances and speeds use map units, time uses seconds.
export interface Point { x: number; y: number }

export interface ExplosionConfig {
  cutRadius: number;
  effectRadius?: number;
  forceRadius: number;
  impulseSpeed: number;
  maxDamage: number;
  damageRadius: number;
}

// Geometry Map used a 28-unit fighter and gravity 620.
const knockbackDistanceScale = 2 * (characterConfig.radius + characterConfig.halfSegment) / 28;
const knockbackSpeedScale = Math.sqrt(knockbackDistanceScale * characterConfig.gravity / 620);

type ExplosionStat = Exclude<keyof ExplosionConfig, 'effectRadius'>;

export type WeaponId = 'bazooka' | 'grenade' | 'teleport_grenade' | 'shotgun' | 'uzi';
export type WeaponLevels = Readonly<Partial<Record<WeaponId, number>>>;
export const defaultWeapon: WeaponId = 'bazooka';

export function isBattleWeapon(id: unknown): id is WeaponId {
  return id === 'bazooka' || id === 'grenade' || id === 'teleport_grenade' || id === 'shotgun' || id === 'uzi';
}

export class UnsupportedWeaponLevelError extends Error {
  constructor(id: string, level: number) {
    super(`Уровень оружия недоступен: ${id}/level${level}`);
  }
}

export function ownedWeapons(items: readonly { weapon_key: string; level: number }[]): WeaponLevels {
  const levels: Partial<Record<WeaponId, number>> = { bazooka: 1 };
  for (const { weapon_key, level } of items) {
    if (!isBattleWeapon(weapon_key)) continue;
    if (!battleLevels[weapon_key].has(level)) throw new UnsupportedWeaponLevelError(weapon_key, level);
    levels[weapon_key] = level;
  }
  return levels;
}

export interface BattleInventoryItem {
  weapon_key: string;
  level: number;
  extra_uses?: number;
  base_uses?: number | null;
  max_uses?: number | null;
}

export function teleportUses(items: readonly BattleInventoryItem[]) {
  const item = items.find(({ weapon_key, level }) => weapon_key === 'teleport_grenade' && battleLevels.teleport_grenade.has(level));
  if (!item || item.base_uses == null || item.max_uses == null) return 0;
  return Math.min(item.max_uses, item.base_uses + (item.extra_uses ?? 0));
}

type RollingPhysics = { friction: number; spinSpeed: number; angularDamping: number };
type ProjectileBehavior =
  { mode: 'impact'; lifetime: number } |
  (RollingPhysics & { mode: 'timer'; fuseSeconds: number; warningSeconds: number }) |
  (RollingPhysics & { mode: 'teleport'; stopSpeed: number; stopSeconds: number;
    affectedByWind: boolean; hitsFighters: boolean });

interface ProjectileGeometry {
  art: string;
  width: number;
  pivot: Point;
  radius: number;
  gravityScale: number;
  restitution: number;
}

export type WeaponMotion = (typeof weaponLevels.bazooka)[number]['motion'];

type ProjectileConfig = ProjectileGeometry & ProjectileBehavior;
export type HitscanConfig = { mode: 'hitscan'; range: number; traceCount: number; spreadDegrees: number; shotsPerTurn: number;
  automatic?: { duration: number; interval: number; liftSpeed: number; airLiftLimit: number;
    minAimRecoil: number; maxAimRecoil: number } };

export interface WeaponConfig<Projectile = ProjectileConfig | HitscanConfig> {
  id: WeaponId;
  level: number;
  label: string;
  aimIndicator: { mode: 'muzzle' | 'character'; offset: number };
  held: { art: string; minAimAngle: number; maxAimAngle: number; scale: number; nativeDirection?: -1 | 1; pivot: Point; mount: Point; nearGrip: Point; farGrip?: Point; muzzle: Point; motion?: WeaponMotion; levelSwapGroup?: WeaponId; shotOriginScale?: number;
    oneHand?: { arm: 'arm_near' | 'arm_far'; renderBefore: 'arm_near' | 'arm_far';
      poseOffset: Point & { angle: number }; motionWeight: number; throwScale: number; aimWithArm?: boolean; kick?: { distance: number; seconds: number } } };
  projectile: Projectile;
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
  props: Record<ExplosionStat | 'minSpeed' | 'maxSpeed' | 'chargeSeconds' |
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

interface RollingLevelConfig extends WeaponLevelConfig {
  assetViewBox: number[];
  visualHold: string;
  arm: string;
  renderOrder: string;
  armPoseOffset: Point & { angle: number };
  nearArmMotionWeight: number;
  props: WeaponLevelConfig['props'] & Record<'heldWidth' | 'throwReferenceWidth' | 'friction' | 'spinSpeed' | 'angularDamping', WeaponStat>;
}

function createWeapon<Behavior extends ProjectileBehavior>(id: WeaponId, config: WeaponLevelConfig,
  placement: Pick<WeaponConfig['held'], 'scale' | 'pivot' | 'muzzle' | 'farGrip' | 'motion' | 'oneHand'>,
  behavior: Behavior,
): WeaponConfig<ProjectileGeometry & Behavior> {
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
      cutRadius: props.cutRadius.value,
      forceRadius: props.forceRadius.value * knockbackDistanceScale,
      impulseSpeed: props.impulseSpeed.value * knockbackSpeedScale,
      maxDamage: props.maxDamage.value, damageRadius: props.damageRadius.value,
    },
  };
}

function createBazooka(config: BazookaLevelConfig, motion: WeaponMotion) {
  const weapon = createWeapon('bazooka', config, { scale: config.scale, pivot: config.pivot, farGrip: config.grip_far, muzzle: config.muzzle, motion },
    { mode: 'impact', lifetime: config.props.lifetime.value });
  weapon.explosion.effectRadius = 46; // Keep the original flash and wave sizes with the larger crater.
  return weapon;
}

type RollingBehavior = Omit<Extract<ProjectileBehavior, { mode: 'timer' }>, keyof RollingPhysics> |
  Omit<Extract<ProjectileBehavior, { mode: 'teleport' }>, keyof RollingPhysics>;

function createRollingWeapon<Behavior extends RollingBehavior>(
  id: 'grenade' | 'teleport_grenade', config: RollingLevelConfig, behavior: Behavior,
) {
  const { arm, props } = config;
  if (config.visualHold !== 'one-handed' || (arm !== 'arm_near' && arm !== 'arm_far') ||
      config.renderOrder !== `before:${arm}`) throw Error('Некорректная конфигурация одноручного оружия.');
  const artWidthInWorld = config.assetViewBox[2] * bearScale;
  // Preserve the original launch offset in the rig when either visual width changes.
  return createWeapon(id, config, {
    scale: props.heldWidth.value / artWidthInWorld,
    pivot: config.grip_near, muzzle: { x: props.projectilePivotX.value, y: props.projectilePivotY.value },
    oneHand: { arm, renderBefore: arm, poseOffset: config.armPoseOffset, motionWeight: config.nearArmMotionWeight,
      throwScale: props.throwReferenceWidth.value / artWidthInWorld },
  }, {
    ...behavior, friction: props.friction.value,
    spinSpeed: props.spinSpeed.value, angularDamping: props.angularDamping.value,
  });
}

function createGrenade(config: RollingLevelConfig & { props: Record<'fuseSeconds' | 'warningSeconds', WeaponStat> }) {
  return createRollingWeapon('grenade', config, {
    mode: 'timer', fuseSeconds: config.props.fuseSeconds.value, warningSeconds: config.props.warningSeconds.value,
  });
}

function createTeleportGrenade(config: RollingLevelConfig & { props: Record<'stopSpeed' | 'stopSeconds', WeaponStat> &
  Record<'affectedByWind' | 'hitsFighters', { value: boolean }> }) {
  const { props } = config;
  return createRollingWeapon('teleport_grenade', config, {
    mode: 'teleport', stopSpeed: props.stopSpeed.value, stopSeconds: props.stopSeconds.value,
    affectedByWind: props.affectedByWind.value,
    hitsFighters: props.hitsFighters.value,
  });
}

interface ShotgunLevelConfig {
  level: number;
  displayName: string;
  nativeFacing: string;
  minAimAngle: number;
  maxAimAngle: number;
  offset: Point;
  pivot: Point;
  grip_near: Point;
  grip_far: Point;
  muzzle: Point;
  scale: number;
  shotOriginScale: number;
  props: Record<ExplosionStat | 'range' | 'traceCount' | 'spreadDegrees' | 'shotsPerTurn', WeaponStat>;
}

function createShotgun(config: ShotgunLevelConfig, motion: WeaponMotion): WeaponConfig<HitscanConfig> {
  const { level, props } = config;
  return {
    id: 'shotgun', level, label: config.displayName, aimIndicator: { mode: 'muzzle', offset: 0 },
    held: {
      art: `shotgun/level${level}/shotgun`, minAimAngle: config.minAimAngle, maxAimAngle: config.maxAimAngle,
      mount: config.offset, nativeDirection: config.nativeFacing === 'right' ? 1 : -1,
      nearGrip: config.grip_near, farGrip: config.grip_far, pivot: config.pivot, muzzle: config.muzzle, scale: config.scale, motion, levelSwapGroup: 'shotgun',
      shotOriginScale: config.shotOriginScale,
    },
    projectile: {
      mode: 'hitscan', range: props.range.value, traceCount: props.traceCount.value,
      spreadDegrees: props.spreadDegrees.value, shotsPerTurn: props.shotsPerTurn.value,
    },
    minSpeed: 0, maxSpeed: 0, chargeSeconds: 0,
    explosion: {
      cutRadius: props.cutRadius.value,
      forceRadius: props.forceRadius.value * knockbackDistanceScale,
      impulseSpeed: props.impulseSpeed.value * knockbackSpeedScale,
      maxDamage: props.maxDamage.value, damageRadius: props.damageRadius.value,
    },
  };
}

type UziLevelConfig = (typeof weaponLevels.uzi)[number]['config'];

function createUzi(config: UziLevelConfig): WeaponConfig<HitscanConfig> {
  const { level, props } = config;
  return {
    id: 'uzi', level, label: config.displayName, aimIndicator: { mode: 'muzzle', offset: config.aimIndicator.offset },
    held: {
      art: `uzi/level${level}/uzi`, minAimAngle: config.minAimAngle, maxAimAngle: config.maxAimAngle,
      mount: config.offset, nativeDirection: config.nativeFacing === 'right' ? 1 : -1,
      nearGrip: config.grip_near, pivot: config.grip_near, muzzle: config.muzzle, scale: config.scale,
      oneHand: { arm: 'arm_near', renderBefore: 'arm_near', poseOffset: config.armPoseOffset,
        motionWeight: config.nearArmMotionWeight, throwScale: config.scale, aimWithArm: true,
        kick: { distance: props.visualRecoilDistance.value, seconds: props.visualRecoilSeconds.value } },
    },
    projectile: {
      mode: 'hitscan', range: props.range.value, traceCount: 1, spreadDegrees: 0, shotsPerTurn: props.shotsPerTurn.value,
      automatic: {
        duration: props.burstDuration.value,
        interval: props.burstDuration.value / (props.shotsPerTurn.value - 1),
        liftSpeed: props.liftSpeed.value * knockbackSpeedScale,
        airLiftLimit: props.airLiftLimit.value * knockbackSpeedScale,
        minAimRecoil: props.minAimRecoilDegrees.value * Math.PI / 180,
        maxAimRecoil: props.maxAimRecoilDegrees.value * Math.PI / 180,
      },
    },
    minSpeed: 0, maxSpeed: 0, chargeSeconds: 0,
    explosion: { cutRadius: props.cutRadius.value, impulseSpeed: props.horizontalKnockback.value * knockbackSpeedScale,
      maxDamage: props.maxDamage.value, damageRadius: 0, forceRadius: 0 },
  };
}

export const weaponConfigs = {
  uzi: weaponLevels.uzi.map(({ config }) => createUzi(config)),
  shotgun: weaponLevels.shotgun.map(({ config, motion }) => createShotgun(config, motion)),
  bazooka: weaponLevels.bazooka.map(({ config, motion }) => createBazooka(config, motion)),
  teleport_grenade: weaponLevels.teleport_grenade.map(({ config }) => createTeleportGrenade(config)),
  grenade: weaponLevels.grenade.map(({ config }) => createGrenade(config)),
};

const battleLevels = {
  uzi: new Map(weaponConfigs.uzi.map(config => [config.level, config])),
  shotgun: new Map(weaponConfigs.shotgun.map(config => [config.level, config])),
  bazooka: new Map(weaponConfigs.bazooka.map(config => [config.level, config])),
  grenade: new Map(weaponConfigs.grenade.map(config => [config.level, config])),
  teleport_grenade: new Map(weaponConfigs.teleport_grenade.map(config => [config.level, config])),
};

export function weaponAt(id: WeaponId, level = 1): WeaponConfig {
  const config = battleLevels[id].get(level);
  if (!config) throw new UnsupportedWeaponLevelError(id, level);
  return config;
}

export function availableWeaponConfigs(loadouts: readonly WeaponLevels[], teleportStock: readonly number[]) {
  return loadouts.flatMap((loadout, slot) => Object.entries(loadout)
    .filter(([id]) => id !== 'teleport_grenade' || teleportStock[slot])
    .flatMap(([id, level]) => isBattleWeapon(id) ? [weaponAt(id, level)] : []));
}

export function bazookaAt(level = 1) {
  const config = battleLevels.bazooka.get(level);
  if (!config) throw new UnsupportedWeaponLevelError('bazooka', level);
  return config;
}

export const minAimAngle = bazookaAt().held.minAimAngle;
export const maxAimAngle = bazookaAt().held.maxAimAngle;
