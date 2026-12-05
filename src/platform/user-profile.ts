export interface UserProfile {
  // MAX initDataUnsafe is display data. Authorization requires server-side validation of initData.
  readonly source: 'guest' | 'max-unverified' | 'max-verified';
  readonly id?: number;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly username?: string;
  readonly photoUrl?: string;
}

export const guestProfile: UserProfile = { source: 'guest' };

function readText(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function readMaxProfile(user: unknown): UserProfile {
  if (!user || typeof user !== 'object' || Array.isArray(user)) return guestProfile;

  const { id, first_name, last_name, username, photo_url } = user as Record<string, unknown>;
  const photoUrl = readText(photo_url);
  return {
    source: 'max-unverified',
    id: typeof id === 'number' && Number.isSafeInteger(id) ? id : undefined,
    firstName: readText(first_name),
    lastName: readText(last_name),
    username: readText(username),
    photoUrl: photoUrl && /^https?:\/\//i.test(photoUrl) ? photoUrl : undefined,
  };
}
