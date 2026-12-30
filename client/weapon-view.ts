import { Graphics } from 'pixi.js';
import type { Container } from 'pixi.js';
import type { CharacterRenderer } from './character-renderer';
import type { WeaponArt } from './weapon-art';
import type { WeaponConfig } from '../shared/game/weapons/weapon-config';
import { aimDirection } from '../shared/game/character/weapon-pose';

interface WeaponActor {
  view: Container;
  renderer: CharacterRenderer;
  facing: number;
  canAim: boolean;
}

const cursorArm = 6;
const cursorStroke = 1;
const cursorDiameter = 2 * cursorArm + cursorStroke;
const cursorScale = 1.2 * 1.7;
const minCursorPixels = 20;
const chargeLength = 50.4 * 1.7;
const chargeRadius = 7.2 * 1.5;
const minChargePixels = 36;
const cursorGap = 8;
const minGapPixels = 3;
const chargeSteps = 30;
const firstRadius = 3.96 * 1.5;
const centerStep = (chargeLength - firstRadius - chargeRadius) / (chargeSteps - 1);
const chargeColors = [[240, 56, 32], [255, 134, 44], [255, 201, 81]] as const;

const chargeCircles = Array.from({ length: chargeSteps }, (_, index) => {
  const progress = index / (chargeSteps - 1);
  const orangeAt = 0.6;
  const from = progress < orangeAt ? 0 : 1;
  const blend = from === 0 ? progress / orangeAt : (progress - orangeAt) / (1 - orangeAt);
  const color = chargeColors[from].reduce((rgb, channel, component) =>
    (rgb << 8) | Math.round(channel + (chargeColors[from + 1][component] - channel) * blend), 0);
  return {
    x: firstRadius + index * centerStep,
    radius: firstRadius + (chargeRadius - firstRadius) * progress,
    color,
  };
});

export class WeaponView {
  private readonly charge = new Graphics();
  private visibleCircles = 0;
  private readonly cursor = new Graphics().circle(0, 0, 4).moveTo(-cursorArm, 0).lineTo(-2, 0)
    .moveTo(2, 0).lineTo(cursorArm, 0).moveTo(0, -cursorArm).lineTo(0, -2).moveTo(0, 2).lineTo(0, cursorArm)
    .stroke({ color: 0xffffff, width: cursorStroke });
  private heldBy?: WeaponActor;

  constructor(layer: Container, private readonly art: WeaponArt, private readonly world: Container) {
    this.charge.visible = this.cursor.visible = false;
    layer.addChild(this.charge, this.cursor);
  }

  mount(active: WeaponActor | undefined, config: WeaponConfig | undefined, angle: number) {
    const hold = active && config && (active.canAim || config.held.oneHand);
    const release = active && this.heldBy === active && !config && active.view.visible
      ? active.renderer.heldProjectilePose() : undefined;
    if (this.heldBy !== active || !hold) this.detach();
    if (!config || !active || !hold) return release && active ? {
      ...release, x: active.view.x + release.x, y: active.view.y + release.y,
    } : undefined;
    this.heldBy = active;
    active.renderer.setWeapon(config.held, angle, this.art.instantiate);
  }

  render(config: WeaponConfig | undefined, angle: number, power: number) {
    const active = this.heldBy;
    const visible = !!config && !!active?.canAim && active.view.visible;
    this.cursor.visible = visible;
    this.setChargeSteps(visible && config.projectile.mode !== 'hitscan' ? Math.floor(Math.min(1, Math.max(0, power)) * chargeSteps) : 0);
    if (!active || !config || !visible) return;
    const { mode, offset } = config.aimIndicator;
    const { muzzle, direction } = mode === 'muzzle'
      ? active.renderer.weaponRay(config.held, angle, active.facing)
      : { muzzle: undefined, direction: aimDirection(angle, active.facing) };
    const x = active.view.x + (muzzle?.x ?? 0) + direction.x * offset;
    const y = active.view.y + (muzzle?.y ?? 0) + direction.y * offset;
    const zoom = this.world.scale.x;
    const aimScale = Math.max(cursorScale, minCursorPixels / (cursorDiameter * zoom));
    const chargeScale = Math.max(1, minChargePixels / (chargeLength * zoom));
    const gap = Math.max(cursorGap, minGapPixels / zoom);
    // Bound the stroke in every aim direction, including when the charge is full.
    const cursorRadius = (cursorArm + cursorStroke) * aimScale;
    const cursorDistance = chargeLength * chargeScale + gap + cursorRadius;
    this.cursor.scale.set(aimScale);
    this.cursor.position.set(x + direction.x * cursorDistance, y + direction.y * cursorDistance);
    if (this.charge.visible) {
      this.charge.scale.set(chargeScale);
      this.charge.position.set(x, y);
      this.charge.rotation = Math.atan2(direction.y, direction.x);
    }
  }

  private setChargeSteps(steps: number) {
    if (steps === this.visibleCircles) return;
    if (steps < this.visibleCircles) {
      this.charge.clear();
      this.visibleCircles = 0;
    }
    for (let index = this.visibleCircles; index < steps; index++) {
      const { x, radius, color } = chargeCircles[index];
      this.charge.circle(x, 0, radius).fill(color);
    }
    this.visibleCircles = steps;
    this.charge.visible = steps > 0;
  }

  detach() {
    this.heldBy?.renderer.setWeapon();
    this.heldBy = undefined;
    this.setChargeSteps(0);
    this.cursor.visible = false;
  }

  dispose() {
    this.charge.destroy();
    this.cursor.destroy();
  }
}
