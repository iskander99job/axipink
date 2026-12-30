import type { ArsenalPurchase, ArsenalState } from '../../shared/api/arsenal';

export type RequestArsenal = (purchase?: ArsenalPurchase, signal?: AbortSignal) => Promise<Response>;

export async function readArsenal(request: RequestArsenal, signal?: AbortSignal) {
  const response = await request(undefined, signal);
  if (!response.ok) throw Error();
  return await response.json() as ArsenalState;
}
