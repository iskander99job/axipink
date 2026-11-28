import type { BattleAction } from './battle/battle-manager';
import type { Container } from 'pixi.js';
import type { CharacterController } from './character-controller';
import { AimController } from './aim-controller';
import type { ExplosionSystem } from './explosion-system';
import type { ProjectileManager } from './projectile-manager';
import type { WeaponArt } from './weapon-art';
import { weapons } from './weapon-config';
import type { WeaponConfig } from './weapon-config';

const defaultWeapon = 'bazooka';

export class WeaponController {
  readonly aim = new AimController();
  private heldBy?: CharacterController;
  private key = '';
  private charging?: CharacterController;
  private pending?: { shooter: CharacterController; power: number; config: WeaponConfig };
  power = 0;

  constructor(private readonly art: WeaponArt, readonly projectiles: ProjectileManager,
    private readonly explosions: ExplosionSystem, layer: Container,
    private readonly authorize: (action: BattleAction) => boolean) {
    this.aim.view.visible = false;
    layer.addChild(this.aim.view);
    this.select(defaultWeapon);
  }

  get selected() { return Object.hasOwn(weapons, this.key) ? weapons[this.key] : undefined; }

  select(key: string) {
    this.detach();
    if (key === this.key) return;
    this.key = key;
  }

  hold(shooter: CharacterController) {
    if (!this.selected || !shooter.canAim || this.charging || this.pending) return false;
    this.charging = shooter;
    this.power = 0;
    return true;
  }

  release() {
    if (!this.charging || !this.selected) return;
    this.pending = { shooter: this.charging, config: this.selected, power: this.power };
    this.charging = undefined;
    this.power = 0;
  }

  cancel() {
    this.charging = undefined;
    this.pending = undefined;
    this.power = 0;
  }

  beforeStep(dt: number, active: CharacterController, wind: number) {
    if (this.charging && this.selected) this.power = Math.min(1, this.power + dt / this.selected.chargeSeconds);
    const shot = this.pending;
    if (!shot) return;
    this.pending = undefined;
    if (shot.shooter !== active || !active.canAim) return;
    const facing = active.facing;
    if (!this.authorize({ type: 'ATTACK', weapon: this.key, angle: this.aim.angle, direction: facing, power: shot.power })) return;
    const { held } = shot.config;
    const { muzzle, direction } = active.renderer.weaponRay(held, this.aim.angle, facing);
    const pos = active.position;
    this.projectiles.launch(shot.config, active.colliderHandle, pos,
      { x: pos.x + muzzle.x, y: pos.y + muzzle.y }, direction, shot.power, wind);
    active.renderer.playRecoil(held);
  }

  mount(active: CharacterController, enabled = true) {
    if (this.heldBy && this.heldBy !== active) this.detach();
    const config = this.selected;
    if (!enabled || !config || !active.canAim) {
      this.heldBy?.renderer.setWeapon();
      this.heldBy = undefined;
      this.aim.view.visible = false;
      return;
    }
    this.heldBy = active;
    active.renderer.setWeapon(config.held, this.aim.angle, this.art.instantiate);
  }

  render(active: CharacterController, alpha: number) {
    this.projectiles.render(alpha);
    this.aim.view.visible = this.heldBy === active && this.selected !== undefined;
    if (!this.aim.view.visible || !this.selected) return;
    const { muzzle, direction: vector } = active.renderer.weaponRay(this.selected.held, this.aim.angle, active.facing);
    this.aim.view.position.set(active.view.x + muzzle.x + vector.x * 30,
      active.view.y + muzzle.y + vector.y * 30);
  }

  stats() { return { projectiles: this.projectiles.count, explosionMs: this.explosions.lastMs }; }

  reset() {
    this.projectiles.clear();
    this.explosions.lastMs = 0;
    this.select(defaultWeapon);
  }

  detach() {
    this.cancel();
    this.heldBy?.renderer.setWeapon();
    this.heldBy = undefined;
  }

  dispose() {
    this.detach();
    this.aim.view.destroy();
    this.projectiles.dispose();
    this.art.dispose();
  }
}
