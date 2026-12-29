import { sql } from 'drizzle-orm';
import type { Database } from './drizzle-client';

export async function assertPlayerSelection(db: Pick<Database, 'execute'>, id: string) {
  const { rows: [selection] } = await db.execute<{ complete: boolean }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM player_fighters WHERE player_id = ${id} AND is_selected)
      AND NOT EXISTS (
        SELECT 1 FROM player_fighters f WHERE f.player_id = ${id} AND NOT EXISTS (
          SELECT 1 FROM player_fighter_skins s
          WHERE s.player_id = f.player_id AND s.fighter_key = f.fighter_key AND s.is_selected
        )
      ) AS complete
  `);
  if (!selection.complete) throw new Error('У игрока отсутствует активная раса или выбранный скин.');
}
