import { FillGradient, Graphics } from 'pixi.js';
import type { Container } from 'pixi.js';
import type { CharacterRenderer } from './character-renderer';
import type { WeaponArt } from './weapon-art';
import type { WeaponConfig } from './weapon-config';

interface WeaponActor {
  view: Container;
  renderer: CharacterRenderer;
  facing: number;
  canAim: boolean;
}

const chargeLength = 42;
const chargeRadius = 6;
const chargeGap = 2;
const cursorDistance = chargeGap + chargeLength + 8;
const minChargeThickness = 0.35;

export class WeaponView {
  private readonly chargeGradient = new FillGradient({
    textureSpace: 'local',
    start: { x: 0, y: 0 },
    end: { x: 1, y: 0 },
    colorStops: [
      { offset: 0, color: 0xf04a27 },
      { offset: 0.6, color: 0xff862c },
      { offset: 1, color: 0xffc951 },
    ],
  });
  private readonly charge = new Graphics()
    .roundRect(0, -chargeRadius, chargeLength, 2 * chargeRadius, chargeRadius).fill(this.chargeGradient);
  private readonly cursor = new Graphics().circle(0, 0, 4).moveTo(-6, 0).lineTo(-2, 0)
    .moveTo(2, 0).lineTo(6, 0).moveTo(0, -6).lineTo(0, -2).moveTo(0, 2).lineTo(0, 6)
    .stroke({ color: 0xffedaa, width: 1 });
  private heldBy?: WeaponActor;

  constructor(layer: Container, private readonly art: WeaponArt) {
    this.charge.visible = this.cursor.visible = false;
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
    this.cursor.position.set(x + direction.x * cursorDistance, y + direction.y * cursorDistance);
    if (this.charge.visible) {
      this.charge.position.set(x + direction.x * chargeGap, y + direction.y * chargeGap);
      this.charge.rotation = Math.atan2(direction.y, direction.x);
      const progress = Math.min(1, power);
      this.charge.scale.set(progress, minChargeThickness + (1 - minChargeThickness) * progress);
    }
  }

  detach() {
    this.heldBy?.renderer.setWeapon();
    this.heldBy = undefined;
    this.charge.visible = this.cursor.visible = false;
  }

  dispose() {
    this.charge.destroy();
    this.chargeGradient.destroy();
    this.cursor.destroy();
  }
}
