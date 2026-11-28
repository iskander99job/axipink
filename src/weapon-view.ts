import { Graphics } from 'pixi.js';
import type { Container } from 'pixi.js';
import type { CharacterRenderer } from './character-renderer';
import type { WeaponArt } from './weapon-art';
import type { Point, WeaponConfig } from './weapon-config';

interface WeaponActor {
  view: Container;
  renderer: CharacterRenderer;
  facing: number;
  canAim: boolean;
  weaponRay(held: WeaponConfig['held'], angle: number, facing: number): { muzzle: Point; direction: Point };
}

export class WeaponView {
  private readonly cursor = new Graphics().circle(0, 0, 4).moveTo(-6, 0).lineTo(-2, 0)
    .moveTo(2, 0).lineTo(6, 0).moveTo(0, -6).lineTo(0, -2).moveTo(0, 2).lineTo(0, 6)
    .stroke({ color: 0xffedaa, width: 1 });
  private heldBy?: WeaponActor;

  constructor(layer: Container, private readonly art: WeaponArt) {
    this.cursor.visible = false;
    layer.addChild(this.cursor);
  }

  mount(active: WeaponActor | undefined, config: WeaponConfig | undefined, angle: number) {
    if (this.heldBy !== active || !config || !active?.canAim) this.detach();
    if (!config || !active?.canAim) return;
    this.heldBy = active;
    active.renderer.setWeapon(config.held, angle, this.art.instantiate);
  }

  render(config: WeaponConfig | undefined, angle: number) {
    const active = this.heldBy;
    this.cursor.visible = !!active && !!config;
    if (!active || !config) return;
    const { muzzle, direction } = active.weaponRay(config.held, angle, active.facing);
    this.cursor.position.set(active.view.x + muzzle.x + direction.x * 30,
      active.view.y + muzzle.y + direction.y * 30);
  }

  detach() {
    this.heldBy?.renderer.setWeapon();
    this.heldBy = undefined;
    this.cursor.visible = false;
  }

  dispose() { this.cursor.destroy(); }
}
