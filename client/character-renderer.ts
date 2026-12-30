import type { PresentationCue } from './presentation-cue';
import { Container } from 'pixi.js';
import { bearScale, capsuleHalfHeight, centerX, clamp, ease, grasp, nativeDirection, neutralBody, oneHandFrame, pivots, radians, weaponFrame, weaponPoint, weaponRay } from './weapon-pose';
import type { PartPose, Pose } from './weapon-pose';
export { bearScale, nativeDirection, pivots } from './weapon-pose';
export type { PartPose, Pose } from './weapon-pose';
import type { WeaponArt } from './weapon-art';
import type { Point, WeaponConfig } from './weapon-config';
import { decodeVectorLayer, validateVectorLayer } from './map-mesh';
import { loadBattleAsset } from './battle-asset-cache';
import rig from '../assets/characters/bear/battle/rig.json';
import walk from '../assets/characters/bear/battle/animations/walk.config.json';
import backflip from '../assets/characters/bear/battle/animations/backflip.config.json';
import { starterFighter } from './network/fighters-api';
import type { FighterSelection } from '../shared/api/fighters';

const models = import.meta.glob<string>('../generated/characters/*/level*.bin', {
  eager: true, query: '?url', import: 'default',
});

type Part = keyof typeof rig.parts;
const order = rig.draw_order as Part[];

function validateCharacter(data: ArrayBuffer) {
  const table = new DataView(data);
  let offset = order.length * 4;
  for (let i = 0; i < order.length; i++) {
    const end = offset + table.getUint32(i * 4, true);
    validateVectorLayer(data, offset, end);
    offset = end;
  }
  if (offset !== data.byteLength) throw Error('Некорректный размер модели бойца.');
}

export async function loadCharacterArt({ fighterKey, skin }: FighterSelection, signal: AbortSignal) {
  const url = models[`../generated/characters/${fighterKey}/level${skin}.bin`];
  if (!url) throw Error(`Модель бойца ${fighterKey}, скин ${skin}, недоступна.`);
  const buffer = await loadBattleAsset(url, signal, 'Векторная модель бойца недоступна', validateCharacter);
  signal.throwIfAborted();
  const table = new DataView(buffer);
  let offset = order.length * 4;
  const parts: { name: Part; mesh: ReturnType<typeof decodeVectorLayer> }[] = [];
  try {
    for (const [i, name] of order.entries()) {
      const size = table.getUint32(i * 4, true);
      parts.push({ name, mesh: decodeVectorLayer(buffer, offset, name === 'arm_far') });
      offset += size;
    }
  } catch (error) {
    for (const { mesh } of parts) mesh.dispose();
    throw error;
  }

  const layers = () => parts.map(({ name, mesh }) => ({ name, node: mesh.instantiate(name) }));
  return {
    layers,
    instantiate: () => new CharacterRenderer(layers()),
    dispose() {
      for (const { mesh } of parts) mesh.dispose();
    },
  };
}

export type CharacterArt = Awaited<ReturnType<typeof loadCharacterArt>>;

export class BattleCharacterArt {
  private readonly models = new Map<string, Promise<CharacterArt>>();
  private closed = false;

  constructor(private readonly signal: AbortSignal) {}

  load(fighter = starterFighter) {
    const key = this.key(fighter);
    let model = this.models.get(key);
    if (!model) {
      model = loadCharacterArt(fighter, this.signal).catch((error: unknown) => {
        this.models.delete(key);
        throw error;
      });
      this.models.set(key, model);
    }
    return model;
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const model of this.models.values()) {
      void model.then((art) => art.dispose(), () => undefined);
    }
    this.models.clear();
  }

  private key({ fighterKey, skin }: FighterSelection) { return `${fighterKey}/${skin}`; }
}

type HeldWeapon = WeaponConfig['held'];
type Arm = 'arm_near' | 'arm_far';
const layerSwitch = grasp / 2;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export class CharacterRenderer {
  readonly view = new Container({ label: 'bear', eventMode: 'none' });
  private readonly turn = new Container();
  private readonly mirror = new Container();
  private readonly joints = new Map<Part, Container>();
  private readonly layers = new Map<Part, Container>();
  private equipped?: { node: Container; held: HeldWeapon; aim: number; wanted: boolean; progress: number };
  private front = false;
  private oneHandRecoilSeconds = 0;
  private recoilElapsed?: number;
  private recoil = 0;
  private body = neutralBody;
  private pose?: Pose;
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

  setArt(art: CharacterArt) {
    for (const { name, node } of art.layers()) {
      const joint = this.joints.get(name)!;
      joint.removeChildAt(0).destroy({ children: true });
      joint.addChildAt(node, 0);
    }
  }

  setWeapon(held?: HeldWeapon, aim = 0, instantiate?: WeaponArt['instantiate']) {
    const weapon = this.equipped;
    if (weapon) {
      const wanted = weapon.held === held;
      weapon.wanted = wanted;
      if (wanted) {
        weapon.aim = aim;
        return;
      }
      if (held?.levelSwapGroup && held.levelSwapGroup === weapon.held.levelSwapGroup && instantiate) {
        const node = instantiate(held.art).node;
        node.pivot.set(held.pivot.x, held.pivot.y);
        node.scale.set(held.scale * nativeDirection * (held.nativeDirection ?? 1), held.scale);
        node.position.copyFrom(weapon.node.position);
        node.rotation = weapon.node.rotation;
        node.alpha = weapon.node.alpha;
        const index = this.mirror.getChildIndex(weapon.node);
        weapon.node.destroy({ children: true });
        this.mirror.addChildAt(node, index);
        Object.assign(weapon, { node, held, aim, wanted: true });
        return;
      }
      if (!held && !weapon.held.oneHand) return;
      this.removeWeapon();
    }
    if (!held || !instantiate) return;
    const node = instantiate(held.art).node;
    node.pivot.set(held.pivot.x, held.pivot.y);
    const scale = held.scale;
    node.scale.set(scale * nativeDirection * (held.nativeDirection ?? 1), scale);
    node.alpha = held.farGrip ? 0 : 1;
    if (held.oneHand) {
      const arm = this.layers.get(held.oneHand.renderBefore)!;
      const frontIndex = this.mirror.children.length - 1;
      if (held.oneHand.aimWithArm) this.mirror.addChildAt(node, this.mirror.getChildIndex(arm));
      else {
        this.mirror.setChildIndex(arm, frontIndex);
        this.mirror.addChildAt(node, frontIndex);
      }
    } else {
      this.mirror.addChild(node);
    }
    this.equipped = { node, held, aim, wanted: true, progress: held.farGrip ? 0 : 1 };
  }

  playRecoil(held: HeldWeapon) {
    if (this.equipped?.held === held && held.oneHand?.kick) {
      this.oneHandRecoilSeconds = held.oneHand.kick.seconds;
    }
    if (this.equipped?.held === held && held.farGrip &&
        (this.recoilElapsed === undefined || held.levelSwapGroup === 'shotgun')) {
      this.recoilElapsed = 0;
    }
  }

  private oneHandKick(held: HeldWeapon) {
    const kick = held.oneHand?.kick;
    return kick ? kick.distance * ease(this.oneHandRecoilSeconds / kick.seconds) : 0;
  }

  weaponRay(held: HeldWeapon, aim: number, direction: number) {
    const weapon = this.equipped;
    const visible = weapon?.held === held && weapon.progress > grasp;
    return weaponRay(held, aim, direction, this.body, this.roll, visible ? weapon.progress : 1,
      visible ? this.recoil : 0, held.oneHand ? this.pose?.[held.oneHand.arm] : undefined, undefined, this.oneHandKick(held));
  }

  hitscanCue(cue: Extract<PresentationCue, { type: 'shotgun-shot' | 'uzi-shot' }>, held: HeldWeapon, position: { x: number; y: number }) {
    const facing = this.mirror.scale.x * nativeDirection;
    const equipped = this.equipped?.held === held ? this.equipped : undefined;
    const aim = equipped?.aim ?? Math.atan2(-Math.sin(cue.angle), Math.abs(Math.cos(cue.angle)));
    const ray = weaponRay(held, aim, facing, this.body, this.roll, equipped?.progress ?? 1, equipped ? this.recoil : 0, held.oneHand ? this.pose?.[held.oneHand.arm] : undefined, undefined, this.oneHandKick(held));
    return { ...cue, x: position.x + ray.muzzle.x, y: position.y + ray.muzzle.y,
      angle: Math.atan2(ray.direction.y, ray.direction.x) };
  }

  heldProjectilePose() {
    const weapon = this.equipped;
    if (!weapon?.held.oneHand || !this.pose) return;
    const facing = this.mirror.scale.x * nativeDirection;
    const { muzzle } = this.weaponRay(weapon.held, weapon.aim, facing);
    return { art: weapon.held.art, ...muzzle, angle: this.roll + this.mirror.scale.x * weapon.node.rotation,
      flipX: facing !== (weapon.held.nativeDirection ?? 1) };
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
    this.oneHandRecoilSeconds = Math.max(0, this.oneHandRecoilSeconds - deltaMs / 1000);
    this.body = pose.body;
    this.pose = pose;
    this.roll = roll;
    this.mirror.scale.x = direction * nativeDirection;
    this.turn.rotation = roll;

    const weapon = this.updateWeaponMotion(deltaMs);
    const body = this.recoil === 0 ? pose.body
      : { ...pose.body, angle: pose.body.angle - nativeDirection * (weapon?.held.motion?.bodyRecoilDeg ?? 0) * this.recoil };
    for (const [part, joint] of this.joints) this.transform(joint, part === 'body' ? body : pose[part]);
    for (const arm of ['arm_far', 'arm_near'] as const) this.transform(this.layers.get(arm)!, body);
    if (!weapon) return;

    const { node, held, aim, progress } = weapon;
    if (held.oneHand) {
      const { arm } = held.oneHand;
      const frame = oneHandFrame(held, body, pose[arm], aim, roll * this.mirror.scale.x, this.oneHandKick(held));
      this.transform(this.joints.get(arm)!, frame.arm);
      node.position.set(frame.x, frame.y);
      node.rotation = frame.angle;
      return;
    }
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
    const motion = weapon?.held.motion;
    if (!weapon || !motion) return weapon;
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
      this.removeWeapon();
      return;
    }
    return weapon;
  }

  private removeWeapon() {
    this.setWeaponLayers(false);
    this.layers.get('arm_far')!.alpha = 1;
    const weapon = this.equipped;
    weapon?.node.destroy({ children: true });
    const arm = weapon?.held.oneHand?.renderBefore;
    if (arm) this.mirror.setChildIndex(this.layers.get(arm)!, order.indexOf(arm));
    this.equipped = undefined;
    this.recoilElapsed = undefined;
    this.oneHandRecoilSeconds = 0;
    this.recoil = 0;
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
