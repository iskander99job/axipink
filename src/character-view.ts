import { Container, Graphics } from 'pixi.js';
import { CharacterController } from './character-controller';
import { CharacterAnimator } from './character-animator';
import type { CharacterArt } from './character-renderer';
import { characterConfig as config } from './character-config';
import type { WeaponConfig } from './weapon-config';

export class CharacterView extends CharacterController {
  readonly view = new Container({ label: 'character', eventMode: 'none', visible: false });
  readonly renderer;
  private readonly animator;
  private readonly outline = new Graphics();

  constructor(art: CharacterArt, ...args: ConstructorParameters<typeof CharacterController>) {
    super(...args);
    this.renderer = art.instantiate();
    this.animator = new CharacterAnimator(this.renderer, args[5]);
    const height = config.radius + config.halfSegment;
    this.outline.roundRect(-config.radius, -height, config.radius * 2, height * 2, config.radius)
      .stroke({ color: 0x9df6ff, width: 1.2 });
    this.outline.visible = false;
    this.view.addChild(this.renderer.view, this.outline);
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
    return held.fixedLaunchPose ? super.weaponRay(held, aim, facing) : this.renderer.weaponRay(held, aim, facing);
  }

  render(alpha: number, delta: number, step: number, active: boolean) {
    const { x, y } = this.interpolatedPosition(alpha);
    this.view.position.set(x, y);
    if (this.visible) this.animator.update(delta, this.animationFrame(alpha, step, active));
  }

  setDebug(enabled: boolean) { this.outline.visible = enabled; }
  override stats() { return { ...super.stats(), animation: this.animator.animation }; }
  override dispose() {
    super.dispose();
    this.view.destroy({ children: true });
  }
}
