import type { Point, WeaponConfig } from './weapon-config';
import { characterConfig } from '../shared/game/character/character-config';
import rig from '../assets/characters/bear/battle/rig.json';
import walk from '../assets/characters/bear/battle/animations/walk.config.json';
import backflip from '../assets/characters/bear/battle/animations/backflip.config.json';

type Part = keyof typeof rig.parts;
export const centerX = rig.viewBox[0] + rig.viewBox[2] / 2;
const artTop = 16;
export const capsuleHalfHeight = characterConfig.halfSegment + characterConfig.radius;
export const bearScale = capsuleHalfHeight * 2 / (walk.groundY - artTop);
export const nativeDirection = rig.coordinate_system.forward === 'left' ? -1 : 1;
export const pivots = {
  arm_far: rig.parts.arm_far.pivot,
  foot_far: rig.parts.foot_far.pivot,
  body: walk.bodyPivot,
  arm_near: rig.parts.arm_near.pivot,
  foot_near: rig.parts.foot_near.pivot,
};

export interface PartPose { x: number; y: number; angle: number; sx: number; sy: number }
export type Pose = Record<Part, PartPose>;

type HeldWeapon = WeaponConfig['held'];
export const radians = Math.PI / 180;
export const grasp = 0.25;
export const clamp = (n: number) => Math.min(1, Math.max(0, n));
export const ease = (n: number) => {
  const t = clamp(n);
  return t * t * (3 - 2 * t);
};
export const neutralBody: PartPose = { x: 0, y: 0, angle: 0, sx: 1, sy: 1 };

export function weaponFrame(held: HeldWeapon, body: PartPose, aim: number, progress: number, recoil: number) {
  const lowered = 1 - ease((progress - grasp) / (1 - grasp));
  const motion = held.motion;
  const lowAim = aim - (motion?.lowerAngleDeg ?? 0) * radians * lowered;
  const angle = -nativeDirection * (
    Math.min(held.maxAimAngle * radians, Math.max(held.minAimAngle * radians, lowAim)) +
    (motion?.recoilAngleDeg ?? 0) * radians * recoil
  );
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const p = pivots.body;
  const animated = held.farGrip !== undefined;
  const bodyAngle = (body.angle - nativeDirection * (motion?.bodyRecoilDeg ?? 0) * recoil) * radians;
  const bx = (held.mount.x - p.x) * body.sx;
  const by = (held.mount.y + (motion?.lowerDistance ?? 0) * lowered - p.y) * body.sy;
  const mountX = animated ? p.x + body.x + bx * Math.cos(bodyAngle) - by * Math.sin(bodyAngle) : held.mount.x;
  const mountY = animated ? p.y + body.y + bx * Math.sin(bodyAngle) + by * Math.cos(bodyAngle) : held.mount.y;
  const recoilOffset = -nativeDirection * (motion?.recoilDistance ?? 0) * recoil;
  return {
    angle, cos, sin,
    x: mountX + recoilOffset * cos, y: mountY + recoilOffset * sin,
  };
}

export function weaponPoint(held: HeldWeapon, frame: ReturnType<typeof weaponFrame>, point: Point, scale = held.scale): Point {
  const x = (point.x - held.pivot.x) * scale * nativeDirection * (held.nativeDirection ?? 1);
  const y = (point.y - held.pivot.y) * scale;
  return { x: frame.x + x * frame.cos - y * frame.sin, y: frame.y + x * frame.sin + y * frame.cos };
}

type OneHand = NonNullable<HeldWeapon['oneHand']>;
function oneHandArm(hold: OneHand, base: PartPose, aim: number): PartPose {
  const offset = hold.poseOffset;
  const aimOffset = -nativeDirection * aim / radians;
  const weight = hold.aimWithArm ? hold.motionWeight : 1;
  return { ...base, x: base.x * weight + offset.x, y: base.y * weight + offset.y,
    angle: base.angle * hold.motionWeight + offset.angle + aimOffset };
}

function oneHandGrip(held: HeldWeapon) {
  const { grip } = rig.parts[held.oneHand!.arm];
  return { x: grip.x + held.mount.x, y: grip.y + held.mount.y };
}

function rotatedPoint(point: Point, pivot: Point, pose: PartPose): Point {
  const angle = pose.angle * radians;
  const x = (point.x - pivot.x) * pose.sx, y = (point.y - pivot.y) * pose.sy;
  return {
    x: pivot.x + pose.x + x * Math.cos(angle) - y * Math.sin(angle),
    y: pivot.y + pose.y + x * Math.sin(angle) + y * Math.cos(angle),
  };
}

export function oneHandFrame(held: HeldWeapon, body: PartPose, baseArm: PartPose, aim: number, mirroredRoll = 0, kick = 0) {
  const hold = held.oneHand!;
  const arm = oneHandArm(hold, baseArm, aim);
  if (hold.aimWithArm) {
    // Animate the attachment position while cancelling the rig rotations at the held grip.
    arm.angle = -nativeDirection * aim / radians - body.angle - mirroredRoll / radians;
    const angle = arm.angle * radians;
    arm.x -= nativeDirection * Math.cos(angle) * kick / body.sx;
    arm.y -= nativeDirection * Math.sin(angle) * kick / body.sy;
  }
  const position = rotatedPoint(rotatedPoint(oneHandGrip(held), pivots[hold.arm], arm), pivots.body, body);
  const angle = (arm.angle + body.angle) * radians;
  return { ...position, angle, cos: Math.cos(angle), sin: Math.sin(angle), arm };
}

export function aimDirection(aim: number, facing: number): Point {
  return { x: facing * Math.cos(aim), y: -Math.sin(aim) };
}

export function weaponRay(held: HeldWeapon, aim: number, direction: number, body: PartPose,
  roll: number, progress: number, recoil: number, animatedArm?: PartPose, muzzleScale?: number, kick = 0) {
  // Grenades use a neutral throw origin. The Uzi aims from its one-handed mount.
  const mirror = direction * nativeDirection;
  const frame = held.oneHand
    ? oneHandFrame(held, body, animatedArm ?? neutralBody, animatedArm || held.oneHand.aimWithArm ? aim : 0, roll * mirror, kick)
    : weaponFrame(held, body, aim, progress, recoil);
  const muzzle = weaponPoint(held, frame, held.muzzle, muzzleScale ?? (animatedArm ? held.scale : held.oneHand?.throwScale));
  const pivot = backflip.rotationPivot;
  const x = centerX + (muzzle.x - centerX) * mirror - pivot.x;
  const y = muzzle.y - pivot.y;
  const cos = Math.cos(roll), sin = Math.sin(roll);
  const barrelX = direction * frame.cos;
  const barrelY = nativeDirection * frame.sin;
  return {
    muzzle: {
      x: (pivot.x + x * cos - y * sin - centerX) * bearScale,
      y: capsuleHalfHeight + (pivot.y + x * sin + y * cos - walk.groundY) * bearScale,
    },
    direction: held.oneHand ? aimDirection(aim, direction) :
      { x: barrelX * cos - barrelY * sin, y: barrelX * sin + barrelY * cos },
  };
}
