CREATE TABLE weapons (
  weapon_key text PRIMARY KEY,
  base_uses integer CHECK (base_uses = 1),
  max_uses integer,
  extra_use_price_coins integer,
  CHECK (
    (base_uses IS NULL AND max_uses IS NULL AND extra_use_price_coins IS NULL) OR
    (base_uses IS NOT NULL AND max_uses IS NOT NULL AND max_uses > base_uses
      AND extra_use_price_coins IS NOT NULL AND extra_use_price_coins > 0)
  )
);

CREATE TABLE weapon_levels (
  weapon_key text NOT NULL REFERENCES weapons (weapon_key),
  level integer NOT NULL CHECK (level >= 1),
  price_coins integer NOT NULL CHECK (price_coins >= 0),
  min_rank_id integer NOT NULL,
  PRIMARY KEY (weapon_key, level)
);

CREATE TABLE player_weapons (
  player_id uuid NOT NULL REFERENCES players (id) ON DELETE CASCADE,
  weapon_key text NOT NULL,
  level integer NOT NULL,
  extra_uses integer NOT NULL DEFAULT 0 CHECK (extra_uses >= 0),
  PRIMARY KEY (player_id, weapon_key),
  FOREIGN KEY (weapon_key, level) REFERENCES weapon_levels (weapon_key, level)
);

INSERT INTO weapons (weapon_key, base_uses, max_uses, extra_use_price_coins) VALUES
  ('bazooka', NULL, NULL, NULL),
  ('grenade', NULL, NULL, NULL),
  ('teleport_grenade', 1, 5, 1500),
  ('shotgun', NULL, NULL, NULL),
  ('uzi', NULL, NULL, NULL);

INSERT INTO weapon_levels (weapon_key, level, price_coins, min_rank_id) VALUES
  ('bazooka', 1, 0, 1), ('bazooka', 2, 900, 2), ('bazooka', 3, 2200, 4),
  ('grenade', 1, 600, 1), ('grenade', 2, 1300, 3), ('grenade', 3, 2550, 5),
  ('teleport_grenade', 1, 1700, 3),
  ('shotgun', 1, 750, 2), ('shotgun', 2, 1600, 4), ('shotgun', 3, 2950, 6),
  ('uzi', 1, 1100, 3), ('uzi', 2, 2200, 5), ('uzi', 3, 3300, 6);

INSERT INTO player_weapons (player_id, weapon_key, level)
SELECT id, 'bazooka', 1 FROM players
ON CONFLICT (player_id, weapon_key) DO NOTHING;
