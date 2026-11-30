import { Container } from 'pixi.js';
import { BattleHud } from '../battle-hud';
import { CharacterAnimator } from '../character-animator';
import { loadCharacterArt } from '../character-renderer';
import type { CharacterArt } from '../character-renderer';
import type { CharacterCommand } from '../character-controller';
import type { DestructibleTerrain } from '../destructible-terrain';
import type { EmitCue } from '../presentation-cue';
import { ProjectileView } from '../projectile-view';
import { loadWeaponArt } from '../weapon-art';
import type { WeaponArt } from '../weapon-art';
import type { WeaponInputPort } from '../weapon-input';
import { WeaponView } from '../weapon-view';
import { defaultWeapon, weaponRegistry } from '../weapon-config';
import type { WeaponConfig } from '../weapon-config';
import { neutralBody, weaponRay } from '../weapon-pose';
import type { LanClient } from './lan-client';
import { snapshotIntervalMs } from './protocol';
import type { FighterPose } from './protocol';

const mix = (a: number, b: number, alpha: number) => a + (b - a) * alpha;

class RemoteFighter {
  readonly view = new Container({ visible: false, eventMode: 'none' });
  readonly renderer;
  private readonly animator;
  facing = 1;
  canAim = false;

  constructor(art: CharacterArt, slot: number, layer: Container) {
    this.renderer = art.instantiate();
    this.animator = new CharacterAnimator(this.renderer, slot);
    this.view.addChild(this.renderer.view);
    layer.addChild(this.view);
  }

  weaponRay(held: WeaponConfig['held'], angle: number, facing: number) {
    return weaponRay(held, angle, facing, neutralBody, 0, 1, 0);
  }

  render(from: FighterPose, to: FighterPose, alpha: number, delta: number) {
    const pose = alpha < 1 ? from : to;
    const teleported = from.teleportRevision !== to.teleportRevision;
    const x = teleported ? pose.x : mix(from.x, to.x, alpha);
    const y = teleported ? pose.y : mix(from.y, to.y, alpha);
    const dx = x - this.view.x, dy = y - this.view.y;
    const walkDistance = !teleported && this.view.visible && pose.walking
      ? pose.drilling ? Math.hypot(dx, dy) : Math.abs(dx) : 0;
    this.view.visible = pose.visible;
    this.view.position.set(x, y);
    this.facing = pose.facing;
    this.canAim = pose.canAim;
    if (!pose.visible) return;
    const flipProgress = from.flipProgress !== undefined && to.flipProgress !== undefined
      ? mix(from.flipProgress, to.flipProgress, alpha) : pose.flipProgress;
    this.animator.update(delta, { ...pose, walkDistance, flipProgress });
  }
}

export class RemoteBattle implements WeaponInputPort {
  private readonly layer = new Container({ label: 'network-fighters', eventMode: 'none' });
  private readonly fighters: RemoteFighter[];
  private readonly projectileView: ProjectileView;
  private readonly weaponView: WeaponView;
  private readonly hud: BattleHud;
  private readonly indicator = document.querySelector<HTMLOutputElement>('#terrain-sync')!;
  private readonly hpAt = (slot: number) => this.network.latest?.fighters[slot].hp ?? this.network.info.maxHp;
  private readonly viewAt = (slot: number) => this.fighters[slot]?.view;
  private lastHp: number[];
  private interval?: number;
  private unsubscribe?: () => void;
  private desiredAngle = 0;
  private desiredTurn = -1;
  private aimChanged = false;
  private chargeReleased = false;
  private resultAnnounced = false;

  private constructor(private readonly network: LanClient, world: Container, private readonly emit: EmitCue,
    private readonly art: CharacterArt, private readonly weaponArt: WeaponArt) {
    const { players, fighters, slot, maxHp } = network.info;
    world.addChild(this.layer);
    this.fighters = fighters.map((_, index) => new RemoteFighter(art, index, this.layer));
    const throwableLayer = this.layer.addChild(new Container());
    this.projectileView = new ProjectileView(this.layer, throwableLayer, weaponArt, emit);
    this.weaponView = new WeaponView(this.layer, weaponArt);
    this.hud = new BattleHud(world, players, fighters, maxHp, players[slot].id,
      () => this.finished || this.network.paused, () => this.stopInput(), () => this.network.send({ type: 'surrender' }));
    this.lastHp = fighters.map((_, index) => this.hpAt(index));
    this.indicator.hidden = false;
  }

  static async load(network: LanClient, world: Container, terrain: DestructibleTerrain, emit: EmitCue, signal: AbortSignal) {
    const art = await loadCharacterArt();
    let weaponArt: WeaponArt | undefined;
    try {
      weaponArt = await loadWeaponArt();
      await network.ready(terrain, signal);
      return new RemoteBattle(network, world, emit, art, weaponArt);
    } catch (error) {
      weaponArt?.dispose();
      art.dispose();
      throw error;
    }
  }

  get aimPosition() { return this.weaponView.aimPosition; }
  get finished() { return this.network.disconnected || !!this.network.latest?.result; }
  get retreating() { return this.network.latest?.phase === 'RETREAT'; }
  private get localTurn() { return this.network.latest?.activeSlot === this.network.info.slot; }
  get canMove() { return !this.finished && !this.network.paused && this.localTurn && this.hud.inputOpen && !!this.network.latest?.canMove; }
  get canControl() { return !this.finished && !this.network.paused && this.localTurn && this.hud.inputOpen && !!this.network.latest?.canAim; }
  get isFiring() { return this.network.latest?.phase === 'FIRING'; }
  get toolActive() { return !!this.network.latest?.tool; }
  get canAim() { return this.canControl; }
  get angle() {
    const state = this.network.latest;
    return state && this.desiredTurn === state.turn ? this.desiredAngle : state?.angle ?? 0;
  }

  setAim(degrees: number) {
    if (!this.canAim || !this.network.latest) return;
    this.desiredTurn = this.network.latest.turn;
    this.desiredAngle = degrees * Math.PI / 180;
    this.aimChanged = true;
  }

  fire() { return this.canAim && this.network.send({ type: 'fire', angle: this.angle }); }

  get loadout() { return this.network.latest?.loadouts[this.network.info.slot]; }

  equip(weapon: string) { if (this.canControl) this.network.send({ type: 'equip', weapon }); }

  startCharge() {
    if (!this.canAim || !this.network.send({ type: 'charge' })) return false;
    this.chargeReleased = false;
    return true;
  }
  release() {
    this.chargeReleased = true;
    if (this.canAim) this.network.send({ type: 'release', angle: this.angle });
  }
  cancel() {
    this.chargeReleased = true;
    this.aimChanged = false;
    if (this.localTurn) this.network.send({ type: 'cancel' });
  }

  stopInput() {
    if (this.localTurn && this.network.latest?.canMove) this.network.send({ type: 'move', direction: 0 });
    this.cancel();
  }

  bindInput(readInput: () => CharacterCommand, clear: () => void) {
    let turn = this.network.latest?.turn;
    let paused = this.network.paused;
    this.unsubscribe = this.network.onChange(() => {
      if (turn !== this.network.latest?.turn || paused !== this.network.paused) {
        turn = this.network.latest?.turn;
        paused = this.network.paused;
        this.desiredTurn = -1;
        this.aimChanged = false;
        clear();
      }
    });
    this.interval = window.setInterval(() => {
      if (this.canMove && !document.hidden) this.network.send({ type: 'move', ...readInput() });
      if (this.aimChanged && this.canAim && this.desiredTurn === this.network.latest?.turn) {
        const sent = this.network.send({ type: 'aim', angle: this.angle });
        this.aimChanged = this.isFiring && !sent;
      } else {
        this.aimChanged = false;
      }
      this.network.checkTerrain();
    }, snapshotIntervalMs);
  }

  renderScene(now: number, delta: number) {
    const latest = this.network.latest;
    const interpolation = this.network.interpolation(now);
    if (!latest || !interpolation) return;
    const { from, to, alpha } = interpolation;
    const shown = alpha < 1 ? from : to;
    const actor = this.fighters[shown.activeSlot];
    for (const cue of this.network.drainCues(shown.sequence)) {
      if (cue.type === 'rocket-trail') continue;
      if (cue.type === 'rocket-shot') {
        const bazooka = weaponRegistry.get(defaultWeapon);
        if (bazooka) this.fighters[latest.activeSlot]?.renderer.playRecoil(bazooka.held);
      }
      if (cue.type === 'hitscan-volley') {
        const weapon = weaponRegistry.get(cue.weapon);
        if (weapon) this.fighters[cue.slot]?.renderer.playRecoil(weapon.held);
      }
      this.emit(cue);
    }
    const equipped = (shown.phase === 'PLAYER_CONTROL' || shown.phase === 'FIRING') && !this.finished
      ? weaponRegistry.get(shown.loadouts[shown.activeSlot]?.selected ?? defaultWeapon) : undefined;
    const angle = shown.activeSlot === this.network.info.slot && shown.turn === latest.turn ? this.angle : shown.angle;
    const tool = shown.tool;
    const toolElapsed = from.tool && to.tool && from.turn === to.turn
      ? from.tool.elapsed + (to.tool.elapsed - from.tool.elapsed) * alpha : tool?.elapsed;
    const shownAngle = tool?.angle ?? angle;
    this.weaponView.mount(actor, equipped, shownAngle, toolElapsed);
    this.fighters.forEach((fighter, slot) => fighter.render(from.fighters[slot], to.fighters[slot], alpha, delta));
    const local = shown.activeSlot === this.network.info.slot;
    const charge = local ? latest : shown;
    const showCharge = latest.charging && charge.charging && !this.network.paused &&
      shown.turn === latest.turn && shown.activeSlot === latest.activeSlot &&
      shown.loadouts[shown.activeSlot]?.selected === latest.loadouts[latest.activeSlot]?.selected &&
      (!local || !this.chargeReleased);
    this.weaponView.render(equipped, shownAngle, showCharge ? charge.power : undefined, !!tool);

    const diag = this.network.diagnostics;
    const projectileStart = diag && performance.now();
    const end = new Map(to.projectiles.map((pose) => [pose.id, pose]));
    const projectiles = shown.projectiles.map((pose) => {
      const next = end.get(pose.id);
      if (!next || alpha === 1) return pose;
      const difference = next.angle - pose.angle;
      return { ...pose, x: mix(pose.x, next.x, alpha), y: mix(pose.y, next.y, alpha),
        angle: pose.angle + Math.atan2(Math.sin(difference), Math.cos(difference)) * alpha,
        fuse: pose.fuse !== undefined && next.fuse !== undefined ? mix(pose.fuse, next.fuse, alpha) : pose.fuse };
    });
    this.projectileView.render(projectiles, this.network.paused ? 0 : delta);
    if (diag) {
      diag.measure('projectileRenderMs', projectileStart);
      diag.frame(now, latest, mix(from.tick, to.tick, alpha), projectiles, from, end, this.network.paused);
    }

    const text = this.network.terrainIndicator;
    if (this.indicator.textContent !== text) this.indicator.textContent = text;
    if (latest.result && !this.resultAnnounced && 'winnerId' in latest.result) {
      this.resultAnnounced = true;
      this.emit({ type: latest.result.winnerId === this.network.info.players[this.network.info.slot].id ? 'victory' : 'defeat' });
    }
    return (!this.retreating && this.projectileView.followTarget) || actor?.view || this.fighters[this.network.info.slot].view;
  }

  renderHud(now: number, shake: { x: number; y: number }) {
    const state = this.network.latest;
    if (!state) return;
    this.fighters.forEach(({ view }, slot) => {
      const hp = this.hpAt(slot);
      if (hp < this.lastHp[slot]) this.hud.damage(this.lastHp[slot] - hp, view.x, view.y);
      this.lastHp[slot] = hp;
    });
    const playerId = this.network.info.players[state.activeSlot]?.id;
    const toolLabel = state.tool ? weaponRegistry.get(state.loadouts[state.activeSlot]?.selected)?.label : undefined;
    this.hud.render(now, shake, { ...state, playerId, toolLabel, pauseStatus: this.network.pauseStatus,
      disconnected: !state.result && this.network.disconnected },
      this.hpAt, this.viewAt);
  }

  dispose(preserve = false) {
    window.clearInterval(this.interval);
    this.unsubscribe?.();
    this.network.dispose(preserve);
    this.hud.dispose();
    this.indicator.hidden = true;
    this.projectileView.dispose();
    this.weaponView.dispose();
    this.layer.destroy({ children: true });
    this.art.dispose();
    this.weaponArt.dispose();
  }
}
