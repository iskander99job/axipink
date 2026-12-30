import type { FighterSelection } from '../../shared/api/fighters';

export interface Player { readonly id: string; readonly name: string; readonly xp?: number; readonly avatarUrl?: string; readonly appearance?: FighterSelection }
export interface Fighter { readonly id: string; readonly ownerId: string }

export class PlayerManager {
  readonly players: readonly Player[];
  readonly fighters: readonly Fighter[];

  constructor(participants: readonly { name: string }[], createId: () => string) {
    this.players = participants.map(({ name }) => ({ id: createId(), name }));
    this.fighters = this.players.map(({ id }) => ({ id: createId(), ownerId: id }));
  }

  nextEligible(after: string | undefined, eligible: (id: string) => boolean) {
    const start = this.players.findIndex(({ id }) => id === after);
    for (let step = 1; step <= this.players.length; step++) {
      const { id } = this.players[(start + step) % this.players.length];
      if (eligible(id)) return id;
    }
  }
}
