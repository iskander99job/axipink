import { duelIdPattern } from '../game/network/duel-config';

export const uuidSchema = { type: 'string', pattern: duelIdPattern.source };
export const attemptProperties = {
  id: uuidSchema, attemptId: uuidSchema, processId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$' },
};
export const attemptSchema = { type: 'object', required: Object.keys(attemptProperties), properties: attemptProperties };
export const proofSchema = { type: 'string', pattern: '^[a-f0-9]{64}$' };
export const attemptBatchLimit = 32;
