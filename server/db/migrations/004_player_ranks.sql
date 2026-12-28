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
       (3, 'junior_sergeant', 'Junior Sergeant', 'Младший сержант', 250, 140, NULL),
       (4, 'sergeant', 'Sergeant', 'Сержант', 450, 160, NULL),
       (5, 'senior_sergeant', 'Senior Sergeant', 'Старший сержант', 700, 180, NULL),
       (6, 'sergeant_major', 'Sergeant Major', 'Старшина', 1000, 200, NULL),
       (7, 'warrant_officer', 'Warrant Officer', 'Прапорщик', 1500, 220, NULL),
       (8, 'senior_warrant_officer', 'Senior Warrant Officer', 'Старший прапорщик', 2200, 240, NULL),
       (9, 'junior_lieutenant', 'Junior Lieutenant', 'Младший лейтенант', 3500, 260, NULL),
       (10, 'lieutenant', 'Lieutenant', 'Лейтенант', 5500, 280, NULL),
       (11, 'senior_lieutenant', 'Senior Lieutenant', 'Старший лейтенант', 8000, 300, NULL),
       (12, 'captain', 'Captain', 'Капитан', 11000, 320, NULL),
       (13, 'major', 'Major', 'Майор', 14500, 340, NULL),
       (14, 'lieutenant_colonel', 'Lieutenant Colonel', 'Подполковник', 18500, 360, NULL),
       (15, 'colonel', 'Colonel', 'Полковник', 22500, 380, NULL),
       (16, 'major_general', 'Major General', 'Генерал-майор', 26500, 400, NULL),
       (17, 'lieutenant_general', 'Lieutenant General', 'Генерал-лейтенант', 30500, 420, NULL),
       (18, 'ace', 'Ace', 'Ас', 35000, 440, NULL),
       (19, 'god', 'God', 'Бог', 40000, 460, NULL)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE weapon_levels ADD FOREIGN KEY (min_rank_id) REFERENCES ranks (id);
