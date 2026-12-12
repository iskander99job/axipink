import { Container } from 'pixi.js';
import { BattleHud } from '../battle-hud';
import { CharacterAnimator } from '../character-animator';
import { loadCharacterArt } from '../character-renderer';
import type { CharacterArt } from '../character-renderer';
import type { CharacterCommand, CharacterController } from '../character-controller';
import type { DestructibleTerrain } from '../destructible-terrain';
import type { EmitCue } from '../presentation-cue';
import { ProjectileView } from '../projectile-view';
import { loadWeaponArt } from '../weapon-art';
import type { WeaponArt } from '../weapon-art';
import type { WeaponInputPort } from '../weapon-input';
import { WeaponView } from '../weapon-view';
import { weapons } from '../weapon-config';
import type { WeaponConfig } from '../weapon-config';
import { OnlineNotice } from '../ui/notifications/online-notice';
import type { LanClient } from './lan-client';
import { snapshotIntervalMs } from './protocol';
import type { FighterPose } from './protocol';

const inputHeartbeatMs = 50;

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

  render(from: FighterPose, to: FighterPose, alpha: number, delta: number) {
    const pose = alpha < 1 ? from : to;
    const x = mix(from.x, to.x, alpha), y = mix(from.y, to.y, alpha);
    const flipProgress = from.flipProgress !== undefined && to.flipProgress !== undefined
      ? mix(from.flipProgress, to.flipProgress, alpha) : pose.flipProgress;
    this.place(x, y, pose, pose.visible, pose.canAim, flipProgress, delta);
  }

  renderPrediction(prediction: NonNullable<LanClient['predictedPose']>, canAim: boolean, delta: number) {
    const { position, pose } = prediction;
    this.place(position.x, position.y, pose, true, canAim, pose.flipProgress, delta);
  }

  private place(x: number, y: number, pose: ReturnType<CharacterController['movementPose']>,
    visible: boolean, canAim: boolean, flipProgress: number | undefined, delta: number) {
    const walkDistance = this.view.visible && pose.walking ? Math.abs(x - this.view.x) : 0;
    this.view.visible = visible;
    this.view.position.set(x, y);
    this.facing = pose.facing;
    this.canAim = canAim;
    if (!visible) return;
    this.animator.update(delta, { ...pose, walkDistance, flipProgress });
  }
}

export class RemoteBattle implements WeaponInputPort {
  private readonly layer = new Container({ label: 'network-fighters', eventMode: 'none' });
  private readonly fighters: RemoteFighter[];
  private readonly projectileView: ProjectileView;
  private readonly weaponView: WeaponView;
  private readonly hud: BattleHud;
  private readonly notice = new OnlineNotice();
  private readonly indicator = document.querySelector<HTMLOutputElement>('#terrain-sync')!;
  private readonly hpAt = (slot: number) => this.network.latest?.fighters[slot].hp ?? this.network.info.maxHp;
  private readonly viewAt = (slot: number) => this.fighters[slot]?.view;
  private lastHp: number[];
  private interval?: number;
  private inputHeartbeat?: number;
  private direction: CharacterCommand['direction'] = 0;
  private movementTurn?: number;
  private clearMovement?: () => void;
  private unsubscribe?: () => void;
  private desiredAngle = 0;
  private desiredTurn = -1;
  private aimChanged = false;
  private resultAnnounced = false;

  private constructor(private readonly network: LanClient, world: Container, private readonly emit: EmitCue,
    private readonly art: CharacterArt, private readonly weaponArt: WeaponArt) {
    const { players, fighters, slot, maxHp } = network.info;
    world.addChild(this.layer);
    this.fighters = fighters.map((_, index) => new RemoteFighter(art, index, this.layer));
    this.projectileView = new ProjectileView(this.layer, weaponArt, emit);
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

  get finished() { return this.network.disconnected || !!this.network.latest?.result; }
  get localFacing() { return this.fighters[this.network.info.slot].facing; }
  get retreating() { return this.network.latest?.phase === 'RETREAT'; }
  private get localTurn() { return this.network.latest?.activeSlot === this.network.info.slot; }
  get canMove() { return !this.finished && !this.network.paused && this.localTurn && this.hud.inputOpen && !!this.network.latest?.canMove; }
  get canControl() { return !this.finished && !this.network.paused && this.localTurn && this.hud.inputOpen && !!this.network.latest?.canAim; }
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

  startCharge() { return this.canAim && this.network.send({ type: 'charge' }); }
  release() {
    if (this.canAim) this.network.send({ type: 'release', angle: this.angle });
  }
  cancel() {
    this.aimChanged = false;
    if (this.localTurn) this.network.send({ type: 'cancel' });
  }

  private stopInput() {
    this.clearMovement?.();
    this.cancel();
  }

  updateMovement({ direction, jump }: CharacterCommand) {
    if (direction === 0 && !jump) {
      this.stopMovement();
      return;
    }
    if (!this.canMove || document.hidden || (direction === this.direction && !jump)) return;
    if (!this.network.send({ type: 'move', direction, jump })) {
      this.clearMovement?.();
      return;
    }
    if (direction === this.direction) return;

    window.clearInterval(this.inputHeartbeat);
    this.direction = direction;
    if (direction === 0) return;
    this.movementTurn = this.network.latest?.turn;
    this.inputHeartbeat = window.setInterval(() => {
      if (!this.canMove || document.hidden || !this.network.send({ type: 'move', direction: this.direction })) {
        this.clearMovement?.();
      }
    }, inputHeartbeatMs);
  }

  private stopMovement() {
    if (this.direction === 0) return;
    window.clearInterval(this.inputHeartbeat);
    this.direction = 0;
    if (this.localTurn && this.movementTurn === this.network.latest?.turn) {
      this.network.send({ type: 'move', direction: 0 });
    }
  }

  bindInput(clearMovement: () => void, cancelWeapon: () => void) {
    this.clearMovement = clearMovement;
    let turn = this.network.latest?.turn;
    let paused = this.network.paused;
    let canMove = this.canMove;
    this.unsubscribe = this.network.onChange(() => {
      const nextCanMove = this.canMove;
      if (turn !== this.network.latest?.turn || paused !== this.network.paused) {
        turn = this.network.latest?.turn;
        paused = this.network.paused;
        this.desiredTurn = -1;
        this.aimChanged = false;
        clearMovement();
        cancelWeapon();
      } else if (canMove && !nextCanMove) {
        clearMovement();
      }
      canMove = nextCanMove;
    });
    this.interval = window.setInterval(() => {
      if (this.aimChanged && this.canAim && this.desiredTurn === this.network.latest?.turn) {
        this.network.send({ type: 'aim', angle: this.angle });
      }
      this.aimChanged = false;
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
    for (const cue of this.network.drainCues()) {
      if (cue.type === 'rocket-trail') continue;
      if (cue.type === 'rocket-shot') this.fighters[latest.activeSlot]?.renderer.playRecoil(weapons.bazooka.held);
      this.emit(cue);
    }
    const equipped = shown.phase === 'PLAYER_CONTROL' && !this.finished ? weapons.bazooka : undefined;
    const angle = shown.activeSlot === this.network.info.slot && shown.turn === latest.turn ? this.angle : shown.angle;
    this.weaponView.mount(actor, equipped, angle);
    const localSlot = this.network.info.slot;
    const prediction = this.network.predictedPose;
    this.fighters.forEach((fighter, slot) => {
      if (slot === localSlot && prediction) fighter.renderPrediction(prediction, latest.fighters[slot].canAim, delta);
      else fighter.render(from.fighters[slot], to.fighters[slot], alpha, delta);
    });
    const power = from.turn === to.turn && from.activeSlot === to.activeSlot && to.power >= from.power
      ? mix(from.power, to.power, alpha) : shown.power;
    this.weaponView.render(equipped, angle, this.network.paused ? 0 : power);

    const end = new Map(to.projectiles.map((pose) => [pose.id, pose]));
    this.projectileView.render(shown.projectiles.map((pose) => {
      const next = end.get(pose.id);
      if (!next || alpha === 1) return pose;
      const difference = next.angle - pose.angle;
      return { ...pose, x: mix(pose.x, next.x, alpha), y: mix(pose.y, next.y, alpha),
        angle: pose.angle + Math.atan2(Math.sin(difference), Math.cos(difference)) * alpha };
    }), this.network.paused ? 0 : delta);

    const text = this.network.terrainIndicator;
    if (this.indicator.textContent !== text) this.indicator.textContent = text;
    if (latest.result && !this.resultAnnounced && 'winnerId' in latest.result) {
      this.resultAnnounced = true;
      this.emit({ type: latest.result.winnerId === this.network.info.players[this.network.info.slot].id ? 'victory' : 'defeat' });
    }
    const focus = prediction ? this.fighters[localSlot] : actor;
    return (!this.retreating && this.projectileView.followTarget) || focus?.view || this.fighters[localSlot].view;
  }

  renderHud(now: number, shake: { x: number; y: number }) {
    const state = this.network.latest;
    if (!state) return;
    this.fighters.forEach(({ view }, slot) => {
      const hp = this.hpAt(slot);
      if (hp < this.lastHp[slot]) this.hud.damage(this.lastHp[slot] - hp, view.x, view.y);
      this.lastHp[slot] = hp;
    });
    const pauseMessage = this.network.reconnecting ? 'Переподключение к бою…' :
      this.network.paused ? `Соперник отключился. ${this.network.pauseStatus ?? 'Ждём переподключения'}` : undefined;
    this.notice.update(pauseMessage, this.finished, now);
    const playerId = this.network.info.players[state.activeSlot]?.id;
    this.hud.render(now, shake, { ...state, playerId,
      pauseStatus: this.network.pauseStatus, disconnected: !state.result && this.network.disconnected },
      this.hpAt, this.viewAt);
  }

  dispose(preserve = false) {
    this.clearMovement?.();
    window.clearInterval(this.inputHeartbeat);
    window.clearInterval(this.interval);
    this.unsubscribe?.();
    this.network.dispose(preserve);
    this.hud.dispose();
    this.notice.dispose();
    this.indicator.hidden = true;
    this.projectileView.dispose();
    this.weaponView.dispose();
    this.layer.destroy({ children: true });
    this.art.dispose();
    this.weaponArt.dispose();
  }
}
