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
  ('teleport_grenade', 1, 5, 100),
  ('shotgun', NULL, NULL, NULL),
  ('uzi_neo_sport', NULL, NULL, NULL);

INSERT INTO weapon_levels (weapon_key, level, price_coins, min_rank_id) VALUES
  ('bazooka', 1, 0, 1), ('bazooka', 2, 120, 2), ('bazooka', 3, 300, 4),
  ('grenade', 1, 60, 2), ('grenade', 2, 150, 3), ('grenade', 3, 350, 4),
  ('teleport_grenade', 1, 450, 3),
  ('shotgun', 1, 95, 2), ('shotgun', 2, 185, 3), ('shotgun', 3, 380, 4),
  ('uzi_neo_sport', 1, 110, 2), ('uzi_neo_sport', 2, 235, 3), ('uzi_neo_sport', 3, 420, 4);

INSERT INTO player_weapons (player_id, weapon_key, level)
SELECT id, 'bazooka', 1 FROM players
ON CONFLICT (player_id, weapon_key) DO NOTHING;
