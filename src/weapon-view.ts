import { Container, Graphics } from 'pixi.js';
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

const chargeColors = [
  0xf42d20, 0xfa3920, 0xff4820, 0xff581c, 0xff6719, 0xff8018,
  0xff9318, 0xffa51b, 0xffb821, 0xffca25, 0xffdd32, 0xffed45,
];

export class WeaponView {
  private readonly aimLayer = new Container({ label: 'weapon-aim', eventMode: 'none' });
  private readonly cursor = new Graphics().circle(0, 0, 4).moveTo(-6, 0).lineTo(-2, 0)
    .moveTo(2, 0).lineTo(6, 0).moveTo(0, -6).lineTo(0, -2).moveTo(0, 2).lineTo(0, 6)
    .stroke({ color: 0xffedaa, width: 1 });
  private readonly chargeBar = new Container({ visible: false, eventMode: 'none' });
  private readonly chargeSegments: Graphics[];
  private heldBy?: WeaponActor;

  constructor(world: Container, private readonly layer: Container, private readonly art: WeaponArt) {
    const track = new Graphics();
    this.chargeBar.addChild(track);
    this.chargeSegments = chargeColors.map((color, index) => {
      const x = index * 3;
      track.roundRect(x, -2.5, 2.7, 5, 1);
      const segment = new Graphics().roundRect(0, -2.5, 2.7, 5, 1).fill(color);
      segment.x = x;
      return this.chargeBar.addChild(segment);
    });
    track.fill({ color: 0x332b27, alpha: 0.88 }).stroke({ color: 0xffe4b7, width: 0.35, alpha: 0.8 });
    this.cursor.visible = false;
    this.aimLayer.addChild(this.cursor);
    world.addChild(this.aimLayer);
    this.aimLayer.zIndex = 1;
    layer.addChild(this.chargeBar);
  }

  mount(active: WeaponActor | undefined, config: WeaponConfig | undefined, angle: number) {
    if (this.heldBy !== active || !config || !active?.canAim) this.detach();
    if (!config || !active?.canAim) return;
    this.heldBy = active;
    active.renderer.setWeapon(config.held, angle, this.art.instantiate);
  }

  render(config: WeaponConfig | undefined, angle: number, power?: number) {
    const active = this.heldBy;
    this.cursor.visible = !!active && !!config && config.projectile?.mode !== 'placed' && power === undefined;
    this.chargeBar.visible = !!active && !!config && power !== undefined;
    if (!active || !config) return;
    const { muzzle, direction } = active.weaponRay(config.held, angle, active.facing);
    const x = active.view.x + muzzle.x, y = active.view.y + muzzle.y;
    if (power === undefined) {
      this.cursor.position.set(x + direction.x * 30, y + direction.y * 30);
      return;
    }
    this.chargeBar.position.set(x + direction.x * 3, y + direction.y * 3);
    this.chargeBar.rotation = Math.atan2(direction.y, direction.x);
    // Fighter art can overlap the throw point. Keep the entire meter above it.
    const front = this.layer.children.length - 1;
    if (this.layer.children[front] !== this.chargeBar) this.layer.setChildIndex(this.chargeBar, front);
    const filled = power * this.chargeSegments.length;
    for (const [index, segment] of this.chargeSegments.entries()) {
      const fraction = Math.max(0, Math.min(1, filled - index));
      segment.visible = fraction > 0;
      segment.scale.x = fraction;
    }
  }

  detach() {
    this.heldBy?.renderer.setWeapon();
    this.heldBy = undefined;
    this.cursor.visible = false;
    this.chargeBar.visible = false;
  }

  dispose() {
    this.aimLayer.destroy({ children: true });
    this.chargeBar.destroy({ children: true });
  }
}
