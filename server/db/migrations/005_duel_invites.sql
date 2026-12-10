CREATE TABLE duel_invites (
  battle_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id uuid NOT NULL REFERENCES players(id),
  opponent_id uuid REFERENCES players(id) CHECK (opponent_id <> creator_id),
  started_at timestamptz,
  battle_snapshot jsonb,
  battle_result jsonb,
  resume_after_restart boolean NOT NULL DEFAULT false,
  code text NOT NULL UNIQUE CHECK (code ~ '^duel_[0-9a-f]{32}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (battle_result IS NULL OR battle_snapshot IS NULL)
);
CREATE INDEX duel_invites_creator_expiry ON duel_invites (creator_id, expires_at);
