CREATE TABLE IF NOT EXISTS ranks
(
    id      integer PRIMARY KEY,
    code    text    NOT NULL UNIQUE,
    name_en text    NOT NULL,
    name_ru text    NOT NULL,
    min_xp  integer NOT NULL UNIQUE CHECK (min_xp >= 0),
    max_hp  integer NOT NULL CHECK (max_hp > 0),
    icon    varchar NULL
);

INSERT INTO ranks (id, code, name_en, name_ru, min_xp, max_hp, icon)
VALUES (1, 'private', 'Private', 'Рядовой', 0, 100, NULL),
       (2, 'corporal', 'Corporal', 'Ефрейтор', 100, 120, NULL),
       (3, 'junior_sergeant', 'Junior Sergeant', 'Младший сержант', 250, 160, NULL),
       (4, 'sergeant', 'Sergeant', 'Сержант', 450, 220, NULL),
       (5, 'senior_sergeant', 'Senior Sergeant', 'Старший сержант', 700, 300, NULL),
       (6, 'sergeant_major', 'Sergeant Major', 'Старшина', 1000, 400, NULL),
       (7, 'warrant_officer', 'Warrant Officer', 'Прапорщик', 1400, 520, NULL),
       (8, 'senior_warrant_officer', 'Senior Warrant Officer', 'Старший прапорщик', 1900, 660, NULL),
       (9, 'junior_lieutenant', 'Junior Lieutenant', 'Младший лейтенант', 2500, 820, NULL),
       (10, 'lieutenant', 'Lieutenant', 'Лейтенант', 3200, 1000, NULL),
       (11, 'senior_lieutenant', 'Senior Lieutenant', 'Старший лейтенант', 4000, 1200, NULL),
       (12, 'captain', 'Captain', 'Капитан', 5000, 1420, NULL),
       (13, 'major', 'Major', 'Майор', 6200, 1660, NULL),
       (14, 'lieutenant_colonel', 'Lieutenant Colonel', 'Подполковник', 7600, 1920, NULL),
       (15, 'colonel', 'Colonel', 'Полковник', 9200, 2200, NULL),
       (16, 'major_general', 'Major General', 'Генерал-майор', 11000, 2500, NULL),
       (17, 'lieutenant_general', 'Lieutenant General', 'Генерал-лейтенант', 13500, 2820, NULL),
       (18, 'ace', 'Ace', 'Ас', 16500, 3160, NULL),
       (19, 'god', 'God', 'Бог', 20000, 3520, NULL)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE weapon_levels ADD FOREIGN KEY (min_rank_id) REFERENCES ranks (id);
