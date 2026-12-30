export type WeaponId = 'bazooka' | 'grenade' | 'teleport_grenade' | 'shotgun' | 'uzi';
export type WeaponLevels = Readonly<Partial<Record<WeaponId, number>>>;
