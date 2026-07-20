import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { pushToUser } from './push.js';

export type Channel = 'telegram' | 'email' | 'push' | 'console';
export const CHANNELS: readonly Channel[] = ['telegram', 'email', 'push', 'console'];

/**
 * Who a message is for. `userId` is what `push` resolves devices against — a push token
 * belongs to an install, not to a preference blob, so unlike a chat id it cannot be
 * carried in the target itself.
 */
export interface DeliveryTarget {
  userId?: number;
  telegramChatId?: string;
  email?: string;
}

/**
 * Outcome of a single channel attempt.
 *
 * The whole point of this type is `error`. Every send used to collapse into a bare
 * `false`, which is fine for the cron dispatcher (nobody is watching) and useless for
 * a user who just pressed "send test" and needs to know whether the problem is a
 * missing bot token, a wrong chat id, or a refused SMTP connection.
 */
export interface DeliveryResult {
  channel: Channel;
  ok: boolean;
  error?: string;
}

const TELEGRAM_TIMEOUT_MS = 8000;

/**
 * Strip server secrets out of anything we are about to hand back to a client.
 * Telegram's own error descriptions never contain the token, but a transport-level
 * failure can quote the request URL — and the URL embeds the bot token.
 */
function scrub(s: string): string {
  let out = s;
  if (config.telegramBotToken) out = out.split(config.telegramBotToken).join('<bot-token>');
  if (config.smtpUrl) {
    out = out.split(config.smtpUrl).join('<smtp-url>');
    const pw = (() => { try { return decodeURIComponent(new URL(config.smtpUrl).password); } catch { return ''; } })();
    if (pw) out = out.split(pw).join('<redacted>');
  }
  return out;
}

/** Readable one-line reason from a thrown value, including fetch's nested `cause`. */
function errText(e: unknown): string {
  const base = e instanceof Error ? (e.message || String(e)) : String(e);
  const cause = (e as { cause?: { message?: string } } | null)?.cause?.message;
  return scrub(cause && !base.includes(cause) ? `${base}: ${cause}` : base);
}

/** Escape for Telegram's HTML parse mode — an unescaped `&` in a contest URL breaks the message. */
function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Low-level Bot API call. Resolves to the `result` payload, or throws with Telegram's
 * own `description` so the reason survives all the way to the user.
 */
async function telegramApi<T>(method: string, body?: unknown, timeoutMs = TELEGRAM_TIMEOUT_MS): Promise<T> {
  if (!config.telegramBotToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured on the server.');
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/${method}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`Telegram API unreachable — ${errText(e)}`);
  }
  const json = (await res.json().catch(() => null)) as
    { ok?: boolean; result?: T; description?: string } | null;
  if (!res.ok || !json?.ok) {
    throw new Error(json?.description
      ? `Telegram API rejected ${method}: ${scrub(json.description)}`
      : `Telegram API returned HTTP ${res.status} for ${method}`);
  }
  return json.result as T;
}

// ── Telegram ─────────────────────────────────────────────────────────────────

/** Send a Telegram message, keeping the reason on failure. */
export async function sendTelegramResult(chatId: string, text: string): Promise<DeliveryResult> {
  if (!config.telegramBotToken)
    return { channel: 'telegram', ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured on the server.' };
  if (!chatId)
    return { channel: 'telegram', ok: false, error: 'No Telegram chat id saved — run discovery and pick your chat.' };
  try {
    await telegramApi('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' });
    return { channel: 'telegram', ok: true };
  } catch (e) {
    return { channel: 'telegram', ok: false, error: errText(e) };
  }
}

/** Boolean form, kept for existing callers. Returns false if not configured. */
export async function sendTelegram(chatId: string, text: string): Promise<boolean> {
  return (await sendTelegramResult(chatId, text)).ok;
}

/**
 * The bot's @username, so the UI can say "send /start to @MyPraxisBot".
 * Cached — it never changes, and a settings GET must not pay a network round trip
 * every time. Failures are cached briefly too, so an unreachable Telegram cannot
 * make the settings page slow.
 */
let meCache: { at: number; username: string | null; error?: string } | null = null;
export async function telegramBotUsername(): Promise<{ username: string | null; error?: string }> {
  if (!config.telegramBotToken)
    return { username: null, error: 'TELEGRAM_BOT_TOKEN is not configured on the server.' };
  const ttl = meCache?.error ? 30_000 : 300_000;
  if (meCache && Date.now() - meCache.at < ttl)
    return meCache.error ? { username: null, error: meCache.error } : { username: meCache.username };
  try {
    const me = await telegramApi<{ username?: string }>('getMe', undefined, 5000);
    meCache = { at: Date.now(), username: me?.username ?? null };
    return { username: meCache.username };
  } catch (e) {
    meCache = { at: Date.now(), username: null, error: errText(e) };
    return { username: null, error: meCache.error };
  }
}

/** A chat that has recently talked to the bot — a candidate `telegramChatId`. */
export interface TelegramChatRef {
  id: string;
  name: string;
  username?: string;
  type?: string;
  lastText?: string;
  at?: string;
}

type TgChat = { id: number | string; type?: string; title?: string; first_name?: string; last_name?: string; username?: string };
type TgMsg = { chat?: TgChat; text?: string; date?: number };
type TgUpdate = Record<string, unknown>;

/** Message-bearing update kinds worth scanning for a chat id. */
const UPDATE_KEYS = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member'] as const;

function chatName(c: TgChat): string {
  const person = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
  return c.title || person || c.username || String(c.id);
}

/**
 * Distinct chats that recently messaged the bot, newest first.
 *
 * Deliberately calls getUpdates WITHOUT an offset: an offset acknowledges (and
 * permanently drops) the updates below it, so discovery would work exactly once and
 * then go blank on refresh. Without one, Telegram keeps replaying its ~24h buffer and
 * the user can press refresh as many times as they like.
 *
 * Throws with the reason on failure — callers must distinguish "call failed" from
 * "no messages yet", which are very different things to tell a user.
 */
export async function telegramRecentChats(): Promise<TelegramChatRef[]> {
  const updates = await telegramApi<TgUpdate[]>('getUpdates', { limit: 100, timeout: 0 }, 10_000);
  const byId = new Map<string, TelegramChatRef>();
  for (const u of updates ?? []) {
    for (const k of UPDATE_KEYS) {
      const m = u[k] as TgMsg | undefined;
      const chat = m?.chat;
      if (!chat?.id) continue;
      const id = String(chat.id);
      const at = m?.date ? new Date(m.date * 1000).toISOString() : undefined;
      const prev = byId.get(id);
      // Keep the most recent sighting of each chat.
      if (prev && prev.at && at && prev.at >= at) continue;
      byId.set(id, {
        id,
        name: chatName(chat),
        ...(chat.username ? { username: chat.username } : {}),
        ...(chat.type ? { type: chat.type } : {}),
        ...(m?.text ? { lastText: m.text.slice(0, 200) } : {}),
        ...(at ? { at } : {}),
      });
    }
  }
  return [...byId.values()].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
}

// ── Email ────────────────────────────────────────────────────────────────────

let transport: nodemailer.Transporter | null = null;

/** Send mail, keeping the reason on failure. */
export async function sendEmailResult(to: string, subject: string, text: string): Promise<DeliveryResult> {
  if (!config.smtpUrl)
    return { channel: 'email', ok: false, error: 'SMTP_URL is not configured on the server.' };
  if (!to)
    return { channel: 'email', ok: false, error: 'No email address saved for this user.' };
  try {
    transport ??= nodemailer.createTransport(config.smtpUrl);
    await transport.sendMail({ from: config.notifyFrom, to, subject, text });
    return { channel: 'email', ok: true };
  } catch (e) {
    // Drop a transport that just failed so a transient/pooled-connection fault does not
    // stick for the lifetime of the process.
    transport = null;
    return { channel: 'email', ok: false, error: errText(e) };
  }
}

/** Boolean form, kept for existing callers. */
export async function sendEmail(to: string, subject: string, text: string): Promise<boolean> {
  return (await sendEmailResult(to, subject, text)).ok;
}

// ── Mobile push ──────────────────────────────────────────────────────────────

/**
 * Fan a message out to the user's registered devices (see push.ts for the FCM→Expo
 * fallback). Reported as ONE channel result: from the user's point of view "push"
 * either reached their phones or did not, and the per-device detail lives in the
 * device list where a dead token can be seen and removed.
 */
export async function sendPushResult(userId: number | undefined, title: string, body: string): Promise<DeliveryResult> {
  if (!userId) return { channel: 'push', ok: false, error: 'No user context for push delivery.' };
  try {
    const r = await pushToUser(userId, title, body);
    return r.ok
      ? { channel: 'push', ok: true }
      : { channel: 'push', ok: false, error: r.error ?? 'push failed' };
  } catch (e) {
    // pushToUser is written not to throw; this is the belt to that braces, because the
    // caller above is a cron job.
    return { channel: 'push', ok: false, error: errText(e) };
  }
}

// ── Delivery ─────────────────────────────────────────────────────────────────

/**
 * Deliver over the requested channels and report each outcome, so a failure is
 * attributable to a channel and a reason. `console` is the always-available fallback:
 * if nothing else got through, the message is logged and reported as delivered there.
 */
export async function deliverDetailed(
  channels: Channel[],
  target: DeliveryTarget,
  subject: string,
  text: string,
): Promise<DeliveryResult[]> {
  const results: DeliveryResult[] = [];
  const seen = new Set<Channel>();
  for (const ch of channels ?? []) {
    if (seen.has(ch)) continue;
    seen.add(ch);
    if (ch === 'telegram') {
      results.push(await sendTelegramResult(target.telegramChatId ?? '', `<b>${esc(subject)}</b>\n${esc(text)}`));
    } else if (ch === 'email') {
      results.push(await sendEmailResult(target.email ?? '', subject, text));
    } else if (ch === 'push') {
      results.push(await sendPushResult(target.userId, subject, text));
    } else if (ch === 'console') {
      // eslint-disable-next-line no-console
      console.log(`[notify:console] ${subject} — ${text}`);
      results.push({ channel: 'console', ok: true });
    }
  }
  // Nothing got through: fall back to the log so a message is never simply lost.
  // Skipped when console was an explicit choice, since it has already been handled above.
  if (!results.some((r) => r.ok) && !seen.has('console')) {
    // eslint-disable-next-line no-console
    console.log(`[notify:console] ${subject} — ${text}`);
    results.push({ channel: 'console', ok: true });
  }
  return results;
}

/**
 * Deliver over the requested channels, returning only what succeeded.
 * Unchanged signature — `reminders.ts` and any other existing caller keep working.
 * New code that needs the failure reason should call `deliverDetailed`.
 */
export async function deliver(
  channels: Channel[],
  target: DeliveryTarget,
  subject: string,
  text: string,
): Promise<Channel[]> {
  const results = await deliverDetailed(channels, target, subject, text);
  return results.filter((r) => r.ok).map((r) => r.channel);
}
