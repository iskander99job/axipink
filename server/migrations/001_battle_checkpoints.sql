CREATE TABLE battle_checkpoints (
  battle_id uuid PRIMARY KEY,
  room_id text NOT NULL,
  format_version integer NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  turn_number integer NOT NULL CHECK (turn_number > 0),
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
