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

export type ThrowableMode = 'rest' | 'timed';

export interface ThrowableConfig {
  restSeconds: number;
  fuseSeconds: number;
  linearDamping: number;
  angularDamping: number;
}

export interface WeaponConfig {
  ammo: number | null;
  label: string;
  held: { art: string; scale: number; nativeDirection?: -1 | 1; pivot: Point; mount: Point; nearGrip: Point; farGrip?: Point; muzzle: Point; fixedLaunchPose?: boolean };
  projectile: { art: string; width: number; pivot: Point; radius: number; gravityScale: number; restitution: number;
    lifetime: number; orientToVelocity: boolean } & (
      { mode: 'impact' } | { mode: 'throwable'; throwable: ThrowableConfig }
    );
  minSpeed: number;
  maxSpeed: number;
  chargeSeconds: number;
  explosion: ExplosionConfig;
}

export class WeaponRegistry {
  private readonly entriesById = new Map<string, WeaponConfig>();

  register(id: string, config: WeaponConfig) {
    if (this.entriesById.has(id)) throw Error(`Оружие уже зарегистрировано: ${id}`);
    this.entriesById.set(id, config);
  }

  get(id: string) { return this.entriesById.get(id); }
  entries() { return this.entriesById.entries(); }
}

export const defaultWeapon = 'bazooka';
export const weaponRegistry = new WeaponRegistry();

const weapons = {
  bazooka: {
    label: 'Базука', ammo: null,
    held: { art: bazooka.weaponId, scale: bazooka.scale, pivot: bazooka.pivot, mount: bazooka.offset,
      nativeDirection: bazooka.nativeFacing === 'right' ? 1 : -1,
      nearGrip: bazooka.grip_near, farGrip: bazooka.grip_far, muzzle: bazooka.muzzle },
    projectile: { art: 'rocket', width: 11, pivot: { x: 9, y: 5 }, radius: 3.1, gravityScale: 0.7,
      restitution: 0, mode: 'impact', lifetime: 7, orientToVelocity: true },
    minSpeed: 170, maxSpeed: 540, chargeSeconds: 1.1,
    explosion: { cutRadius: 46, forceRadius: 85, impulseSpeed: 260, maxDamage: 50, damageRadius: 85 },
  },
  grenade: {
    label: 'Граната', ammo: null,
    held: { art: 'grenade', fixedLaunchPose: true, scale: 4.2, pivot: { x: 9, y: 13 }, mount: { x: 252, y: 343 },
      nearGrip: { x: 9, y: 14 }, muzzle: { x: 17, y: 11 } },
    projectile: { art: 'grenade', width: 9, pivot: { x: 9, y: 11 }, radius: 4.5, gravityScale: 1.25,
      restitution: 0.64, mode: 'throwable', lifetime: 6, orientToVelocity: false,
      throwable: { restSeconds: 0.22, fuseSeconds: 1, linearDamping: 0.45, angularDamping: 2.4 } },
    minSpeed: 110, maxSpeed: 370, chargeSeconds: 1.05,
    explosion: { cutRadius: 38, forceRadius: 78, impulseSpeed: 225, maxDamage: 60, damageRadius: 78 },
  },
} satisfies Record<string, WeaponConfig>;

for (const [id, config] of Object.entries(weapons)) weaponRegistry.register(id, config);
