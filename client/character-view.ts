import { Container } from 'pixi.js';
import { CharacterController } from '../shared/game/character/character-controller';
import { CharacterAnimator } from './character-animator';
import type { CharacterArt } from './character-renderer';
import type { WeaponConfig } from '../shared/game/weapons/weapon-config';

export class CharacterView extends CharacterController {
  readonly view = new Container({ label: 'character', eventMode: 'none', visible: false });
  readonly renderer;
  private readonly animator;

  constructor(art: CharacterArt, ...args: ConstructorParameters<typeof CharacterController>) {
    super(...args);
    this.renderer = art.instantiate();
    this.animator = new CharacterAnimator(this.renderer, args[5]);
    this.view.addChild(this.renderer.view);
  }

  override spawnAt(position: { x: number; y: number }, facing: -1 | 1) {
    super.spawnAt(position, facing);
    this.view.visible = true;
  }

  override kill() {
    super.kill();
    this.view.visible = false;
  }

  override weaponRay(held: WeaponConfig['held'], aim: number, facing: number) {
    return held.oneHand ? super.weaponRay(held, aim, facing) : this.renderer.weaponRay(held, aim, facing);
  }

  render(alpha: number, delta: number, step: number, active: boolean) {
    const { x, y } = this.interpolatedPosition(alpha);
    this.view.position.set(x, y);
    if (this.visible) this.animator.update(delta, this.animationFrame(alpha, step, active));
  }

  override dispose() {
    super.dispose();
    this.view.destroy({ children: true });
  }
}
