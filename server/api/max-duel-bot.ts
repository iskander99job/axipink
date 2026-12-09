import { timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';

const expired = 'Матч уже недействителен';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
type Update = {
  update_type?: string; timestamp?: number; payload?: string; user?: { user_id?: number };
  callback?: { callback_id?: string; payload?: string; user?: { user_id?: number } };
};

async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

async function enqueue(db: PoolClient, key: string, recipient: string, body: object) {
  await db.query(`INSERT INTO max_bot_messages(event_key, recipient, body) VALUES ($1,$2,$3)
    ON CONFLICT DO NOTHING`, [key, recipient, body]);
}

async function answer(db: PoolClient, token: string, user: string, accept: boolean, eventKey: string) {
  const { rows: [invite] } = await db.query(
    `SELECT i.battle_id, p.provider_user_id AS creator FROM max_duel_offers o
     JOIN duel_invites i USING (battle_id) JOIN players p ON p.id=i.creator_id
     WHERE o.token=$1 AND o.max_user_id=$2 AND p.provider_user_id <> $2
       AND i.opponent_id IS NULL AND i.expires_at > clock_timestamp() FOR UPDATE OF i`, [token, user]);
  if (!invite) return false;
  const result = accept
    ? await db.query(`UPDATE duel_invites SET opponent_id=p.id FROM players p
        WHERE battle_id=$1 AND p.provider='max' AND p.provider_user_id=$2 AND NOT p.banned
          AND opponent_id IS NULL AND expires_at > clock_timestamp()`, [invite.battle_id, user])
    : await db.query('DELETE FROM duel_invites WHERE battle_id=$1 AND expires_at > clock_timestamp()', [invite.battle_id]);
  if (!result.rowCount) return false;
  const body = { text: accept ? 'Вызов принят' : 'Вызов не принят. Матч отменён' };
  await enqueue(db, eventKey, user, body);
  await enqueue(db, 'creator:' + invite.battle_id, invite.creator, body);
  return true;
}

export function registerMaxDuelBot(api: FastifyInstance, pool: Pool, botToken?: string) {
  const secret = process.env.MAX_WEBHOOK_SECRET;
  const botUrl = 'https://max.ru/se15169209_bot';
  let sending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  // Persist both notifications together with the decision. Retry delivery independently.
  async function drain() {
    await pool.query("DELETE FROM max_bot_messages WHERE created_at < now() - interval '24 hours'");
    for (let n = 0; n < 20; n++) {
      const { rows: [msg] } = await pool.query(`UPDATE max_bot_messages SET next_attempt=now()+interval '30 seconds'
        WHERE event_key=(SELECT event_key FROM max_bot_messages WHERE NOT sent AND next_attempt<=now()
          ORDER BY next_attempt LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING event_key, recipient, body`);
      if (!msg) break;
      try {
        const response = await fetch('https://platform-api2.max.ru/messages?user_id=' + encodeURIComponent(msg.recipient), {
          method: 'POST', headers: { Authorization: botToken!, 'Content-Type': 'application/json' },
          body: JSON.stringify(msg.body), signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) console.error('MAX messages HTTP', response.status);
        if (response.ok || [400, 403, 404].includes(response.status)) {
          await pool.query('UPDATE max_bot_messages SET sent=true WHERE event_key=$1', [msg.event_key]);
        }
      } catch { console.error('Отправка MAX будет повторена'); }
    }
  }
  function deliver() {
    sending ??= drain().catch(error => console.error('Ошибка доставки MAX', error)).finally(() => { sending = undefined; });
  }
  if (botToken && secret) {
    api.addHook('onReady', async () => { timer = setInterval(deliver, 5000); timer.unref(); });
    api.addHook('onClose', async () => { clearInterval(timer); await sending; });
  }

  api.post<{ Body: Update }>('/api/max/webhook', async (req, reply) => {
    if (!botToken || !secret) return reply.code(503).send();
    const header = req.headers['x-max-bot-api-secret'];
    if (typeof header !== 'string' || Buffer.byteLength(header) !== Buffer.byteLength(secret)
      || !timingSafeEqual(Buffer.from(header), Buffer.from(secret))) return reply.code(403).send();
    const update = req.body;
    if (update?.update_type === 'bot_started' && typeof update.payload === 'string'
      && /^duel_[a-f0-9]{32}$/.test(update.payload) && Number.isSafeInteger(update.user?.user_id)) {
      const user = String(update.user!.user_id);
      const key = ['start', user, update.payload, update.timestamp].join(':');
      for (let attempt = 0; attempt < 4; attempt++) {
        const handled = await transaction(pool, async db => {
          const { rows: [invite] } = await db.query(`SELECT i.battle_id, p.nickname FROM duel_invites i
            JOIN players p ON p.id=i.creator_id WHERE i.code=$1 AND i.expires_at>now() AND i.opponent_id IS NULL
            AND p.provider_user_id<>$2 FOR SHARE OF i`, [update.payload, user]);
          if (!invite) {
            if (attempt < 3) return false;
            await enqueue(db, key, user, { text: expired });
          } else {
            const { rows: [offer] } = await db.query(`INSERT INTO max_duel_offers(battle_id,max_user_id)
              VALUES ($1,$2) ON CONFLICT (battle_id,max_user_id) DO UPDATE SET max_user_id=EXCLUDED.max_user_id
              RETURNING token`, [invite.battle_id, user]);
            await enqueue(db, key, user, {
              text: invite.nickname + ' приглашает вас на дуэль',
              attachments: [{ type: 'inline_keyboard', payload: { buttons: [[
                { type: 'link', text: 'Принять и играть', url: botUrl + '?startapp=accept_' + offer.token },
                { type: 'callback', text: 'Не принять', payload: 'decline_' + offer.token },
              ]] } }],
            });
          }
          return true;
        });
        if (handled) break;
        await delay(350);
      }
    } else if (update?.update_type === 'message_callback') {
      const cb = update.callback;
      const token = cb?.payload?.startsWith('decline_') ? cb.payload.slice(8) : '';
      if (cb?.callback_id && Number.isSafeInteger(cb.user?.user_id) && uuid.test(token)) {
        const user = String(cb.user!.user_id);
        const key = 'callback:' + cb.callback_id;
        await transaction(pool, async db => {
          if (!await answer(db, token, user, false, key)) await enqueue(db, key, user, { text: expired });
        });
      }
    }
    deliver();
    return { success: true };
  });

  api.post<{ Body: { token?: string } }>('/api/duel-invites/accept', async (req, reply) => {
    if (!api.jwt || !botToken || !secret) return reply.code(503).send();
    const { sub } = await req.jwtVerify<{ sub: string }>();
    const token = req.body?.token;
    if (typeof token !== 'string' || !uuid.test(token)) return reply.code(400).send();
    const { rows: [player] } = await pool.query(
      "SELECT provider_user_id FROM players WHERE id=$1 AND provider='max' AND NOT banned", [sub]);
    if (!player) return reply.code(403).send();
    const accepted = await transaction(pool, db => answer(db, token, player.provider_user_id, true, 'accept:' + token));
    if (!accepted) return reply.code(410).send();
    deliver();
    return { accepted };
  });
}
