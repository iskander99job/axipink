import type { Pool, PoolClient } from 'pg';
import type { BattleAttempt } from '../../shared/backend/game-control-types';
import type { DuelResult } from '../../shared/game/network/duel-config';
import type { BattleFinishReason } from './schema/battles';

export async function checkoutDuelClient(pool: Pool) {
  const db = await pool.connect();
  let disconnected = false;
  // pg removes its idle error listener while a client is checked out. A
  // socket error rejects the query and also emits an error on the client.
  const connectionLost = () => { disconnected = true; };
  db.on('error', connectionLost);
  return {
    db,
    release(discard: boolean) {
      db.release(discard || disconnected);
      db.off('error', connectionLost);
    },
  };
}

export async function duelTransaction<T>(pool: Pool, action: (db: PoolClient) => Promise<T>, beforeCommit?: () => void) {
  const { db, release } = await checkoutDuelClient(pool);
  let discard = false;
  let commitSent = false;
  try {
    await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await action(db);
    beforeCommit?.();
    commitSent = true;
    const commit = await db.query('COMMIT');
    if (commit.command !== 'COMMIT') throw Error('Транзакция дуэли не зафиксирована.');
    return result;
  } catch (error) {
    discard = commitSent;
    if (!commitSent) {
      try { await db.query('ROLLBACK'); } catch { discard = true; }
    }
    throw error;
  } finally {
    release(discard);
  }
}

// Start and finish lock the invitation first. Finish then locks the active
// row, and both paths lock the player profiles in UUID order before writes.
export async function lockDuelPlayers(db: PoolClient, ids: readonly string[]) {
  const { rows } = await db.query<{ provider: string; banned: boolean }>(
    'SELECT provider, banned FROM players WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids],
  );
  if (rows.length !== 2) throw Error('Не найдены оба профиля участников дуэли.');
  return rows;
}

export function saveDuelResult(pool: Pool, { id, attemptId, processId }: BattleAttempt,
  reason: Exclude<BattleFinishReason, 'legacy_unknown'>, result: DuelResult,
  canFinish: (() => Promise<boolean>) | 'reconciled', beforeCommit?: () => void) {
  return duelTransaction(pool, async db => {
    await db.query('SELECT battle_id FROM duel_invites WHERE battle_id=$1 FOR UPDATE', [id]);
    const { rows: [active] } = await db.query<{ player_1_id: string; player_2_id: string }>(
      `SELECT player_1_id, player_2_id FROM active_battles
       WHERE battle_id=$1 AND start_attempt_id=$2 AND process_id=$3 FOR UPDATE`, [id, attemptId, processId],
    );
    // Only the same attempt and owner can confirm a retry after the active row is gone.
    const stored = { ...result, start_attempt_id: attemptId, process_id: processId };
    const { rows: [history] } = await db.query<{ matches: boolean }>(
      'SELECT battle_result=$2::jsonb AND finish_reason=$3 AS matches FROM battle_history WHERE battle_id=$1',
      [id, stored, reason],
    );
    if (history) return history.matches ? 'confirmed' : 'different';
    if (!active) return 'missing';

    const players = [active.player_1_id, active.player_2_id] as const;
    const winner = result.winnerSlot === null ? null : players[result.winnerSlot];
    if (winner === undefined) throw Error('Недопустимый слот победителя.');
    const rewards = result.kind ? undefined : result.rewards;
    if (rewards && rewards.length !== 2) throw Error('Не указаны награды для обоих слотов дуэли.');
    await lockDuelPlayers(db, players);
    // Only the reconciliation job can record a loss without a live owner.
    if (canFinish === 'reconciled') {
      if (!result.kind) throw Error('Сверка может записать только техническое прерывание.');
    } else if (!await canFinish()) return 'different';

    const saved = await db.query(`
      INSERT INTO battle_history (battle_id, mode, map_id, player_1_id, player_2_id, started_at,
        winner_id, finish_reason, battle_result)
      SELECT battle_id, mode, map_id, player_1_id, player_2_id, started_at, $2, $3, $4
      FROM active_battles WHERE battle_id=$1`, [id, winner, reason, stored]);
    if (saved.rowCount !== 1) throw Error('Не удалось записать историю дуэли.');
    if (rewards) {
      const [first, second] = rewards;
      const credited = await db.query(`
        UPDATE players p SET xp=p.xp+reward.xp, coins=p.coins+reward.coins
        FROM (VALUES ($1::uuid, $3::int, $4::int), ($2::uuid, $5::int, $6::int)) AS reward(id, xp, coins)
        WHERE p.id=reward.id`, [...players, first.xp, first.coins, second.xp, second.coins]);
      if (credited.rowCount !== 2) throw Error('Не удалось начислить награды обоим участникам.');
    }
    const removed = await db.query(
      'DELETE FROM active_battles WHERE battle_id=$1 AND start_attempt_id=$2 AND process_id=$3', [id, attemptId, processId],
    );
    if (removed.rowCount !== 1) throw Error('Не удалось закрыть активный бой.');
    return 'confirmed';
  }, beforeCommit);
}
