-- The Drizzle node-postgres migrator runs these statements in one transaction.
LOCK TABLE "duel_invites" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TABLE "active_battles" (
	"battle_id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"map_id" text NOT NULL,
	"player_1_id" uuid NOT NULL,
	"player_2_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "active_battles_mode_check" CHECK ("active_battles"."mode" = 'friend'),
	CONSTRAINT "active_battles_distinct_players" CHECK ("active_battles"."player_1_id" <> "active_battles"."player_2_id")
);
--> statement-breakpoint
CREATE TABLE "battle_history" (
	"battle_id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"map_id" text NOT NULL,
	"player_1_id" uuid NOT NULL,
	"player_2_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"winner_id" uuid,
	"finish_reason" text NOT NULL,
	"battle_result" jsonb NOT NULL,
	"finished_at" timestamp with time zone DEFAULT clock_timestamp(),
	CONSTRAINT "battle_history_mode_check" CHECK ("battle_history"."mode" = 'friend'),
	CONSTRAINT "battle_history_distinct_players" CHECK ("battle_history"."player_1_id" <> "battle_history"."player_2_id"),
	CONSTRAINT "battle_history_winner_check" CHECK ("battle_history"."winner_id" IN ("battle_history"."player_1_id", "battle_history"."player_2_id")),
	CONSTRAINT "battle_history_reason_check" CHECK ("battle_history"."finish_reason" IN (
    'victory', 'draw', 'surrender', 'reconnect_timeout', 'both_reconnect_timeout', 'technical_interruption', 'legacy_unknown'
  ))
);
--> statement-breakpoint
ALTER TABLE "active_battles" ADD CONSTRAINT "active_battles_battle_id_duel_invites_battle_id_fk" FOREIGN KEY ("battle_id") REFERENCES "public"."duel_invites"("battle_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "active_battles" ADD CONSTRAINT "active_battles_player_1_id_players_id_fk" FOREIGN KEY ("player_1_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "active_battles" ADD CONSTRAINT "active_battles_player_2_id_players_id_fk" FOREIGN KEY ("player_2_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "battle_history" ADD CONSTRAINT "battle_history_battle_id_duel_invites_battle_id_fk" FOREIGN KEY ("battle_id") REFERENCES "public"."duel_invites"("battle_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "battle_history" ADD CONSTRAINT "battle_history_player_1_id_players_id_fk" FOREIGN KEY ("player_1_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "battle_history" ADD CONSTRAINT "battle_history_player_2_id_players_id_fk" FOREIGN KEY ("player_2_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM duel_invites WHERE battle_result IS NOT NULL AND started_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Creator Duel migration: a saved result has no start time';
  END IF;

  IF EXISTS (
    SELECT 1 FROM duel_invites WHERE started_at IS NOT NULL AND opponent_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Creator Duel migration: a started battle has no opponent';
  END IF;

  IF EXISTS (
    SELECT 1 FROM duel_invites WHERE battle_result IS NOT NULL AND (
      jsonb_typeof(battle_result) <> 'object'
      OR (battle_result->'winnerSlot' IN ('0'::jsonb, '1'::jsonb, 'null'::jsonb)) IS NOT TRUE
      OR (battle_result ? 'kind' AND (
        battle_result->'kind' <> '"technical_interruption"'::jsonb
        OR battle_result->'winnerSlot' <> 'null'::jsonb
      ))
    )
  ) THEN
    RAISE EXCEPTION 'Creator Duel migration: invalid result kind or winner slot';
  END IF;

  IF EXISTS (
    SELECT participant.player_id
    FROM duel_invites i
    CROSS JOIN LATERAL (VALUES (i.creator_id), (i.opponent_id)) AS participant(player_id)
    WHERE i.started_at IS NOT NULL AND i.battle_result IS NULL
    GROUP BY participant.player_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Creator Duel migration: player belongs to several active battles';
  END IF;
END;
$$;
--> statement-breakpoint
INSERT INTO active_battles (battle_id, mode, map_id, player_1_id, player_2_id, started_at)
SELECT battle_id, 'friend', map_id, creator_id, opponent_id, started_at
FROM duel_invites WHERE started_at IS NOT NULL AND battle_result IS NULL;
--> statement-breakpoint
INSERT INTO battle_history (battle_id, mode, map_id, player_1_id, player_2_id, started_at,
  winner_id, finish_reason, battle_result, finished_at)
SELECT battle_id, 'friend', map_id, creator_id, opponent_id, started_at,
  CASE battle_result->'winnerSlot' WHEN '0'::jsonb THEN creator_id WHEN '1'::jsonb THEN opponent_id END,
  CASE battle_result->>'kind' WHEN 'technical_interruption' THEN 'technical_interruption' ELSE 'legacy_unknown' END,
  battle_result, NULL
FROM duel_invites WHERE battle_result IS NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  -- With unique battle IDs, equal counts plus exact matches cover both directions.
  IF (SELECT count(*) FROM active_battles) <> (
    SELECT count(*) FROM duel_invites WHERE started_at IS NOT NULL AND battle_result IS NULL
  ) OR EXISTS (
    SELECT 1 FROM duel_invites i LEFT JOIN active_battles a USING (battle_id)
    WHERE i.started_at IS NOT NULL AND i.battle_result IS NULL
      AND ROW(a.mode, a.map_id, a.player_1_id, a.player_2_id, a.started_at)
        IS DISTINCT FROM ROW('friend'::text, i.map_id, i.creator_id, i.opponent_id, i.started_at)
  ) THEN
    RAISE EXCEPTION 'Creator Duel migration: active battle data does not match invitations';
  END IF;

  IF (SELECT count(*) FROM battle_history) <> (
    SELECT count(*) FROM duel_invites WHERE battle_result IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM duel_invites i LEFT JOIN battle_history h USING (battle_id)
    WHERE i.battle_result IS NOT NULL
      AND ROW(h.mode, h.map_id, h.player_1_id, h.player_2_id, h.started_at, h.battle_result,
        h.winner_id, h.finish_reason, h.finished_at) IS DISTINCT FROM
        ROW('friend'::text, i.map_id, i.creator_id, i.opponent_id, i.started_at, i.battle_result,
          CASE i.battle_result->'winnerSlot' WHEN '0'::jsonb THEN i.creator_id WHEN '1'::jsonb THEN i.opponent_id END,
          CASE i.battle_result->>'kind' WHEN 'technical_interruption' THEN 'technical_interruption' ELSE 'legacy_unknown' END,
          NULL::timestamptz)
  ) THEN
    RAISE EXCEPTION 'Creator Duel migration: battle history does not match invitations';
  END IF;
END;
$$;
--> statement-breakpoint
ALTER TABLE "duel_invites" DROP COLUMN "started_at";
--> statement-breakpoint
ALTER TABLE "duel_invites" DROP COLUMN "battle_result";
