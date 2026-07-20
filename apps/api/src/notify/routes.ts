import type { FastifyInstance } from 'fastify';
import { query } from '../db.js';
import { jsonMergeKey } from '../dialect.js';
import { config } from '../config.js';
import { requireUser, rateLimited } from '../http.js';
import {
  CHANNELS, deliverDetailed, telegramBotUsername, telegramRecentChats,
  type Channel,
} from './channels.js';
import {
  DEVICE_PLATFORMS, activeDeviceCount, deleteDevice, listDevices, publicDevice,
  pushTransports, registerDevice, type DevicePlatform,
} from './push.js';

/**
 * Notification settings, channel discovery, and device registration.
 *
 * The subsystem underneath this file (channels, reminders, the hourly scheduler) was
 * complete and entirely unreachable: `users.settings.notify.telegramChatId` was read on
 * every dispatch and written by nothing at all, so every channel silently degraded to a
 * console log. These routes are the missing half.
 *
 * The env/database split is deliberate and load-bearing:
 *   - TELEGRAM_BOT_TOKEN, SMTP_URL, FCM_* identify the SERVER. One per deployment, secret,
 *     an operator's business — env.
 *   - chat id, email, channels, lead times, devices are per USER. Database, set here.
 * `providers` reports only whether a credential EXISTS, never its value, so the UI can say
 * "email is unavailable because the server has no SMTP_URL" instead of offering a toggle
 * that quietly does nothing.
 */

// ── Types + validation ───────────────────────────────────────────────────────

export interface NotifySettings {
  channels?: Channel[];
  leadMinutes?: number[];
  telegramChatId?: string;
  email?: string;
}

/** Defaults applied by reminders.ts when a user has never saved anything. Kept in sync here
 *  so the UI renders what will actually happen, not an empty form. */
const DEFAULT_CHANNELS: Channel[] = ['console'];
const DEFAULT_LEAD_MINUTES = [60];

const MAX_LEADS = 10;
const MAX_LEAD_MINUTES = 10080; // one week; a "reminder" further out is a calendar entry
const ALLOWED_KEYS = ['channels', 'leadMinutes', 'telegramChatId', 'email'] as const;

// Deliberately loose but structural: enough to catch a typo'd address before it becomes a
// silent bounce, without pretending to implement RFC 5322.
const EMAIL_RE = /^[^\s@,;:<>"]+@[^\s@.,;:<>"]+(\.[^\s@.,;:<>"]+)+$/;
// Telegram chat ids are signed 64-bit ints — groups and channels are NEGATIVE (-100…),
// so a digits-only check would reject every group chat.
const CHAT_ID_RE = /^-?\d{1,20}$/;

type Validated = { patch: NotifySettings } | { error: string };

/** Validate an incoming settings patch. Returns the sanitised patch or a user-facing reason. */
export function validateNotifyPatch(body: Record<string, unknown>): Validated {
  const unknown = Object.keys(body).filter((k) => !(ALLOWED_KEYS as readonly string[]).includes(k));
  if (unknown.length)
    return { error: `Unknown field(s): ${unknown.join(', ')}. Allowed: ${ALLOWED_KEYS.join(', ')}.` };

  const patch: NotifySettings = {};

  if ('channels' in body) {
    const v = body.channels;
    if (!Array.isArray(v)) return { error: 'channels must be an array.' };
    if (v.length > CHANNELS.length) return { error: `channels can list at most ${CHANNELS.length} entries.` };
    const out: Channel[] = [];
    for (const c of v) {
      const s = String(c ?? '').trim().toLowerCase();
      if (!(CHANNELS as readonly string[]).includes(s))
        return { error: `Unknown channel "${c}". Allowed: ${CHANNELS.join(', ')}.` };
      if (!out.includes(s as Channel)) out.push(s as Channel);
    }
    patch.channels = out;
  }

  if ('leadMinutes' in body) {
    const v = body.leadMinutes;
    if (!Array.isArray(v)) return { error: 'leadMinutes must be an array of minutes.' };
    if (v.length > MAX_LEADS) return { error: `leadMinutes can hold at most ${MAX_LEADS} entries.` };
    const out: number[] = [];
    for (const raw of v) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0)
        return { error: `leadMinutes must be positive whole minutes — got "${raw}".` };
      if (n > MAX_LEAD_MINUTES)
        return { error: `leadMinutes must be at most ${MAX_LEAD_MINUTES} (one week) — got ${n}.` };
      if (!out.includes(n)) out.push(n);
    }
    patch.leadMinutes = out.sort((a, b) => a - b);
  }

  if ('telegramChatId' in body) {
    const raw = body.telegramChatId;
    const s = raw == null ? '' : String(raw).trim();
    if (s && !CHAT_ID_RE.test(s))
      return { error: 'telegramChatId must be a numeric id (e.g. 12345, or -1001234567890 for a group). Use the discover endpoint to find yours.' };
    patch.telegramChatId = s;
  }

  if ('email' in body) {
    const raw = body.email;
    const s = raw == null ? '' : String(raw).trim();
    if (s && (s.length > 254 || !EMAIL_RE.test(s)))
      return { error: `"${s}" does not look like an email address.` };
    patch.email = s;
  }

  return { patch };
}

// ── Storage ──────────────────────────────────────────────────────────────────

/** JSON columns come back parsed (pg jsonb / mysql json) but tolerate a raw string too. */
function readJson(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object') return v as Record<string, unknown>;
  if (typeof v === 'string') { try { return JSON.parse(v) ?? {}; } catch { return {}; } }
  return {};
}

interface StoredUser { settings: Record<string, unknown>; email: string | null }

async function readUser(userId: number): Promise<StoredUser | null> {
  const res = await query<{ settings: unknown; email: string | null }>(
    'select settings, email from users where id=$1', [userId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { settings: readJson(row.settings), email: row.email };
}

/**
 * The settings the system will actually act on: stored values with the same defaults
 * reminders.ts applies, and the account email as the fallback destination (which is what
 * dispatch already does). Showing the defaults is the point — a form that renders empty
 * while the backend quietly uses `['console']` and 60 minutes is lying by omission.
 */
export function effectiveNotify(stored: NotifySettings, accountEmail: string | null) {
  return {
    channels: stored.channels ?? DEFAULT_CHANNELS,
    leadMinutes: stored.leadMinutes ?? DEFAULT_LEAD_MINUTES,
    telegramChatId: stored.telegramChatId || null,
    email: stored.email || accountEmail || null,
  };
}

// ── Routes ───────────────────────────────────────────────────────────────────

export async function notifyRoutes(app: FastifyInstance) {
  /**
   * Current settings + what the server is capable of delivering.
   * `providers.*.configured` is the honest answer to "why is this toggle dead?".
   */
  app.get('/api/notify/settings', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'notify-settings', 60, 60000)) return;

    const user = await readUser(uid);
    if (!user) return reply.code(404).send({ error: 'user not found' });
    const stored = readJson(user.settings.notify) as NotifySettings;

    // Only ask Telegram who the bot is when a token exists (and the answer is cached).
    const tg = config.telegramBotToken ? await telegramBotUsername() : { username: null as string | null };
    const transports = pushTransports();

    return {
      settings: effectiveNotify(stored, user.email),
      providers: {
        telegram: {
          configured: Boolean(config.telegramBotToken),
          botUsername: tg.username ?? null,
          // Present only when getMe failed, so the UI can distinguish "no token" from
          // "token set but Telegram is unreachable / the token is wrong".
          ...(tg.username == null && config.telegramBotToken && 'error' in tg && tg.error ? { error: tg.error } : {}),
        },
        email: {
          configured: Boolean(config.smtpUrl),
          from: config.notifyFrom,
        },
        push: {
          configured: transports.length > 0,
          transports,
          devices: await activeDeviceCount(uid),
        },
      },
      // The legal channel values, so the UI never hardcodes them.
      channels: CHANNELS,
    };
  });

  /**
   * Merge a partial update into users.settings.notify.
   *
   * The merge happens in SQL (see jsonMergeKey) precisely so unrelated keys of the
   * `settings` blob — anything another part of the app stores there — cannot be clobbered
   * by a read-modify-write race.
   */
  app.put('/api/notify/settings', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'notify-settings-put', 30, 60000)) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body !== 'object' || Array.isArray(body))
      return reply.code(400).send({ error: 'body must be a JSON object' });

    const v = validateNotifyPatch(body);
    if ('error' in v) return reply.code(400).send({ error: v.error });

    const before = await readUser(uid);
    if (!before) return reply.code(404).send({ error: 'user not found' });

    await query(
      `update users set settings = ${jsonMergeKey('settings', 'notify', '$2')} where id=$1`,
      [uid, JSON.stringify(v.patch)],
    );

    const after = await readUser(uid);
    const stored = readJson(after?.settings.notify) as NotifySettings;
    return { ok: true, settings: effectiveNotify(stored, after?.email ?? null) };
  });

  /**
   * Find the caller's Telegram chat id for them.
   *
   * Getting your own chat id is genuinely awkward — the usual advice is "message
   * @userinfobot" or "read the JSON at api.telegram.org/bot<TOKEN>/getUpdates", the second
   * of which requires handing the user the server's secret. Instead: they press /start,
   * press refresh here, and click their own name.
   *
   * The three outcomes are kept distinct on purpose. "no token" (503, unavailable), "the
   * call failed" (502, with Telegram's reason), and "nothing has messaged the bot yet"
   * (200, empty) demand three different things from the user, and collapsing them into one
   * error is how someone ends up re-checking a token that was never the problem.
   */
  app.post('/api/notify/telegram/discover', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'notify-discover', 20, 60000)) return;

    if (!config.telegramBotToken) {
      return reply.code(503).send({
        error: 'Telegram is not configured on this server — set TELEGRAM_BOT_TOKEN (from @BotFather) and restart.',
        unavailable: true,
      });
    }
    const { username } = await telegramBotUsername();
    try {
      const chats = await telegramRecentChats();
      if (chats.length === 0) {
        return {
          chats: [],
          empty: true,
          botUsername: username ?? null,
          message: username
            ? `No messages yet — open Telegram, send /start to @${username}, then refresh.`
            : 'No messages yet — send /start to your bot in Telegram, then refresh.',
        };
      }
      return { chats, botUsername: username ?? null };
    } catch (e) {
      return reply.code(502).send({
        error: e instanceof Error ? e.message : String(e),
        botUsername: username ?? null,
      });
    }
  });

  /**
   * Send a real test message and report EACH channel separately.
   *
   * A single ok/failed for the whole send is useless when two channels are enabled: the
   * user needs to know it was email that failed, and that it failed because the SMTP
   * connection was refused.
   */
  app.post('/api/notify/test', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'notify-test', 6, 60000)) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const user = await readUser(uid);
    if (!user) return reply.code(404).send({ error: 'user not found' });
    const stored = readJson(user.settings.notify) as NotifySettings;
    const eff = effectiveNotify(stored, user.email);

    let channels = eff.channels;
    if ('channels' in body) {
      const v = validateNotifyPatch({ channels: body.channels });
      if ('error' in v) return reply.code(400).send({ error: v.error });
      channels = v.patch.channels ?? [];
      if (channels.length === 0)
        return reply.code(400).send({ error: 'channels was empty — nothing to test.' });
    }

    const sentAt = new Date().toISOString();
    const results = await deliverDetailed(
      channels,
      { userId: uid, telegramChatId: eff.telegramChatId ?? undefined, email: eff.email ?? undefined },
      'Praxis test notification',
      `If you are reading this, Praxis can reach you on this channel. Sent ${sentAt}.`,
    );
    return { results, requested: channels, sentAt };
  });

  // ── Devices (mobile push) ──────────────────────────────────────────────────

  /**
   * Register a device token. The provider is INFERRED from the token shape rather than
   * taken from the client: the app knows what it is, but not which credentials this server
   * holds, and a mislabelled token would be posted to an API that cannot accept it.
   */
  app.post('/api/notify/devices', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'notify-devices-post', 30, 60000)) return;

    const b = (req.body ?? {}) as { token?: unknown; platform?: unknown; label?: unknown };
    const token = String(b.token ?? '').trim();
    if (!token) return reply.code(400).send({ error: 'token is required' });
    if (token.length > 512) return reply.code(400).send({ error: 'token is too long (max 512 chars)' });

    const platform = String(b.platform ?? '').trim().toLowerCase();
    if (!(DEVICE_PLATFORMS as readonly string[]).includes(platform))
      return reply.code(400).send({ error: `platform must be one of: ${DEVICE_PLATFORMS.join(', ')}` });

    const label = b.label == null ? null : String(b.label).trim().slice(0, 191) || null;

    const row = await registerDevice(uid, token, platform as DevicePlatform, label);
    if (!row) return reply.code(500).send({ error: 'device could not be stored' });
    return { ok: true, device: publicDevice(row) };
  });

  /** This user's devices. Tokens come back masked — a push token is a send capability. */
  app.get('/api/notify/devices', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'notify-devices', 60, 60000)) return;
    const rows = await listDevices(uid);
    return { devices: rows.map(publicDevice), transports: pushTransports() };
  });

  app.delete('/api/notify/devices/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'notify-devices-del', 30, 60000)) return;
    const id = Number((req.params as { id?: string }).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad id' });
    // Scoped to the caller, so an id from another account is a 404, not a deletion.
    const ok = await deleteDevice(uid, id);
    if (!ok) return reply.code(404).send({ error: 'device not found' });
    return { ok: true };
  });
}
