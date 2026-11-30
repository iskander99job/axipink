import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import type { SolidChunk } from '../../src/terrain-state';
import { encodeChunk } from '../../src/network/terrain-sync';
import type { TerrainChunk } from '../../src/network/protocol';
import { databaseErrorCode } from './database';

export type FinishReason = 'knockout' | 'draw' | 'surrender' | 'disconnect' | 'both_disconnected';

export interface Checkpoint {
  battleId: string;
  matchType: 'random' | 'private';
  createdAt: Date;
  revision: number;
  turnNumber: number;
  activePlayer: number | null;
  participants: readonly [string, string];
  finishedAt?: Date;
  winner: number | null;
  finishReason?: FinishReason;
  terrain: { revision: number; hash: string; chunkSize: number; columns: number; rows: number; chunks: SolidChunk[] };
  state: object;
}

const writeCheckpoint = `
  WITH saved AS (
    INSERT INTO network_battles (
      battle_id, match_type, status, created_at, finished_at, turn_number,
      active_player, winner, finish_reason, state_version, checkpoint_revision, state
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10, $11::jsonb)
    ON CONFLICT (battle_id) DO UPDATE SET
      status = EXCLUDED.status, updated_at = clock_timestamp(), finished_at = EXCLUDED.finished_at,
      turn_number = EXCLUDED.turn_number, active_player = EXCLUDED.active_player,
      winner = EXCLUDED.winner, finish_reason = EXCLUDED.finish_reason, state_version = EXCLUDED.state_version,
      checkpoint_revision = EXCLUDED.checkpoint_revision, state = EXCLUDED.state
    WHERE network_battles.checkpoint_revision < EXCLUDED.checkpoint_revision
      AND network_battles.status <> 'finished'
    RETURNING battle_id
  )
  INSERT INTO network_battle_participants (battle_id, slot, participant_id)
  SELECT battle_id, (entry.ordinality - 1)::smallint, entry.participant_id
  FROM saved CROSS JOIN unnest($12::uuid[]) WITH ORDINALITY AS entry(participant_id, ordinality)
  ON CONFLICT (battle_id, slot) DO NOTHING
`;

const queueLimit = 256;
const retryDelays = [250, 750];
const shutdownMs = 10_000;
const transientCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
  'CONNECT_TIMEOUT', 'CONNECTION_LOST', 'QUERY_TIMEOUT', '53300', '55P03', '57014', '57P01', '57P02', '57P03',
  '40001', '40P01',
]);

export class CheckpointStore {
  private readonly queue: Checkpoint[] = [];
  private readonly encodedRings = new WeakMap<SolidChunk['remaining'], TerrainChunk['rings']>();
  private readonly abort = new AbortController();
  private worker?: Promise<void>;
  private closing = false;

  constructor(private readonly pool: Pool) {}

  stopAccepting() { this.closing = true; }

  enqueue(checkpoint: Checkpoint) {
    if (this.closing) return;
    if (this.queue.length === queueLimit) {
      // Prefer a newer snapshot of the same battle, then make room for a start or final result.
      const superseded = this.queue.findIndex((entry) => entry.battleId === checkpoint.battleId &&
        entry.revision > 1 && !entry.finishedAt);
      const replace = superseded >= 0 ? superseded :
        checkpoint.revision === 1 || checkpoint.finishedAt
          ? this.queue.findIndex((entry) => entry.revision > 1 && !entry.finishedAt)
          : -1;
      if (replace < 0) {
        this.log(checkpoint, 'Очередь заполнена, снимок пропущен');
        return;
      }
      const [removed] = this.queue.splice(replace, 1);
      this.log(removed, 'Очередь заполнена, снимок вытеснен');
    }
    this.queue.push(checkpoint);
    this.worker ??= new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
      try {
        while (this.queue.length && !this.abort.signal.aborted) {
          const next = this.queue.shift()!;
          await this.save(next);
        }
      } finally {
        this.worker = undefined;
      }
    });
  }

  private serialize({ terrain, state }: Checkpoint) {
    const chunks = terrain.chunks.map((chunk) => {
      let rings = this.encodedRings.get(chunk.remaining);
      if (!rings) {
        rings = encodeChunk(chunk).rings;
        this.encodedRings.set(chunk.remaining, rings);
      }
      return { column: chunk.column, row: chunk.row, rings };
    });
    return JSON.stringify({ ...state, terrain: { ...terrain, chunks } });
  }

  private async save(checkpoint: Checkpoint) {
    let json: string;
    try {
      json = this.serialize(checkpoint);
    } catch {
      this.log(checkpoint, 'Ошибка сериализации');
      return;
    }
    for (let attempt = 0; !this.abort.signal.aborted; attempt++) {
      try {
        await this.pool.query(writeCheckpoint, [
          checkpoint.battleId, checkpoint.matchType, checkpoint.finishedAt ? 'finished' : 'active',
          checkpoint.createdAt, checkpoint.finishedAt ?? null, checkpoint.turnNumber, checkpoint.activePlayer,
          checkpoint.winner, checkpoint.finishReason ?? null, checkpoint.revision, json, checkpoint.participants,
        ]);
        return;
      } catch (error) {
        const code = databaseErrorCode(error);
        const retry = attempt < retryDelays.length && (transientCodes.has(code) || /^08[A-Z0-9]{3}$/.test(code));
        this.log(checkpoint, retry && !this.abort.signal.aborted
          ? `Ошибка PostgreSQL (${code}), повтор ${attempt + 1}`
          : `Ошибка PostgreSQL (${code}), снимок не подтверждён`);
        if (!retry || this.abort.signal.aborted) return;
        try {
          await delay(retryDelays[attempt], undefined, { signal: this.abort.signal });
        } catch {
          this.log(checkpoint, 'Повтор отменён при остановке, снимок не подтверждён');
          return;
        }
      }
    }
  }

  async shutdown() {
    this.stopAccepting();
    const timer = setTimeout(() => {
      this.abort.abort();
      for (const checkpoint of this.queue.splice(0)) this.log(checkpoint, 'Истёк срок записи при остановке');
    }, shutdownMs);
    try {
      await this.worker;
    } finally {
      clearTimeout(timer);
      await this.pool.end();
    }
  }

  private log(checkpoint: Checkpoint, message: string) {
    console.error(`[postgres] ${message}. Бой ${checkpoint.battleId}, ревизия ${checkpoint.revision}.`);
  }
}
