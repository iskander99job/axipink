import type { ranks } from '../schema';

export const ranksSeed: (typeof ranks.$inferInsert)[] = [
  { id: 1, code: 'private', nameEn: 'Private', nameRu: 'Рядовой', minXp: 0, maxHp: 100, icon: null },
  { id: 2, code: 'corporal', nameEn: 'Corporal', nameRu: 'Ефрейтор', minXp: 100, maxHp: 150, icon: null },
  { id: 3, code: 'junior_sergeant', nameEn: 'Junior Sergeant', nameRu: 'Младший сержант', minXp: 250, maxHp: 200, icon: null },
  { id: 4, code: 'sergeant', nameEn: 'Sergeant', nameRu: 'Сержант', minXp: 450, maxHp: 250, icon: null },
  { id: 5, code: 'senior_sergeant', nameEn: 'Senior Sergeant', nameRu: 'Старший сержант', minXp: 700, maxHp: 300, icon: null },
  { id: 6, code: 'sergeant_major', nameEn: 'Sergeant Major', nameRu: 'Старшина', minXp: 1000, maxHp: 350, icon: null },
  { id: 7, code: 'warrant_officer', nameEn: 'Warrant Officer', nameRu: 'Прапорщик', minXp: 1500, maxHp: 400, icon: null },
  { id: 8, code: 'senior_warrant_officer', nameEn: 'Senior Warrant Officer', nameRu: 'Старший прапорщик', minXp: 2200, maxHp: 450, icon: null },
  { id: 9, code: 'junior_lieutenant', nameEn: 'Junior Lieutenant', nameRu: 'Младший лейтенант', minXp: 3500, maxHp: 500, icon: null },
  { id: 10, code: 'lieutenant', nameEn: 'Lieutenant', nameRu: 'Лейтенант', minXp: 5500, maxHp: 550, icon: null },
  { id: 11, code: 'senior_lieutenant', nameEn: 'Senior Lieutenant', nameRu: 'Старший лейтенант', minXp: 8000, maxHp: 600, icon: null },
  { id: 12, code: 'captain', nameEn: 'Captain', nameRu: 'Капитан', minXp: 11000, maxHp: 650, icon: null },
  { id: 13, code: 'major', nameEn: 'Major', nameRu: 'Майор', minXp: 14500, maxHp: 700, icon: null },
  { id: 14, code: 'lieutenant_colonel', nameEn: 'Lieutenant Colonel', nameRu: 'Подполковник', minXp: 18500, maxHp: 750, icon: null },
  { id: 15, code: 'colonel', nameEn: 'Colonel', nameRu: 'Полковник', minXp: 22500, maxHp: 800, icon: null },
  { id: 16, code: 'major_general', nameEn: 'Major General', nameRu: 'Генерал-майор', minXp: 26500, maxHp: 850, icon: null },
  { id: 17, code: 'lieutenant_general', nameEn: 'Lieutenant General', nameRu: 'Генерал-лейтенант', minXp: 30500, maxHp: 900, icon: null },
  { id: 18, code: 'ace', nameEn: 'Ace', nameRu: 'Ас', minXp: 35000, maxHp: 950, icon: null },
  { id: 19, code: 'god', nameEn: 'God', nameRu: 'Бог', minXp: 40000, maxHp: 1000, icon: null },
];