import { Container } from 'pixi.js';
import type * as Rapier from '@dimforge/rapier2d-compat';
import type { EmitCue } from '../shared/game/battle/presentation-cue';
import type { MapConfig } from '../shared/game/maps/maps';
import type { DestructibleTerrain } from './destructible-terrain';
import type { BattlePort } from '../shared/game/battle/battle-port';
import type { CharacterCommand } from '../shared/game/character/character-controller';
import { timestep } from '../shared/game/physics/physics-units';
import { BattlePhysics } from '../shared/game/physics/battle-physics';
import { CharacterView } from './character-view';
import type { CharacterArt } from './character-renderer';
import type { WeaponArt } from './weapon-art';
import { ProjectileView } from './projectile-view';
import { WeaponView } from './weapon-view';

const maxSubsteps = 4;

export class PhysicsWorld extends BattlePhysics<CharacterView> {
  private readonly layer = new Container({ label: 'physics', eventMode: 'none' });
  private readonly characterLayer = new Container({ label: 'fighters' });
  private readonly projectileView: ProjectileView;
  private readonly weaponView: WeaponView;
  private accumulator = 0;
  private lastFrame?: number;

  cameraTarget(retreating: boolean) { return this.projectileView.cameraTarget(retreating); }

  constructor(api: typeof Rapier, scene: Container, terrain: DestructibleTerrain, map: MapConfig,
    weaponArt: WeaponArt, emit: EmitCue, localArt: CharacterArt, botArt: CharacterArt) {
    super(api, terrain, map, (cue) => {
      if (cue.type === 'shotgun-shot' || cue.type === 'automatic-shot') {
        const { renderer, view } = this.character;
        emit(renderer.hitscanCue(cue, this.weapon.selected.held, view.position));
      } else if (cue.type !== 'rocket-trail') emit(cue);
    }, (...args) => new CharacterView(args[5] === 0 ? localArt : botArt, ...args),
      (actor, held) => { if (actor instanceof CharacterView) actor.renderer.playRecoil(held); });
    this.projectileView = new ProjectileView(this.layer, weaponArt, emit);
    this.layer.addChild(this.characterLayer);
    this.weaponView = new WeaponView(this.layer, weaponArt, scene);
    try {
      this.setCharacterCount(1);
      scene.addChild(this.layer);
    } catch (error) {
      this.weaponView.dispose();
      this.projectileView.dispose();
      super.dispose();
      this.layer.destroy({ children: true });
      throw error;
    }
  }

  override resetScenario(count: number, battle?: BattlePort) {
    this.weaponView.detach();
    super.resetScenario(count, battle);
    this.resetClock();
  }

  protected override actorAdded(character: CharacterView) {
    this.characterLayer.addChild(character.view);
  }

  protected override bringActiveCharacterToFront() {
    this.weaponView.detach();
    this.characterLayer.setChildIndex(this.character.view, this.characterLayer.children.length - 1);
  }

  frame(now: number, readInput: () => CharacterCommand) {
    const delta = this.lastFrame === undefined ? 0 : (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    this.accumulator = Math.min(this.accumulator + delta, timestep * maxSubsteps);
    let steps = 0;
    while (steps < maxSubsteps && this.accumulator >= timestep && !this.battle?.finished) {
      this.fixedStep(readInput);
      this.accumulator -= timestep;
      steps++;
    }
    const alpha = this.battle?.finished ? 1 : this.accumulator / timestep;
    const equipped = (this.battle?.canAct ?? true) ? this.weapon.selected : undefined;
    const angle = this.weapon.firingAngle;
    const released = this.weaponView.mount(this.character, equipped, angle);
    for (const character of this.characters) {
      character.render(alpha, Math.min(delta, 0.1), timestep, character === this.character);
    }
    this.weaponView.render(equipped, angle, this.weapon.power);
    if (this.weapon.projectiles.count) {
      this.projectileView.render(this.weapon.projectiles.poses(alpha), delta, released);
    } else {
      this.projectileView.clear();
    }
  }

  resetClock() {
    this.lastFrame = undefined;
    this.accumulator = 0;
    this.weapon.projectiles.resetInterpolation();
    for (const character of this.characters) character.resetInterpolation();
  }

  override dispose() {
    this.weaponView.dispose();
    this.projectileView.dispose();
    super.dispose();
    this.layer.destroy({ children: true });
  }
}
