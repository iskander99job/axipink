export type GameApiStatus = number | 'NETWORK_ERROR' | 'TIMEOUT';

type RequestOptions = Omit<RequestInit, 'signal'> & {
  signal?: AbortSignal;
  timeoutMs?: number;
  accountCheck?: 'startup' | 'player' | 'duel-account';
};

export function createGameApi(
  baseUrl: string,
  session: AbortSignal,
  onResult: (method: string, pathname: string, status: GameApiStatus) => void,
  onAuthorizationLost: (status: 401 | 403, blocked?: boolean) => void,
) {
  return async (path: string, options: RequestOptions = {}) => {
    const { signal: caller, timeoutMs = 8000, accountCheck, ...init } = options;
    const url = new URL(path, baseUrl);
    const method = init.method ?? 'GET';
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any(caller ? [session, caller, timeout] : [session, timeout]);
    signal.throwIfAborted();

    let response: Response;
    try {
      response = await fetch(url, { ...init, signal });
      if (response.status < 500 && response.body) {
        // Keep the timeout and cancellation active until the API body finishes arriving.
        response = new Response(await response.arrayBuffer(), response);
      }
      signal.throwIfAborted();
    } catch (error) {
      if (!session.aborted) {
        const timedOut = signal.reason?.name === 'TimeoutError';
        if (timedOut || !signal.aborted) onResult(method, url.pathname, timedOut ? 'TIMEOUT' : 'NETWORK_ERROR');
      }
      throw error;
    }

    onResult(method, url.pathname, response.status);
    if (response.status >= 500) {
      void response.body?.cancel().catch(() => {});
      throw Error(`Game API HTTP ${response.status}`);
    }

    if (accountCheck !== 'startup' && response.status === 401) onAuthorizationLost(401);
    if (accountCheck !== 'startup' && response.status === 403) {
      const problem = await response.clone().json().catch(() => null);
      signal.throwIfAborted();
      if (problem?.error === 'banned' || accountCheck === 'duel-account' ||
          (accountCheck === 'player' && problem?.error === 'player_unavailable')) {
        onAuthorizationLost(403, problem?.error === 'banned');
      }
    }
    return response;
  };
}

export type GameApiRequest = ReturnType<typeof createGameApi>;
