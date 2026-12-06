CREATE TABLE weapons (
  weapon_key text NOT NULL,
  level integer NOT NULL CHECK (level >= 1),
  price_coins integer NOT NULL CHECK (price_coins >= 0),
  PRIMARY KEY (weapon_key, level)
);

CREATE TABLE player_weapons (
  player_id uuid NOT NULL REFERENCES players (id) ON DELETE CASCADE,
  weapon_key text NOT NULL,
  level integer NOT NULL,
  PRIMARY KEY (player_id, weapon_key),
  FOREIGN KEY (weapon_key, level) REFERENCES weapons (weapon_key, level)
);

INSERT INTO weapons (weapon_key, level, price_coins) VALUES
  ('bazooka', 1, 0), ('bazooka', 2, 120), ('bazooka', 3, 300),
  ('grenade', 1, 60), ('grenade', 2, 150), ('grenade', 3, 350),
  ('teleport_grenade', 1, 90), ('teleport_grenade', 2, 200), ('teleport_grenade', 3, 450);

INSERT INTO player_weapons (player_id, weapon_key, level)
SELECT id, 'bazooka', 1 FROM players
ON CONFLICT (player_id, weapon_key) DO NOTHING;
