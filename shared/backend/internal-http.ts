import { createHash, timingSafeEqual } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { FastifyInstance } from 'fastify';

export function registerInternalRoutes(app: FastifyInstance, key: string, register: (scope: FastifyInstance) => void) {
  app.register(async scope => {
    registerInternalAuth(scope, key);
    register(scope);
  }, { prefix: '/internal' });
}

function registerInternalAuth(app: FastifyInstance, secret: string) {
  app.addHook('onRoute', route => { route.bodyLimit ??= 4096; });
  const expected = createHash('sha256').update(secret).digest();
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const key = request.headers['x-api-key'];
    const actual = createHash('sha256').update(typeof key === 'string' ? key : '').digest();
    if (!timingSafeEqual(expected, actual)) return reply.code(401).send();
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' &&
        error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send();
    }
    console.error('Ошибка межсерверного запроса.');
    return reply.code(500).send();
  });
}

export class InternalRequestError extends Error {
  constructor(readonly rejected: boolean) {
    super('Ошибка межсерверного запроса.');
  }
}

// A fresh connection and a single POST. No redirects, resubmission or reused socket.
export function postInternal<T>(origin: string, path: string, secret: string, payload: object,
  timeout: number): Promise<T> {
  const target = new URL(path, origin);
  const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = request(target, {
      method: 'POST', agent: false,
      headers: { 'X-API-Key': secret, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body) },
    }, response => {
      response.on('error', () => reject(new InternalRequestError(false)));
      const status = response.statusCode ?? 500;
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new InternalRequestError(status >= 400 && status < 500));
        return;
      }
      response.setEncoding('utf8');
      let json = '';
      response.on('data', chunk => { json += chunk; });
      response.on('end', () => {
        try {
          resolve((status === 204 ? undefined : JSON.parse(json)) as T);
        } catch {
          reject(new InternalRequestError(false));
        }
      });
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      reject(new InternalRequestError(error.code === 'ECONNREFUSED'));
    });
    const timer = setTimeout(() => {
      reject(new InternalRequestError(false));
      req.destroy();
    }, timeout).unref();
    req.once('close', () => clearTimeout(timer));
    req.end(body);
  });
}
