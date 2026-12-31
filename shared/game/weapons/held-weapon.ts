import type { weaponLevels } from '../../../generated/shared/weapon-levels';
import type { WeaponId } from './weapon-types';

export interface Point { x: number; y: number }

export type WeaponMotion = (typeof weaponLevels.bazooka)[number]['motion'];

export interface HeldWeapon {
  art: string;
  minAimAngle: number;
  maxAimAngle: number;
  scale: number;
  nativeDirection?: -1 | 1;
  pivot: Point;
  mount: Point;
  nearGrip: Point;
  farGrip?: Point;
  muzzle: Point;
  motion?: WeaponMotion;
  levelSwapGroup?: WeaponId;
  shotOriginScale?: number;
  oneHand?: {
    arm: 'arm_near' | 'arm_far';
    renderBefore: 'arm_near' | 'arm_far';
    poseOffset: Point & { angle: number };
    motionWeight: number;
    throwScale: number;
    aimWithArm?: boolean;
    kick?: { distance: number; seconds: number };
  };
}
