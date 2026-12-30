import type { WeaponId, WeaponLevels } from '../../shared/game/weapons/weapon-types';
import type { DuelArsenal } from '../../shared/game/network/duel-arsenal';
import type { BattleResult } from '../../shared/game/battle/battle-manager';
import type { Player, Fighter } from '../../shared/game/battle/player-manager';
import type { TurnPhase } from '../../shared/game/battle/turn-manager';
import type { CharacterCommand, CharacterController, MovementState } from '../character-controller';
import type { ProjectilePose } from '../projectile-manager';
import type { PresentationCue } from '../presentation-cue';
import type { MapId } from '../../shared/game/maps/maps';

export const inviteExpiredCloseCode = 4100;
export const duelAlreadyOpenCloseCode = 4102;
export const unsupportedWeaponLevelCloseCode = 4103;
export const unconfirmedDuelCloseCode = 4104;
export const unsavedDuelCloseCode = 4105;
export const duelStartUnavailableCloseCode = 4106;
export const snapshotIntervalMs = 50;
// Version 2 also supports explicit invalidation of weapon-asset offers.
export const weaponAssetsVersion = 2;
export const weaponAssetsInvalidated = 'weapon-assets-invalidated';
export const inputSequenceVersion = 1;
export const movementPredictionVersion = 6;
export const movementInputLifetimeTicks = 15;

export type TerrainRevision = number;
export type TerrainHash = string;

export interface TerrainChunk {
  column: number;
  row: number;
  rings: number[][];
}

export interface TerrainUpdate {
  revision: TerrainRevision;
  hash: TerrainHash;
  chunks: TerrainChunk[];
  full: boolean;
}

export interface WeaponAssetOffer extends DuelArsenal {
  version: number;
}

export interface MatchInfo {
  weaponAssetsVersion?: typeof weaponAssetsVersion;
  weaponPreview?: DuelArsenal;
  weaponOffer?: WeaponAssetOffer;
  mapId: MapId;
  slot: number;
  players: readonly Player[];
  fighters: readonly Fighter[];
  fighterMaxHp: readonly number[];
}

export type FighterPose = ReturnType<CharacterController['animationFrame']> & {
  x: number;
  y: number;
  visible: boolean;
  canAim: boolean;
  hp: number;
  teleportSequence?: number;
};

export interface MovementPredictionSeed {
  // The snapshot's activeSlot owns this state and the held input.
  fighter: MovementState;
  heldDirection: CharacterCommand['direction'];
  remainingTicks: number;
}

export interface BattleSnapshot {
  rewards?: readonly import('../../shared/game/network/duel-config').DuelReward[];
  inputSequenceVersion?: typeof inputSequenceVersion;
  inputSessions?: readonly [string | null, string | null];
  lastProcessedInputSeq?: readonly [number, number];
  lastProcessedInputTick?: readonly [number, number];
  movementPredictionVersion?: typeof movementPredictionVersion;
  movementPrediction?: MovementPredictionSeed;
  sequence: number;
  tick: number;
  turn: number;
  pauseMs?: number;
  activeSlot: number;
  phase: TurnPhase;
  remaining: number;
  wind: number;
  result?: BattleResult;
  canMove: boolean;
  canAim: boolean;
  angle: number;
  firingAngle?: number;
  power: number;
  chargeDuration?: number;
  bazookaLevels?: readonly [number, number];
  loadouts?: readonly [WeaponLevels, WeaponLevels];
  teleportStock?: readonly [number, number];
  weaponLocked?: boolean;
  equipLocked?: boolean;
  shotgunShotsRemaining?: number;
  automaticSecondsRemaining?: number;
  activeWeapon?: WeaponId;
  selectedWeapons?: readonly [WeaponId, WeaponId];
  aimAngles?: readonly [number, number];
  fighters: FighterPose[];
  projectiles: ProjectilePose[];
  terrainRevision: TerrainRevision;
  terrainHash: TerrainHash;
  cues: PresentationCue[];
}

export type Control =
  { type: 'move'; direction: CharacterCommand['direction']; jump?: CharacterCommand['jump'] } |
  { type: 'aim' | 'release' | 'fire'; angle: number } |
  { type: 'equip'; weapon: WeaponId } |
  { type: 'charge' | 'cancel' | 'surrender' };

export type InputCommand = Control & { turn: number; characterId: string };

export type SequencedMove = Extract<InputCommand, { type: 'move' }> & {
  inputSession: string;
  inputSeq: number;
};
