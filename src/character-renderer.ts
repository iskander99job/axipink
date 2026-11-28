import { Container } from 'pixi.js';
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

  apply(pose: Pose, direction: number, roll: number) {
    this.mirror.scale.x = direction * nativeDirection;
    this.turn.rotation = roll;
    for (const [part, joint] of this.joints) this.transform(joint, pose[part]);
    for (const parent of this.armParents) this.transform(parent, pose.body);
  }

  private transform(node: Container, pose: PartPose) {
    node.position.set(node.pivot.x + pose.x, node.pivot.y + pose.y);
    node.scale.set(pose.sx, pose.sy);
    node.rotation = pose.angle * Math.PI / 180;
  }
}
