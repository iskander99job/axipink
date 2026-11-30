CREATE TABLE network_battles (
  battle_id uuid PRIMARY KEY,
  match_type text NOT NULL CHECK (match_type IN ('random', 'private')),
  status text NOT NULL CHECK (status IN ('active', 'finished')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  turn_number integer NOT NULL CHECK (turn_number >= 0),
  active_player smallint CHECK (active_player IN (0, 1)),
  winner smallint CHECK (winner IN (0, 1)),
  finish_reason text CHECK (finish_reason IN ('knockout', 'draw', 'surrender', 'disconnect', 'both_disconnected')),
  state_version integer NOT NULL CHECK (state_version > 0),
  checkpoint_revision integer NOT NULL CHECK (checkpoint_revision > 0),
  state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  CHECK (
    (status = 'active' AND finished_at IS NULL AND winner IS NULL AND finish_reason IS NULL) OR
    (status = 'finished' AND finished_at IS NOT NULL AND finish_reason IS NOT NULL AND
      (winner IS NULL) = (finish_reason IN ('draw', 'both_disconnected')))
  )
);

CREATE TABLE network_battle_participants (
  battle_id uuid NOT NULL REFERENCES network_battles (battle_id) ON DELETE CASCADE,
  slot smallint NOT NULL CHECK (slot IN (0, 1)),
  participant_id uuid NOT NULL,
  PRIMARY KEY (battle_id, slot),
  UNIQUE (battle_id, participant_id)
);
