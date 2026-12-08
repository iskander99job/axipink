CREATE TABLE players
(
    id               uuid PRIMARY KEY     DEFAULT gen_random_uuid(),
    provider         text        NOT NULL,
    provider_user_id text        NOT NULL,
    nickname         text        NOT NULL,
    avatar_url       text,
    xp               integer     NOT NULL DEFAULT 0 CHECK (xp >= 0),
    coins            integer     NOT NULL DEFAULT 0 CHECK (coins >= 0),
    banned           boolean     NOT NULL DEFAULT false,
    created_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (provider, provider_user_id)
);

CREATE TABLE ranks
(
    id      integer PRIMARY KEY,
    code    text    NOT NULL UNIQUE,
    name_en text    NOT NULL,
    name_ru text    NOT NULL,
    min_xp  integer NOT NULL UNIQUE CHECK (min_xp >= 0),
    icon    varchar NULL
);

INSERT INTO ranks (id, code, name_en, name_ru, min_xp, icon)
VALUES (1, 'private', 'Private', 'Рядовой', 0, NULL),
       (2, 'corporal', 'Corporal', 'Ефрейтор', 100, NULL),
       (3, 'junior_sergeant', 'Junior Sergeant', 'Младший сержант', 250, NULL),
       (4, 'sergeant', 'Sergeant', 'Сержант', 450, NULL),
       (5, 'senior_sergeant', 'Senior Sergeant', 'Старший сержант', 700, NULL),
       (6, 'sergeant_major', 'Sergeant Major', 'Старшина', 1000, NULL),
       (7, 'warrant_officer', 'Warrant Officer', 'Прапорщик', 1400, NULL),
       (8, 'senior_warrant_officer', 'Senior Warrant Officer', 'Старший прапорщик', 1900, NULL),
       (9, 'junior_lieutenant', 'Junior Lieutenant', 'Младший лейтенант', 2500, NULL),
       (10, 'lieutenant', 'Lieutenant', 'Лейтенант', 3200, NULL),
       (11, 'senior_lieutenant', 'Senior Lieutenant', 'Старший лейтенант', 4000, NULL),
       (12, 'captain', 'Captain', 'Капитан', 5000, NULL),
       (13, 'major', 'Major', 'Майор', 6200, NULL),
       (14, 'lieutenant_colonel', 'Lieutenant Colonel', 'Подполковник', 7600, NULL),
       (15, 'colonel', 'Colonel', 'Полковник', 9200, NULL),
       (16, 'major_general', 'Major General', 'Генерал-майор', 11000, NULL),
       (17, 'lieutenant_general', 'Lieutenant General', 'Генерал-лейтенант', 13500, NULL),
       (18, 'ace', 'Ace', 'Ас', 16500, NULL),
       (19, 'god', 'God', 'Бог', 20000, NULL);