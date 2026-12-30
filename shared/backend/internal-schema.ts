import { duelIdPattern } from '../../client/network/duel-config';

export const uuidSchema = { type: 'string', pattern: duelIdPattern.source };
export const attemptProperties = { id: uuidSchema, attemptId: uuidSchema };
export const attemptSchema = { type: 'object', required: ['id', 'attemptId'], properties: attemptProperties };
export const proofSchema = { type: 'string', pattern: '^[a-f0-9]{64}$' };
export const attemptBatchLimit = 32;
