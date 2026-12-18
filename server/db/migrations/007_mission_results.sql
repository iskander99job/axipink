CREATE TABLE mission_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id uuid NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  difficulty text NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
  started_at timestamptz NOT NULL DEFAULT now(),
  outcome text CHECK (outcome IN ('win', 'loss', 'draw')),
  reward_xp integer NOT NULL CHECK (reward_xp >= 0),
  reward_coins integer NOT NULL CHECK (reward_coins >= 0)
);
