import type { WeaponLoadout } from '../weapon-controller';
import type { BattleResult } from '../battle/battle-manager';
import type { Player, Fighter } from '../battle/player-manager';
import type { TurnPhase } from '../battle/turn-manager';
import type { CharacterCommand, CharacterController } from '../character-controller';
import type { ProjectilePose } from '../projectile-manager';
import type { PresentationCue } from '../presentation-cue';

export const duelRoom = 'lan-duel';
export const inviteRoom = 'lan-invite';
export const inviteParam = 'invite';
export const recoveryKeyParam = 'seat';
export const inviteLifetimeMs = 10 * 60 * 1000;
export const inviteIdPattern = /^invite-([0-9]{13})-[a-f0-9]{32}$/;
export const lanResumeKey = 'wormix.lan.reconnection';
export const lanPort = 2567;
export const snapshotIntervalMs = 50;
export const reconnectSeconds = 60;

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

export interface MatchInfo {
  slot: number;
  players: readonly Player[];
  fighters: readonly Fighter[];
  maxHp: number;
}

export type FighterPose = ReturnType<CharacterController['animationFrame']> & {
  x: number;
  y: number;
  visible: boolean;
  canAim: boolean;
  hp: number;
  teleportRevision: number;
};

export interface BattleSnapshot {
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
  power: number;
  charging: boolean;
  tool?: { angle: number; elapsed: number };
  loadouts: WeaponLoadout[];
  fighters: FighterPose[];
  projectiles: ProjectilePose[];
  terrainRevision: TerrainRevision;
  terrainHash: TerrainHash;
  cues: PresentationCue[];
}

export type Control =
  { type: 'move'; direction: CharacterCommand['direction']; jump?: CharacterCommand['jump'] } |
  { type: 'aim' | 'release' | 'fire'; angle: number } |
  { type: 'equip'; weapon: string } |
  { type: 'charge' | 'cancel' | 'surrender' };

export type InputCommand = Control & { turn: number; characterId: string };
