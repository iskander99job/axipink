ALTER TABLE duel_invites ADD COLUMN opponent_id uuid REFERENCES players(id);
ALTER TABLE duel_invites ADD CHECK (opponent_id <> creator_id);

-- Only the MAX account that opened the invitation may answer its buttons.
CREATE TABLE max_duel_offers (
  token uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  battle_id uuid NOT NULL REFERENCES duel_invites(battle_id) ON DELETE CASCADE,
  max_user_id text NOT NULL,
  UNIQUE (battle_id, max_user_id)
);

CREATE TABLE max_bot_messages (
  event_key text PRIMARY KEY,
  recipient text NOT NULL,
  body jsonb NOT NULL,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  sent boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX max_bot_pending ON max_bot_messages(next_attempt) WHERE NOT sent;
