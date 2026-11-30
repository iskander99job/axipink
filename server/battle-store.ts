import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import type { CharacterController } from '../src/character-controller';
import type { BattleResult } from '../src/battle/battle-manager';
import type { Fighter, Player } from '../src/battle/player-manager';
import type { TerrainUpdate } from '../src/network/protocol';
import type { WeaponLoadout } from '../src/weapon-controller';

const formatVersion = 1;

export interface BattleCheckpoint {
  battleId: string;
  revision: number;
  turnNumber: number;
  players: readonly Player[];
  fighters: readonly Fighter[];
  actors: {
    x: number; y: number; facing: -1 | 1; hp: number; loadout: WeaponLoadout;
    motion: ReturnType<CharacterController['checkpointMotion']>;
  }[];
  terrain: TerrainUpdate;
  activePlayerId?: string;
  wind: number;
  angle: number;
  result?: BattleResult;
}

export class BattleStore {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
    this.pool.on('error', (error) => console.error('Ошибка пула PostgreSQL:', error.message));
  }

  async migrate() {
    const directory = new URL('./migrations/', import.meta.url);
    const files = (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(20261130, 1)');
      await client.query('CREATE TABLE IF NOT EXISTS wormix_migrations (name text PRIMARY KEY)');
      const applied = await client.query<{ name: string }>('SELECT name FROM wormix_migrations');
      const names = new Set(applied.rows.map(({ name }) => name));
      for (const name of files) {
        if (names.has(name)) continue;
        await client.query(await readFile(new URL(name, directory), 'utf8'));
        await client.query('INSERT INTO wormix_migrations (name) VALUES ($1)', [name]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async save(roomId: string, state: BattleCheckpoint, measure?: (name: string, ms: number) => void) {
    const payload = measure ? {
      toPostgres() {
        const jsonStart = performance.now();
        try {
          return JSON.stringify(state);
        } finally {
          measure('pgJsonMs', performance.now() - jsonStart);
        }
      },
    } : state;
    const start = measure && performance.now();
    try {
      const result = await this.pool.query(
        `INSERT INTO battle_checkpoints (battle_id, room_id, format_version, revision, turn_number, state)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (battle_id) DO UPDATE SET format_version = EXCLUDED.format_version,
           revision = EXCLUDED.revision, turn_number = EXCLUDED.turn_number, state = EXCLUDED.state,
           updated_at = now()
         WHERE battle_checkpoints.room_id = EXCLUDED.room_id
           AND battle_checkpoints.revision <= EXCLUDED.revision`,
        [state.battleId, roomId, formatVersion, state.revision, state.turnNumber, payload],
      );
      return result.rowCount === 1;
    } finally {
      if (start !== undefined) measure?.('pgPoolAndQueryMs', performance.now() - start);
    }
  }

  async recover(battleId: string, createRoom: (state: BattleCheckpoint, previousRoomId: string) => Promise<string>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [row] } = await client.query<{
        room_id: string; format_version: number; state: BattleCheckpoint;
      }>('SELECT room_id, format_version, state FROM battle_checkpoints WHERE battle_id = $1 FOR UPDATE', [battleId]);
      if (!row) throw Error('Сохранение боя не найдено.');
      if (row.format_version !== formatVersion) throw Error('Версия сохранения боя не поддерживается.');
      const roomId = await createRoom(row.state, row.room_id);
      await client.query('UPDATE battle_checkpoints SET room_id = $2 WHERE battle_id = $1', [battleId, roomId]);
      await client.query('COMMIT');
      return roomId;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  close() { return this.pool.end(); }
}
