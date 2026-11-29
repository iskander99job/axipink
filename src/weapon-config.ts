import bazooka from './assets/weapons/bazooka.config.json';

export const minAimAngle = bazooka.minAimAngle;
export const maxAimAngle = bazooka.maxAimAngle;

// Distances and speeds use map units, time uses seconds.
export interface Point { x: number; y: number }

export interface ExplosionConfig {
  cutRadius: number;
  forceRadius: number;
  impulseSpeed: number;
  maxDamage: number;
  damageRadius: number;
}

export interface ThrowableConfig {
  restSeconds: number;
  contactLinearDamping: number;
  angularDamping: number;
  stickToTerrain?: { delaySeconds: number };
}

type ProjectileArt = { art: string; width: number; pivot: Point; radius: number; gravityScale: number;
  restitution: number; lifetime: number; orientToVelocity: boolean };

interface ImpactProjectile extends ProjectileArt {
  mode: 'impact';
}

interface ThrownProjectile extends ProjectileArt {
  mode: 'throwable';
  throwable: ThrowableConfig;
}

interface PlacedProjectile extends ProjectileArt {
  mode: 'placed';
}

interface FragmentProjectile extends ProjectileArt {
  mode: 'fragment';
}

export interface FragmentBurstConfig {
  count: number;
  speed: number;
  halfAngleDegrees: number;
  projectile: FragmentProjectile;
  explosion: ExplosionConfig;
}

type ProjectileOutcome =
  { explosion: ExplosionConfig; fragments?: FragmentBurstConfig; teleport?: false } |
  { teleport: true; explosion?: never; fragments?: never };

export type ProjectilePayload = ProjectileOutcome & {
  projectile: ImpactProjectile | ThrownProjectile | PlacedProjectile | FragmentProjectile;
};

export interface HitscanConfig {
  rounds: number;
  spreadDegrees: number;
  shotInterval?: number;
  liftSpeed?: number;
  knockbackLimit?: { horizontal: number; upward: number };
  range: number;
  damage: number;
  cutRadius: number;
  cutDepth?: { min: number; max: number };
  impulseSpeed: number;
}

export type ProjectileWeaponConfig = ProjectileOutcome & {
  projectile: ImpactProjectile | ThrownProjectile | PlacedProjectile;
  hitscan?: never;
  tool?: never;
};

export interface TerrainToolConfig {
  maxSeconds: number;
  maxAngle: number;
  speed: number;
  cutRadius: number;
  reach: number;
  cutLead: number;
  cutLift: number;
  cutArcTolerance: number;
  contactRadius: number;
  cutStride: number;
  hitRadius: number;
  hitInterval: number;
  damage: number;
  impulseSpeed: number;
}

export function toolAim(config: TerrainToolConfig, angle: number) {
  return Math.max(-config.maxAngle, Math.min(config.maxAngle, angle));
}

export type WeaponConfig = (ProjectileWeaponConfig |
  { tool: TerrainToolConfig; hitscan?: never; projectile?: never; explosion?: never; fragments?: never; teleport?: never } |
  { tool?: never; hitscan: HitscanConfig; projectile?: never; explosion?: never; fragments?: never; teleport?: never }) & {
  ammo: number | null;
  label: string;
  held: { art: string; scale: number; nativeDirection?: -1 | 1; pivot: Point; mount: Point; nearGrip: Point; farGrip?: Point; muzzle: Point; rotor?: { art: string; axisY: number }; fixedLaunchPose?: boolean; visualScale?: number; recoilRecoveryMs?: number };
};

export class WeaponRegistry {
  private readonly entriesById = new Map<string, WeaponConfig>();

  register(id: string, config: WeaponConfig) {
    if (this.entriesById.has(id)) throw Error(`Оружие уже зарегистрировано: ${id}`);
    this.entriesById.set(id, config);
  }

  get(id: string) { return this.entriesById.get(id); }
  entries() { return this.entriesById.entries(); }
}

export const shotgunId = 'shotgun';
export const defaultWeapon = 'bazooka';
export const weaponRegistry = new WeaponRegistry();

const ballisticGravityScale = 0.7;

const baseWeapons = {
  bazooka: {
    label: 'Базука', ammo: null,
    held: { art: bazooka.weaponId, scale: bazooka.scale, pivot: bazooka.pivot, mount: bazooka.offset,
      nativeDirection: bazooka.nativeFacing === 'right' ? 1 : -1,
      nearGrip: bazooka.grip_near, farGrip: bazooka.grip_far, muzzle: bazooka.muzzle },
    projectile: { art: 'rocket', width: 11, pivot: { x: 9, y: 5 }, radius: 3.1, gravityScale: ballisticGravityScale,
      restitution: 0, mode: 'impact', lifetime: 7, orientToVelocity: true },
    explosion: { cutRadius: 46, forceRadius: 85, impulseSpeed: 260, maxDamage: 50, damageRadius: 85 },
  },
  grenade: {
    label: 'Граната', ammo: null,
    held: { art: 'grenade', fixedLaunchPose: true, scale: 4.2, visualScale: 1.75, pivot: { x: 9, y: 13 }, mount: { x: 252, y: 343 },
      nearGrip: { x: 9, y: 14 }, muzzle: { x: 17, y: 11 } },
    projectile: { art: 'grenade', width: 9, pivot: { x: 9, y: 11 }, radius: 4.5, gravityScale: ballisticGravityScale,
      restitution: 0.64, mode: 'throwable', lifetime: 6, orientToVelocity: false,
      throwable: { restSeconds: 0.22, contactLinearDamping: 0.45, angularDamping: 2.4 } },
    explosion: { cutRadius: 38, forceRadius: 78, impulseSpeed: 225, maxDamage: 60, damageRadius: 78 },
  },
} satisfies Record<string, WeaponConfig>;

const fragmentationGrenade = {
  ...baseWeapons.grenade,
  label: 'Осколочная граната',
  held: { ...baseWeapons.grenade.held, art: 'fragmentation-grenade' },
  projectile: { ...baseWeapons.grenade.projectile, art: 'fragmentation-grenade' },
  explosion: { ...baseWeapons.grenade.explosion, maxDamage: 40 },
  fragments: {
    count: 8, speed: 125, halfAngleDegrees: 62,
    projectile: { art: 'grenade-fragment', width: 5, pivot: { x: 5, y: 4 }, radius: 2.2,
      gravityScale: ballisticGravityScale, restitution: 0, mode: 'fragment', lifetime: 3, orientToVelocity: true },
    explosion: { cutRadius: 12, forceRadius: 26, impulseSpeed: 95, maxDamage: 15, damageRadius: 27 },
  },
} satisfies WeaponConfig;

const stickyGrenade: WeaponConfig = {
  ...fragmentationGrenade,
  label: 'Липучая граната',
  held: { ...baseWeapons.grenade.held, art: 'sticky-grenade' },
  projectile: { ...baseWeapons.grenade.projectile, art: 'sticky-grenade', restitution: 0,
    throwable: { ...baseWeapons.grenade.projectile.throwable, stickToTerrain: { delaySeconds: 1 } } },
  fragments: {
    ...fragmentationGrenade.fragments,
    count: 7,
    explosion: { ...fragmentationGrenade.fragments.explosion, maxDamage: 20 },
  },
};

const portableTeleport: WeaponConfig = {
  label: 'Портативный телепорт', ammo: 1, teleport: true,
  held: { ...baseWeapons.grenade.held, art: 'portable-teleport' },
  projectile: { ...baseWeapons.grenade.projectile, art: 'portable-teleport' },
};

export const shotgun = {
  label: 'Дробовик', ammo: null,
  held: { art: shotgunId, scale: 6, pivot: { x: 21, y: 9 }, mount: bazooka.offset,
    nearGrip: { x: 22, y: 10 }, farGrip: { x: 36, y: 8 }, muzzle: { x: 52, y: 6 } },
  hitscan: { rounds: 7, spreadDegrees: 18, range: 150, damage: 13, cutRadius: 4, cutDepth: { min: 1, max: 10 }, impulseSpeed: 145 },
} satisfies WeaponConfig;

export const uziId = 'uzi';
export const uzi = {
  label: 'Узи', ammo: null,
  held: { art: uziId, scale: 6, pivot: { x: 14, y: 8 }, mount: bazooka.offset,
    nearGrip: { x: 14, y: 11 }, farGrip: { x: 25, y: 8 }, muzzle: { x: 38, y: 6 }, recoilRecoveryMs: 60 },
  hitscan: { rounds: 16, spreadDegrees: 10, shotInterval: 5 / 60, range: 260, damage: 5, cutRadius: 2.5,
    cutDepth: { min: 1, max: 6 }, impulseSpeed: 8, liftSpeed: 54, knockbackLimit: { horizontal: 100, upward: 85 } },
} satisfies WeaponConfig;

export const dynamiteId = 'dynamite';
export const dynamite = {
  label: 'Динамит', ammo: null,
  held: { art: dynamiteId, scale: 5, visualScale: 2.5, fixedLaunchPose: true, pivot: { x: 10, y: 12 },
    mount: { x: 252, y: 343 }, nearGrip: { x: 10, y: 12 }, muzzle: { x: 10, y: 12 } },
  projectile: { mode: 'placed', art: dynamiteId, width: 13, pivot: { x: 10, y: 13 }, radius: 5,
    gravityScale: 0.7, restitution: 0, lifetime: 3, orientToVelocity: false },
  explosion: { ...baseWeapons.bazooka.explosion, cutRadius: 68, maxDamage: 75, damageRadius: 125 },
} satisfies WeaponConfig;

export const drillId = 'drill';
export const drill = {
  label: 'Бур', ammo: null,
  held: { art: drillId, scale: 7, pivot: { x: 14, y: 13 }, mount: { x: 245, y: 310 },
    nearGrip: { x: 14, y: 18 }, farGrip: { x: 27, y: 15 }, muzzle: { x: 56, y: 13 },
    rotor: { art: 'drill-rotor', axisY: 13 } },
  tool: { maxSeconds: 3, maxAngle: Math.PI / 12, speed: 46, cutRadius: 19, reach: 17, cutLead: 7, cutLift: 2,
    cutArcTolerance: 0.12, contactRadius: 5, cutStride: 9,
    hitRadius: 5, hitInterval: 0.4, damage: 4, impulseSpeed: 32 },
} satisfies WeaponConfig;

for (const [id, config] of Object.entries({
  ...baseWeapons, [drillId]: drill, [shotgunId]: shotgun, [uziId]: uzi, [dynamiteId]: dynamite, 'fragmentation-grenade': fragmentationGrenade, 'sticky-grenade': stickyGrenade, 'portable-teleport': portableTeleport,
})) {
  weaponRegistry.register(id, config);
}
