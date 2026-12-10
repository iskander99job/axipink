ALTER TABLE duel_invites ADD COLUMN battle_result jsonb;

UPDATE duel_invites
SET battle_result = jsonb_build_object(
      'winnerSlot', CASE battle_snapshot #>> '{snapshot,result,winnerId}'
        WHEN battle_snapshot #>> '{info,players,0,id}' THEN 0
        WHEN battle_snapshot #>> '{info,players,1,id}' THEN 1
      END,
      'rewards', battle_snapshot #> '{snapshot,rewards}'
    ),
    battle_snapshot = NULL,
    resume_after_restart = false
WHERE jsonb_typeof(battle_snapshot #> '{snapshot,result}') = 'object';

ALTER TABLE duel_invites ADD CHECK (battle_result IS NULL OR battle_snapshot IS NULL);
