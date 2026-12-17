CREATE TABLE fighters (
  fighter_key text PRIMARY KEY,
  name text NOT NULL,
  price_coins integer NOT NULL CHECK (price_coins >= 0),
  min_rank_id integer NOT NULL REFERENCES ranks (id)
);

CREATE TABLE fighter_skins (
  fighter_key text NOT NULL REFERENCES fighters (fighter_key),
  number integer NOT NULL CHECK (number > 0),
  name text NOT NULL,
  price_coins integer NOT NULL CHECK (price_coins >= 0),
  min_rank_id integer NOT NULL REFERENCES ranks (id),
  PRIMARY KEY (fighter_key, number),
  CHECK (number <> 1 OR (price_coins = 0 AND min_rank_id = 1))
);

CREATE TABLE player_fighters (
  player_id uuid NOT NULL REFERENCES players (id) ON DELETE CASCADE,
  fighter_key text NOT NULL,
  selected_skin integer NOT NULL DEFAULT 1,
  selected_extra_skin integer GENERATED ALWAYS AS (NULLIF(selected_skin, 1)) STORED,
  PRIMARY KEY (player_id, fighter_key),
  FOREIGN KEY (fighter_key, selected_skin) REFERENCES fighter_skins (fighter_key, number)
);

CREATE TABLE player_fighter_skins (
  player_id uuid NOT NULL,
  fighter_key text NOT NULL,
  number integer NOT NULL CHECK (number > 1),
  PRIMARY KEY (player_id, fighter_key, number),
  FOREIGN KEY (player_id, fighter_key) REFERENCES player_fighters (player_id, fighter_key) ON DELETE CASCADE,
  FOREIGN KEY (fighter_key, number) REFERENCES fighter_skins (fighter_key, number)
);

ALTER TABLE player_fighters ADD FOREIGN KEY (player_id, fighter_key, selected_extra_skin)
  REFERENCES player_fighter_skins (player_id, fighter_key, number) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE players ADD COLUMN selected_fighter_key text NOT NULL DEFAULT 'bear';
ALTER TABLE players ADD FOREIGN KEY (id, selected_fighter_key)
  REFERENCES player_fighters (player_id, fighter_key) DEFERRABLE INITIALLY DEFERRED;

INSERT INTO fighters VALUES ('bear', 'Лучник', 0, 1);
INSERT INTO fighter_skins VALUES
  ('bear', 1, 'Бурый', 0, 1),
  ('bear', 2, 'Северный', 120, 2),
  ('bear', 3, 'Лесной дух', 300, 3),
  ('bear', 4, 'Демон', 450, 4);
