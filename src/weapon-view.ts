import { Container, Graphics, GraphicsContext } from 'pixi.js';
import type { CharacterRenderer } from './character-renderer';
import type { WeaponArt } from './weapon-art';
import type { WeaponConfig } from './weapon-config';

interface WeaponActor {
  view: Container;
  renderer: CharacterRenderer;
  facing: number;
  canAim: boolean;
}

const chargeGap = 2;
const cursorDistance = 60.4;
const cursorClearance = 8;
const segmentCount = 20;
const minRadius = 3;
const maxRadius = 8.5;
const overlap = 0.72;
const chargeColors = [[218, 48, 25], [255, 122, 34], [255, 209, 81]] as const;

let center = minRadius;
let previousRadius = minRadius;
const chargeCircles = Array.from({ length: segmentCount }, (_, index) => {
  const progress = index / (segmentCount - 1);
  const orangeAt = 0.6;
  const from = progress < orangeAt ? 0 : 1;
  const blend = from === 0 ? progress / orangeAt : (progress - orangeAt) / (1 - orangeAt);
  const color = chargeColors[from].reduce((rgb, channel, component) =>
    (rgb << 8) | Math.round(channel + (chargeColors[from + 1][component] - channel) * blend), 0);
  const radius = minRadius + (maxRadius - minRadius) * progress;
  if (index > 0) center += (previousRadius + radius) * (1 - overlap);
  previousRadius = radius;
  return { x: center, radius, color, alpha: 0.9 + 0.1 * progress };
});
const fullChargeLength = chargeCircles[segmentCount - 1].x + maxRadius;

export class WeaponView {
  private readonly charge = new Container({ eventMode: 'none' });
  private readonly disk = new GraphicsContext().circle(0, 0, 1)
    .fill(0xffffff).stroke({ color: 0xa28465, width: 0.045, alpha: 0.4, alignment: 0 });
  private readonly cursor = new Graphics().circle(0, 0, 4).moveTo(-6, 0).lineTo(-2, 0)
    .moveTo(2, 0).lineTo(6, 0).moveTo(0, -6).lineTo(0, -2).moveTo(0, 2).lineTo(0, 6)
    .stroke({ color: 0xffedaa, width: 1 });
  private heldBy?: WeaponActor;

  constructor(layer: Container, private readonly art: WeaponArt) {
    this.charge.visible = this.cursor.visible = false;
    for (const { x, radius, color, alpha } of chargeCircles) {
      const segment = new Graphics(this.disk);
      segment.position.x = x;
      segment.scale.set(radius);
      segment.tint = color;
      segment.alpha = alpha;
      this.charge.addChild(segment);
    }
    layer.addChild(this.charge, this.cursor);
  }

  mount(active: WeaponActor | undefined, config: WeaponConfig | undefined, angle: number) {
    if (this.heldBy !== active || !config || !active?.canAim) this.detach();
    if (!config || !active?.canAim) return;
    this.heldBy = active;
    active.renderer.setWeapon(config.held, angle, this.art.instantiate);
  }

  render(config: WeaponConfig | undefined, angle: number, power: number) {
    const active = this.heldBy;
    const visible = !!config && !!active?.canAim && active.view.visible;
    this.cursor.visible = visible;
    this.charge.visible = visible && power > 0;
    if (!active || !config || !visible) return;
    const { muzzle, direction } = active.renderer.weaponRay(config.held, angle, active.facing);
    const x = active.view.x + muzzle.x;
    const y = active.view.y + muzzle.y;
    let distance = cursorDistance;
    if (this.charge.visible) {
      const scale = 0.35 + 0.65 * Math.min(1, power);
      this.charge.scale.set(scale);
      distance = Math.max(distance, chargeGap + fullChargeLength * scale + cursorClearance);
      this.charge.position.set(x + direction.x * chargeGap, y + direction.y * chargeGap);
      this.charge.rotation = Math.atan2(direction.y, direction.x);
    }
    this.cursor.position.set(x + direction.x * distance, y + direction.y * distance);
  }

  detach() {
    this.heldBy?.renderer.setWeapon();
    this.heldBy = undefined;
    this.charge.visible = this.cursor.visible = false;
  }

  dispose() {
    this.charge.destroy({ children: true });
    this.disk.destroy();
    this.cursor.destroy();
  }
}
