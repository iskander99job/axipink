import { timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

const expired = 'Матч уже недействителен';
const inviteCode = /^duel_[0-9a-f]{32}$/;
type Update = {
  update_type?: string; timestamp?: number; payload?: string; user?: { user_id?: number };
  message?: { body?: { mid?: string } };
  callback?: { callback_id?: string; payload?: string; user?: { user_id?: number } };
};

export function registerMaxDuelBot(api: FastifyInstance, pool: Pool, botToken?: string) {
  const secret = process.env.MAX_WEBHOOK_SECRET;
  const botUrl = 'https://max.ru/se15169209_bot';
  type DuelLink = { id: string; name: string };
  const listeners = new Map<string, Set<(link: DuelLink) => void>>();
  api.get('/api/duel-invites/play-event', async (request, reply) => {
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    reply.header('Cache-Control', 'no-store');
    const link = await new Promise<DuelLink | null>(resolve => {
      const group = listeners.get(sub) ?? new Set();
      const close = () => finish(null);
      const finish = (value: DuelLink | null) => {
        clearTimeout(timer);
        reply.raw.off('close', close);
        group.delete(finish);
        if (!group.size) listeners.delete(sub);
        resolve(value);
      };
      const timer = setTimeout(close, 20000);
      group.add(finish);
      listeners.set(sub, group);
      reply.raw.once('close', close);
    });
    return { link };
  });
  async function send(user: string, body: object) {
    try {
      const response = await fetch('https://platform-api2.max.ru/messages?user_id=' + encodeURIComponent(user), {
        method: 'POST', headers: { Authorization: botToken!, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) console.error('MAX messages HTTP', response.status);
    } catch { console.error('Не удалось отправить сообщение MAX'); }
  }

  api.post<{ Body: Update }>('/api/max/webhook', async (req, reply) => {
    if (!botToken || !secret) return reply.code(503).send();
    const header = req.headers['x-max-bot-api-secret'];
    if (typeof header !== 'string' || Buffer.byteLength(header) !== Buffer.byteLength(secret)
      || !timingSafeEqual(Buffer.from(header), Buffer.from(secret))) return reply.code(403).send();
    const update = req.body;
    if (update?.update_type === 'bot_started' && typeof update.payload === 'string'
      && inviteCode.test(update.payload) && Number.isSafeInteger(update.user?.user_id)) {
      const user = String(update.user!.user_id);
      const code = update.payload;
      const finished = await pool.query(`SELECT i.battle_id FROM duel_invites i JOIN players p
        ON p.id IN (i.creator_id, i.opponent_id) WHERE i.code=$1 AND p.provider='max'
        AND p.provider_user_id=$2 AND NOT p.banned AND i.started_at IS NOT NULL
        AND i.battle_result IS NOT NULL`, [code, user]);
      if (finished.rowCount) {
        await send(user, { text: 'Бой завершён', attachments: [
          { type: 'inline_keyboard', payload: { buttons: [[
            { type: 'link', text: 'Результат боя', url: botUrl + '?startapp=play_' + finished.rows[0].battle_id },
          ]] } },
        ] });
        return { success: true };
      }
      for (let attempt = 0; attempt < 4; attempt++) {
        const { rows: [invite] } = await pool.query(`SELECT p.nickname FROM duel_invites i
          JOIN players p ON p.id=i.creator_id WHERE i.code=$1 AND i.expires_at>now() AND i.opponent_id IS NULL
          AND p.provider_user_id<>$2`, [code, user]);
        if (invite) {
          await send(user, {
            text: invite.nickname + ' приглашает вас на дуэль',
            attachments: [{ type: 'inline_keyboard', payload: { buttons: [[
              { type: 'link', text: 'Сразиться', url: botUrl + '?startapp=accept_' + code },
              { type: 'callback', text: 'Отказать', payload: 'decline_' + code },
            ]] } }],
          });
          break;
        }
        if (attempt === 3) await send(user, { text: expired });
        else await delay(350);
      }
    } else if (update?.update_type === 'message_callback') {
      const cb = update.callback;
      if (cb?.callback_id && Number.isSafeInteger(cb.user?.user_id) && /^play_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(cb.payload ?? '')) {
        const user = String(cb.user!.user_id);
        const id = cb.payload!.slice(5);
        const { rows: [duel] } = await pool.query(`SELECT p.id, rival.nickname FROM duel_invites i
          JOIN players p ON p.id=i.creator_id JOIN players rival ON rival.id=i.opponent_id
          WHERE i.battle_id=$1 AND p.provider='max' AND p.provider_user_id=$2 AND NOT p.banned
          AND (i.started_at IS NOT NULL OR i.expires_at>now())`, [id, user]);
        const listener = duel && Array.from(listeners.get(duel.id) ?? []).at(-1);
        if (listener) listener({ id, name: duel.nickname });
        else if (duel) await send(user, { text: 'Откройте игру, чтобы перейти к дуэли.', attachments: [
          { type: 'inline_keyboard', payload: { buttons: [[
            { type: 'link', text: 'Открыть игру', url: botUrl + '?startapp=play_' + id },
          ]] } },
        ] });
        else await send(user, { text: expired });
        const answer = await fetch('https://platform-api2.max.ru/answers?callback_id=' + encodeURIComponent(cb.callback_id), {
          method: 'POST', headers: { Authorization: botToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ notification: listener ? 'Дуэль доступна в открытой игре' : duel ? 'Ссылка отправлена в чат' : expired }),
          signal: AbortSignal.timeout(6000),
        }).catch(() => undefined);
        if (!answer?.ok) console.error('MAX callback answer failed', answer?.status);
        return { success: true };
      }
      const token = cb?.payload?.startsWith('decline_') ? cb.payload.slice(8) : '';
      if (cb?.callback_id && Number.isSafeInteger(cb.user?.user_id) && cb.payload?.startsWith('decline_')) {
        const user = String(cb.user!.user_id);
        const { rows: [invite] } = await pool.query(`DELETE FROM duel_invites i USING players p
          WHERE i.code=$1 AND p.id=i.creator_id AND p.provider_user_id<>$2
            AND i.opponent_id IS NULL AND i.expires_at>clock_timestamp()
          RETURNING p.provider_user_id AS creator`, [token, user]);
        if (invite) {
          await send(invite.creator, { text: 'Игрок отказался от дуэли' });
          const mid = update.message?.body?.mid;
          if (mid) {
            const response = await fetch('https://platform-api2.max.ru/messages?message_id=' + encodeURIComponent(mid), {
              method: 'DELETE', headers: { Authorization: botToken }, signal: AbortSignal.timeout(6000),
            });
            if (!response.ok) console.error('MAX delete HTTP', response.status);
          }
        } else await send(user, { text: expired });
      }
    }
    return { success: true };
  });

  api.post<{ Body: { token?: string } }>('/api/duel-invites/accept', async (req, reply) => {
    if (!api.jwt || !botToken || !secret) return reply.code(503).send();
    const { sub } = await req.jwtVerify<{ sub: string }>();
    const token = req.body?.token;
    if (typeof token !== 'string' || !inviteCode.test(token)) return reply.code(400).send();
    const { rows: [player] } = await pool.query(
      "SELECT provider_user_id FROM players WHERE id=$1 AND provider='max' AND NOT banned", [sub]);
    if (!player) return reply.code(403).send();
    const { rows: [invite] } = await pool.query(`UPDATE duel_invites i SET opponent_id=guest.id
      FROM players guest, players creator
      WHERE i.code=$1 AND guest.id=$2 AND NOT guest.banned AND creator.id=i.creator_id
        AND guest.id<>creator.id AND i.opponent_id IS NULL AND i.expires_at>clock_timestamp()
      RETURNING i.battle_id, creator.provider_user_id AS creator`, [token, sub]);
    if (!invite) {
      const existing = await pool.query(`SELECT battle_id FROM duel_invites WHERE code=$1 AND opponent_id=$2
        AND (started_at IS NOT NULL OR expires_at>now())`, [token, sub]);
      return existing.rows[0] ?? reply.code(410).send();
    }
    await send(invite.creator, { text: 'Игрок принял приглашение на дуэль', attachments: [
      { type: 'inline_keyboard', payload: { buttons: [[
        { type: 'callback', text: 'Играть', payload: 'play_' + invite.battle_id },
      ]] } },
    ] });
    return { battle_id: invite.battle_id };
  });
}
