import { Container } from 'pixi.js';
import { heldPoint } from './aim-controller';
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
export function bearPoint(point: Point, direction: number): Point {
  return { x: (point.x - centerX) * bearScale * direction * nativeDirection,
    y: capsuleHalfHeight + (point.y - walk.groundY) * bearScale };
}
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
    const mesh = decodeVectorLayer(buffer, offset);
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

export class CharacterRenderer {
  readonly view = new Container({ label: 'bear', eventMode: 'none' });
  private readonly turn = new Container();
  private readonly mirror = new Container();
  private readonly joints = new Map<Part, Container>();
  private readonly armParents: Container[] = [];
  private equipped?: { node: Container; held: WeaponConfig['held']; angle: number };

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
        this.armParents.push(parent);
        this.mirror.addChild(parent);
      } else {
        this.mirror.addChild(joint);
      }
    }
  }

  setWeapon(node?: Container, held?: WeaponConfig['held'], angle = 0) {
    if (this.equipped?.node !== node) {
      this.equipped?.node.removeFromParent();
      if (node) this.mirror.addChildAt(node, 0);
    }
    this.equipped = node && held ? { node, held, angle } : undefined;
  }

  apply(pose: Pose, direction: number, roll: number) {
    this.mirror.scale.x = direction * nativeDirection;
    this.turn.rotation = roll;
    for (const [part, joint] of this.joints) this.transform(joint, pose[part]);
    for (const parent of this.armParents) this.transform(parent, pose.body);
    const weapon = this.equipped;
    if (!weapon) return;
    const { node, held, angle } = weapon;
    node.position.set(held.mount.x, held.mount.y);
    node.pivot.set(held.pivot.x, held.pivot.y);
    node.scale.set(-held.scale, held.scale);
    node.rotation = angle;
    this.grip('arm_near', heldPoint(held, angle, held.nearGrip), pose.body);
    if (held.farGrip) this.grip('arm_far', heldPoint(held, angle, held.farGrip), pose.body);
  }

  private grip(name: 'arm_near' | 'arm_far', target: Point, body: PartPose) {
    const parent = pivots.body;
    const angle = body.angle * Math.PI / 180;
    const dx = target.x - parent.x - body.x, dy = target.y - parent.y - body.y;
    const x = parent.x + (dx * Math.cos(angle) + dy * Math.sin(angle)) / body.sx;
    const y = parent.y + (-dx * Math.sin(angle) + dy * Math.cos(angle)) / body.sy;
    const pivot = pivots[name];
    const grip = rig.parts[name].grip;
    const gx = grip.x - pivot.x, gy = grip.y - pivot.y;
    const turn = Math.atan2(y - pivot.y, x - pivot.x) - Math.atan2(gy, gx);
    const joint = this.joints.get(name)!;
    joint.position.set(x - gx * Math.cos(turn) + gy * Math.sin(turn), y - gx * Math.sin(turn) - gy * Math.cos(turn));
    joint.rotation = turn;
  }

  private transform(node: Container, pose: PartPose) {
    node.position.set(node.pivot.x + pose.x, node.pivot.y + pose.y);
    node.scale.set(pose.sx, pose.sy);
    node.rotation = pose.angle * Math.PI / 180;
  }
}
