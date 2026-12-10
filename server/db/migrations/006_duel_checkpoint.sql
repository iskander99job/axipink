ALTER TABLE duel_invites RENAME COLUMN first_turn TO battle_snapshot;
ALTER TABLE duel_invites ADD COLUMN resume_after_restart boolean NOT NULL DEFAULT false;
