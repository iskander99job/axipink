import { Container } from 'pixi.js';
import { maxAimAngle, minAimAngle } from './weapon-config';
import type { WeaponArt } from './weapon-art';
import motion from './assets/weapons/weapon-motion.config.json';
import type { Point, WeaponConfig } from './weapon-config';
import { decodeVectorLayer } from './map-mesh';
import { characterConfig } from './character-config';
import rig from './assets/bear/rig.json';
import walk from './assets/bear/walk.config.json';
import backflip from './assets/bear/backflip.config.json';
import bearUrl from './generated/bear.bin?url';

type Part = keyof typeof rig.parts;
const order = rig.draw_order as Part[];
const centerX = rig.viewBox[0] + rig.viewBox[2] / 2;
const artTop = 16;
const capsuleHalfHeight = characterConfig.halfSegment + characterConfig.radius;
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

export async function loadCharacterArt() {
  const response = await fetch(bearUrl);
  if (!response.ok) throw Error(`Векторная модель медведя недоступна: HTTP ${response.status}`);
  const buffer = await response.arrayBuffer();
  const table = new DataView(buffer);
  let offset = order.length * 4;
  const parts = order.map((name, i) => {
    const mesh = decodeVectorLayer(buffer, offset, name === 'arm_far');
    offset += table.getUint32(i * 4, true);
    return { name, mesh };
  });

  return {
    vertices: parts.reduce((sum, { mesh }) => sum + mesh.vertices, 0),
    triangles: parts.reduce((sum, { mesh }) => sum + mesh.triangles, 0),
    instantiate() {
      const layers = parts.map(({ name, mesh }) => ({ name, node: mesh.instantiate(name) }));
      return new CharacterRenderer(layers);
    },
    dispose() {
      for (const { mesh } of parts) mesh.dispose();
    },
  };
}

export type CharacterArt = Awaited<ReturnType<typeof loadCharacterArt>>;

type HeldWeapon = WeaponConfig['held'];
type Arm = 'arm_near' | 'arm_far';
const radians = Math.PI / 180;
const grasp = 0.25;
const layerSwitch = grasp / 2;
const clamp = (n: number) => Math.min(1, Math.max(0, n));
const ease = (n: number) => {
  const t = clamp(n);
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const neutralBody: PartPose = { x: 0, y: 0, angle: 0, sx: 1, sy: 1 };

function weaponFrame(held: HeldWeapon, body: PartPose, aim: number, progress: number, recoil: number) {
  const lowered = 1 - ease((progress - grasp) / (1 - grasp));
  const lowAim = aim - motion.lowerAngleDeg * radians * lowered;
  const angle = -nativeDirection * (
    Math.min(maxAimAngle * radians, Math.max(minAimAngle * radians, lowAim)) +
    motion.recoilAngleDeg * radians * recoil
  );
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const p = pivots.body;
  const animated = held.farGrip !== undefined;
  const bodyAngle = (body.angle - nativeDirection * motion.bodyRecoilDeg * recoil) * radians;
  const bx = (held.mount.x - p.x) * body.sx;
  const by = (held.mount.y + motion.lowerDistance * lowered - p.y) * body.sy;
  const mountX = animated ? p.x + body.x + bx * Math.cos(bodyAngle) - by * Math.sin(bodyAngle) : held.mount.x;
  const mountY = animated ? p.y + body.y + bx * Math.sin(bodyAngle) + by * Math.cos(bodyAngle) : held.mount.y;
  const recoilOffset = -nativeDirection * motion.recoilDistance * recoil;
  return {
    angle, cos, sin, bodyAngle,
    x: mountX + recoilOffset * cos, y: mountY + recoilOffset * sin,
    sx: held.scale * nativeDirection * (held.nativeDirection ?? 1),
  };
}

function weaponPoint(held: HeldWeapon, frame: ReturnType<typeof weaponFrame>, point: Point): Point {
  const x = (point.x - held.pivot.x) * frame.sx;
  const y = (point.y - held.pivot.y) * held.scale;
  return { x: frame.x + x * frame.cos - y * frame.sin, y: frame.y + x * frame.sin + y * frame.cos };
}

export class CharacterRenderer {
  readonly view = new Container({ label: 'bear', eventMode: 'none' });
  private readonly turn = new Container();
  private readonly mirror = new Container();
  private readonly joints = new Map<Part, Container>();
  private readonly layers = new Map<Part, Container>();
  private equipped?: { node: Container; held: HeldWeapon; aim: number; wanted: boolean; progress: number };
  private front = false;
  private recoilElapsed?: number;
  private recoil = 0;
  private body = neutralBody;
  private roll = 0;

  constructor(layers: { name: Part; node: Container }[]) {
    this.view.scale.set(bearScale);
    this.view.position.y = capsuleHalfHeight;
    this.view.pivot.set(centerX, walk.groundY);
    const pivot = backflip.rotationPivot;
    this.turn.pivot.set(pivot.x, pivot.y);
    this.turn.position.set(pivot.x, pivot.y);
    this.mirror.pivot.x = this.mirror.position.x = centerX;
    this.view.addChild(this.turn);
    this.turn.addChild(this.mirror);

    for (const { name, node } of layers) {
      const joint = new Container();
      joint.pivot.set(pivots[name].x, pivots[name].y);
      joint.addChild(node);
      this.joints.set(name, joint);
      if (name === 'arm_far' || name === 'arm_near') {
        const parent = new Container();
        parent.pivot.set(pivots.body.x, pivots.body.y);
        parent.addChild(joint);
        this.layers.set(name, parent);
        this.mirror.addChild(parent);
      } else {
        this.layers.set(name, joint);
        this.mirror.addChild(joint);
      }
    }
  }

  setWeapon(held?: HeldWeapon, aim = 0, instantiate?: WeaponArt['instantiate']) {
    const weapon = this.equipped;
    if (weapon) {
      const wanted = weapon.held === held;
      weapon.wanted = wanted;
      if (wanted) weapon.aim = aim;
      return;
    }
    if (!held || !instantiate) return;
    const node = instantiate(held.art).node;
    node.pivot.set(held.pivot.x, held.pivot.y);
    node.scale.set(held.scale * nativeDirection * (held.nativeDirection ?? 1), held.scale);
    node.alpha = held.farGrip ? 0 : 1;
    this.mirror.addChild(node);
    this.equipped = { node, held, aim, wanted: true, progress: held.farGrip ? 0 : 1 };
  }

  playRecoil(held: HeldWeapon) {
    if (this.equipped?.held === held && held.farGrip && this.recoilElapsed === undefined) {
      this.recoilElapsed = 0;
    }
  }

  weaponRay(held: HeldWeapon, aim: number, direction: number) {
    const weapon = this.equipped;
    const visible = weapon?.held === held && weapon.progress > grasp;
    const frame = weaponFrame(held, this.body, aim, visible ? weapon.progress : 1, visible ? this.recoil : 0);
    const muzzle = weaponPoint(held, frame, held.muzzle);
    const mirror = direction * nativeDirection;
    const pivot = backflip.rotationPivot;
    const x = centerX + (muzzle.x - centerX) * mirror - pivot.x;
    const y = muzzle.y - pivot.y;
    const cos = Math.cos(this.roll), sin = Math.sin(this.roll);
    const barrelX = direction * frame.cos, barrelY = nativeDirection * frame.sin;
    return {
      muzzle: {
        x: (pivot.x + x * cos - y * sin - centerX) * bearScale,
        y: capsuleHalfHeight + (pivot.y + x * sin + y * cos - walk.groundY) * bearScale,
      },
      direction: { x: barrelX * cos - barrelY * sin, y: barrelX * sin + barrelY * cos },
    };
  }

  private setWeaponLayers(front: boolean) {
    if (this.front === front) return;
    this.front = front;
    const names: Part[] = front ? ['foot_far', 'body', 'foot_near', 'arm_far', 'arm_near'] : order;
    names.forEach((name, index) => {
      this.mirror.setChildIndex(this.layers.get(name)!, index + (front && index >= 3 ? 1 : 0));
    });
    if (front) this.mirror.setChildIndex(this.equipped!.node, 3);
  }

  apply(pose: Pose, direction: number, roll: number, deltaMs: number) {
    this.body = pose.body;
    this.roll = roll;
    this.mirror.scale.x = direction * nativeDirection;
    this.turn.rotation = roll;

    const weapon = this.updateWeaponMotion(deltaMs);
    const body = this.recoil === 0 ? pose.body
      : { ...pose.body, angle: pose.body.angle - nativeDirection * motion.bodyRecoilDeg * this.recoil };
    for (const [part, joint] of this.joints) this.transform(joint, part === 'body' ? body : pose[part]);
    for (const arm of ['arm_far', 'arm_near'] as const) this.transform(this.layers.get(arm)!, body);
    if (!weapon) return;

    const { node, held, aim, progress } = weapon;
    const frame = weaponFrame(held, pose.body, aim, progress, this.recoil);
    node.position.set(frame.x, frame.y);
    node.rotation = frame.angle;
    node.alpha = ease((progress - grasp) / 0.12);
    this.setWeaponLayers(held.farGrip !== undefined && progress >= layerSwitch);
    this.layers.get('arm_far')!.alpha = held.farGrip && progress < grasp
      ? ease(Math.abs(progress - layerSwitch) / layerSwitch) : 1;
    const weight = ease(progress / grasp);
    this.grip('arm_near', weaponPoint(held, frame, held.nearGrip), body, pose.arm_near,
      held.farGrip ? frame.angle : undefined, weight);
    if (held.farGrip) {
      this.grip('arm_far', weaponPoint(held, frame, held.farGrip), body, pose.arm_far, frame.angle, weight);
    }
  }

  private updateWeaponMotion(deltaMs: number) {
    const weapon = this.equipped;
    if (!weapon) return;
    if (this.recoilElapsed !== undefined) {
      this.recoilElapsed += deltaMs;
      const t = this.recoilElapsed;
      this.recoil = t < motion.recoilDurationMs ? ease(t / motion.recoilDurationMs)
        : 1 - ease((t - motion.recoilDurationMs) / motion.recoveryDurationMs);
      if (t >= motion.recoilDurationMs + motion.recoveryDurationMs) this.recoilElapsed = undefined;
    }
    // Duel ends its control phase as soon as a shot is accepted. Keep the rig
    // attached through the visible recoil and lower it afterward.
    const raising = weapon.wanted || this.recoilElapsed !== undefined;
    const duration = raising ? motion.equipDurationMs : motion.unequipDurationMs;
    const step = weapon.held.farGrip ? deltaMs / duration : 1;
    weapon.progress = clamp(weapon.progress + (raising ? step : -step));
    if (!raising && weapon.progress === 0) {
      this.setWeaponLayers(false);
      this.layers.get('arm_far')!.alpha = 1;
      weapon.node.destroy({ children: true });
      this.equipped = undefined;
      return;
    }
    return weapon;
  }

  private grip(name: Arm, target: Point, body: PartPose, base: PartPose, barrel: number | undefined, weight: number) {
    const parent = pivots.body;
    const angle = body.angle * radians;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const dx = target.x - parent.x - body.x, dy = target.y - parent.y - body.y;
    const x = parent.x + (dx * cos + dy * sin) / body.sx;
    const y = parent.y + (-dx * sin + dy * cos) / body.sy;
    const pivot = pivots[name];
    const grip = rig.parts[name].grip;
    const gx = grip.x - pivot.x, gy = grip.y - pivot.y;
    const turn = barrel === undefined
      ? Math.atan2(y - pivot.y, x - pivot.x) - Math.atan2(gy, gx)
      : Math.atan2(Math.sin(barrel - angle) / body.sy, Math.cos(barrel - angle) / body.sx);
    const baseAngle = base.angle * radians;
    const difference = Math.atan2(Math.sin(turn - baseAngle), Math.cos(turn - baseAngle));
    const joint = this.joints.get(name)!;
    joint.position.set(
      mix(pivot.x + base.x, x - gx * Math.cos(turn) + gy * Math.sin(turn), weight),
      mix(pivot.y + base.y, y - gx * Math.sin(turn) - gy * Math.cos(turn), weight),
    );
    joint.scale.set(mix(base.sx, 1, weight), mix(base.sy, 1, weight));
    joint.rotation = baseAngle + difference * weight;
  }

  private transform(node: Container, pose: PartPose) {
    node.position.set(node.pivot.x + pose.x, node.pivot.y + pose.y);
    node.scale.set(pose.sx, pose.sy);
    node.rotation = pose.angle * Math.PI / 180;
  }
}
