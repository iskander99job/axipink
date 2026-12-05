import bazooka from './assets/weapons/bazooka/level1/weapon.config.json';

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

export interface WeaponConfig {
  label: string;
  held: { art: string; scale: number; nativeDirection?: -1 | 1; pivot: Point; mount: Point; nearGrip: Point; farGrip?: Point; muzzle: Point };
  projectile: { art: string; width: number; pivot: Point; radius: number; gravityScale: number; restitution: number;
    mode: 'impact' | 'timer'; lifetime: number; orientToVelocity: boolean };
  minSpeed: number;
  maxSpeed: number;
  chargeSeconds: number;
  explosion: ExplosionConfig;
}

export const weapons: Readonly<Record<string, WeaponConfig>> = {
  bazooka: {
    label: bazooka.displayName,
    held: { art: bazooka.weaponId, scale: bazooka.scale, pivot: bazooka.pivot, mount: bazooka.offset,
      nativeDirection: bazooka.nativeFacing === 'right' ? 1 : -1,
      nearGrip: bazooka.grip_near, farGrip: bazooka.grip_far, muzzle: bazooka.muzzle },
    projectile: { art: 'rocket', width: 11, pivot: { x: 300, y: 200 }, radius: 3.1, gravityScale: 0.7,
      restitution: 0, mode: 'impact', lifetime: 7, orientToVelocity: true },
    minSpeed: 170, maxSpeed: 540, chargeSeconds: 1.1,
    explosion: { cutRadius: 46, forceRadius: 85, impulseSpeed: 260, maxDamage: 50, damageRadius: 85 },
  },
};
