import { Container } from 'pixi.js';
import { bearScale, capsuleHalfHeight, centerX, clamp, ease, grasp, nativeDirection, neutralBody, pivots, radians, weaponFrame, weaponPoint, weaponRay } from './weapon-pose';
import type { PartPose, Pose } from './weapon-pose';
export { bearScale, nativeDirection, pivots } from './weapon-pose';
export type { PartPose, Pose } from './weapon-pose';
import type { WeaponArt } from './weapon-art';
import motion from './assets/weapons/weapon-motion.config.json';
import type { Point, WeaponConfig } from './weapon-config';
import { decodeVectorLayer } from './map-mesh';
import rig from './assets/bear/rig.json';
import walk from './assets/bear/walk.config.json';
import backflip from './assets/bear/backflip.config.json';
import bearUrl from './generated/bear.bin?url';

type Part = keyof typeof rig.parts;
const order = rig.draw_order as Part[];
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
const arms = ['arm_far', 'arm_near'] as const;
const layerSwitch = grasp / 2;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export class CharacterRenderer {
  readonly view = new Container({ label: 'bear', eventMode: 'none' });
  private readonly turn = new Container();
  private readonly mirror = new Container();
  private readonly joints = new Map<Part, Container>();
  private readonly layers = new Map<Part, Container>();
  private equipped?: { node: Container; rotor?: Container; held: HeldWeapon; aim: number; wanted: boolean; progress: number };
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

  setWeapon(held?: HeldWeapon, aim = 0, instantiate?: WeaponArt['instantiate'], toolElapsed?: number) {
    const weapon = this.equipped;
    if (weapon) {
      const wanted = weapon.held === held;
      weapon.wanted = wanted;
      if (wanted) weapon.aim = aim;
      if (weapon.rotor) weapon.rotor.scale.y = wanted ? this.rotorScale(toolElapsed) : 1;
      return;
    }
    if (!held || !instantiate) return;
    const node = instantiate(held.art).node;
    // Scale held artwork around the hand. The launch ray still uses the original rig.
    const pivot = held.visualScale === undefined ? held.pivot : held.nearGrip;
    const scale = held.scale * (held.visualScale ?? 1);
    node.pivot.set(pivot.x, pivot.y);
    node.scale.set(scale * nativeDirection * (held.nativeDirection ?? 1), scale);
    node.alpha = held.farGrip ? 0 : 1;
    let rotor: Container | undefined;
    if (held.rotor) {
      rotor = instantiate(held.rotor.art).node;
      rotor.pivot.y = rotor.y = held.rotor.axisY;
      rotor.scale.y = this.rotorScale(toolElapsed);
      node.addChild(rotor);
    }
    this.mirror.addChild(node);
    this.equipped = { node, rotor, held, aim, wanted: true, progress: held.farGrip ? 0 : 1 };
  }

  private rotorScale(elapsed = 0) {
    return Math.cos(elapsed * 2 * Math.PI * 8);
  }

  playRecoil(held: HeldWeapon) {
    if (this.equipped?.held === held && held.farGrip &&
        (this.recoilElapsed === undefined || held.recoilRecoveryMs !== undefined)) {
      if (held.recoilRecoveryMs !== undefined) {
        this.recoilElapsed = motion.recoilDurationMs;
        this.recoil = 1;
      } else {
        this.recoilElapsed = 0;
      }
    }
  }

  weaponRay(held: HeldWeapon, aim: number, direction: number) {
    const weapon = this.equipped;
    const visible = weapon?.held === held && weapon.progress > grasp;
    return weaponRay(held, aim, direction, this.body, this.roll, visible ? weapon.progress : 1, visible ? this.recoil : 0);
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
    for (const arm of arms) this.transform(this.layers.get(arm)!, body);
    if (!weapon) return;

    const { node, held, aim, progress } = weapon;
    const frame = weaponFrame(held, pose.body, aim, progress, this.recoil);
    const nearGrip = weaponPoint(held, frame, held.nearGrip);
    const anchor = held.visualScale === undefined ? frame : nearGrip;
    node.position.set(anchor.x, anchor.y);
    node.rotation = frame.angle;
    node.alpha = ease((progress - grasp) / 0.12);
    this.setWeaponLayers(held.farGrip !== undefined && progress >= layerSwitch);
    this.layers.get('arm_far')!.alpha = held.farGrip && progress < grasp
      ? ease(Math.abs(progress - layerSwitch) / layerSwitch) : 1;
    const weight = ease(progress / grasp);
    this.grip('arm_near', nearGrip, body, pose.arm_near,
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
      const recovery = weapon.held.recoilRecoveryMs ?? motion.recoveryDurationMs;
      this.recoil = t < motion.recoilDurationMs ? ease(t / motion.recoilDurationMs)
        : 1 - ease((t - motion.recoilDurationMs) / recovery);
      if (t >= motion.recoilDurationMs + recovery) this.recoilElapsed = undefined;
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
