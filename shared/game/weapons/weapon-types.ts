export type WeaponId = 'bazooka' | 'grenade' | 'teleport_grenade' | 'shotgun';
export type WeaponLevels = Readonly<Partial<Record<WeaponId, number>>>;
