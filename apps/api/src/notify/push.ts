import { readFile } from 'node:fs/promises';
import { createSign } from 'node:crypto';
import { config } from '../config.js';
import { query } from '../db.js';
import { D } from '../dialect.js';

/**
 * Mobile push, over two transports:
 *
 *   fcm  — Firebase Cloud Messaging HTTP v1. The real thing, needs a service account.
 *   expo — Expo's push service. Needs no credentials at all, and is what actually
 *          delivers to an Expo Go / EAS-managed React Native app that has no
 *          standalone Firebase build yet.
 *
 * FCM is tried first when it is configured and the token looks like an FCM registration
 * token; Expo is the fallback (and the only path for an ExponentPushToken). Nothing here
 * throws to its caller — a push failure has to degrade exactly like a failed email, or a
 * dead phone would take down the contest-reminder cron.
 *
 * Deliberately no `firebase-admin`: the whole of the v1 auth flow is a signed JWT and a
 * form POST, which node:crypto does in ~30 lines. Pulling a large transitive dependency
 * tree in for that would be the more surprising choice.
 */

export type PushProvider = 'fcm' | 'expo';
export type DevicePlatform = 'android' | 'ios' | 'web';

export const PUSH_PROVIDERS: readonly PushProvider[] = ['fcm', 'expo'];
export const DEVICE_PLATFORMS: readonly DevicePlatform[] = ['android', 'ios', 'web'];

/** A registered device row (as used for sending). */
export interface PushDevice {
  id?: number;
  token: string;
  provider: PushProvider;
  platform?: DevicePlatform;
}

/** One transport attempt against one token. */
export interface PushAttempt {
  provider: PushProvider;
  ok: boolean;
  error?: string;
  /** The platform says this token is gone for good — stop retrying it. */
  permanent?: boolean;
}

/** The outcome for one device, after any fallback. */
export interface PushSendOutcome {
  deviceId?: number;
  /** Masked — a push token is a capability and never travels back out in full. */
  token: string;
  ok: boolean;
  provider?: PushProvider;
  error?: string;
  /** True when this send caused the device to be auto-disabled. */
  disabled?: boolean;
  attempts: PushAttempt[];
}

/**
 * Show only the tail of a token. Enough to tell two of your own devices apart in a
 * settings list, useless to anyone who intercepts it.
 */
export function maskToken(token: string): string {
  const t = String(token ?? '');
  return t.length <= 6 ? '…' + t : '…' + t.slice(-6);
}

/**
 * Which transport a token belongs to, decided from the token itself.
 *
 * Never trust a client-declared provider: the client has no idea which credentials the
 * server holds, and a mislabelled token would be posted to an API that cannot possibly
 * accept it. The shape is unambiguous — Expo brands its tokens.
 */
export function inferProvider(token: string): PushProvider {
  return /^Expo(nent)?PushToken\[[^\]]*\]$/.test(String(token ?? '').trim()) ? 'expo' : 'fcm';
}

export function fcmConfigured(): boolean {
  return Boolean(config.push.fcmProjectId && config.push.fcmServiceAccount);
}
export function expoConfigured(): boolean {
  return config.push.expoEnabled;
}

/** Transports the server can actually use right now. */
export function pushTransports(): PushProvider[] {
  const out: PushProvider[] = [];
  if (fcmConfigured()) out.push('fcm');
  if (expoConfigured()) out.push('expo');
  return out;
}

// ── FCM: service account → OAuth2 access token ───────────────────────────────

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
  project_id?: string;
}

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

const b64url = (b: Buffer | string): string =>
  Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Build the signed JWT bearer assertion Google exchanges for an access token.
 * Exported because this is the one piece with no network in it and therefore the one
 * piece that can be tested honestly without real credentials.
 */
export function buildJwtAssertion(sa: ServiceAccount, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!sa?.client_email) throw new Error('service account is missing client_email');
  if (!sa?.private_key) throw new Error('service account is missing private_key');
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: sa.client_email,
    scope: FCM_SCOPE,
    aud: sa.token_uri || DEFAULT_TOKEN_URI,
    iat: nowSec,
    exp: nowSec + 3600,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  // `\n` written literally in an env var is the classic way a PEM arrives broken.
  const pem = sa.private_key.includes('\\n') ? sa.private_key.replace(/\\n/g, '\n') : sa.private_key;
  return `${signingInput}.${b64url(signer.sign(pem))}`;
}

let saCache: ServiceAccount | null = null;
/** FCM_SERVICE_ACCOUNT is either the JSON itself or a path to it. */
export async function loadServiceAccount(): Promise<ServiceAccount> {
  if (saCache) return saCache;
  const raw = config.push.fcmServiceAccount.trim();
  if (!raw) throw new Error('FCM_SERVICE_ACCOUNT is not configured on the server.');
  let text = raw;
  if (!raw.startsWith('{')) {
    try { text = await readFile(raw, 'utf8'); }
    catch (e) { throw new Error(`FCM_SERVICE_ACCOUNT points at ${raw}, which could not be read: ${errText(e)}`); }
  }
  let sa: ServiceAccount;
  try { sa = JSON.parse(text) as ServiceAccount; }
  catch { throw new Error('FCM_SERVICE_ACCOUNT is not valid JSON (expected the service-account key file).'); }
  if (!sa.client_email || !sa.private_key)
    throw new Error('FCM service account JSON is missing client_email / private_key.');
  saCache = sa;
  return sa;
}

let tokenCache: { token: string; expiresAt: number } | null = null;
/** Mint (and cache) an FCM access token. Cached until 60s before expiry. */
export async function fcmAccessToken(): Promise<string> {
  if (tokenCache && Date.now() < tokenCache.expiresAt) return tokenCache.token;
  const sa = await loadServiceAccount();
  const assertion = buildJwtAssertion(sa);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  let res: Response;
  try {
    res = await fetch(sa.token_uri || DEFAULT_TOKEN_URI, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new Error(`Google token endpoint unreachable — ${errText(e)}`);
  }
  const json = (await res.json().catch(() => null)) as
    { access_token?: string; expires_in?: number; error_description?: string; error?: string } | null;
  if (!res.ok || !json?.access_token) {
    throw new Error(`FCM auth failed (HTTP ${res.status}): ${json?.error_description ?? json?.error ?? 'no access_token returned'}`);
  }
  tokenCache = {
    token: json.access_token,
    expiresAt: Date.now() + Math.max(30, (json.expires_in ?? 3600) - 60) * 1000,
  };
  return tokenCache.token;
}

/**
 * Drop the cached service account and access token.
 * Used by tests, and the honest thing to call if credentials are rotated in place.
 */
export function resetPushAuthCache(): void {
  saCache = null;
  tokenCache = null;
}

// ── Transports ───────────────────────────────────────────────────────────────

/** FCM error statuses that mean "this token will never work again". */
const FCM_PERMANENT = new Set(['UNREGISTERED', 'INVALID_ARGUMENT', 'NOT_FOUND']);
/** Expo per-message errors that mean the same. */
const EXPO_PERMANENT = new Set(['DeviceNotRegistered']);

function errText(e: unknown): string {
  const base = e instanceof Error ? (e.message || String(e)) : String(e);
  const cause = (e as { cause?: { message?: string } } | null)?.cause?.message;
  return cause && !base.includes(cause) ? `${base}: ${cause}` : base;
}

/** Send one message via FCM HTTP v1. */
export async function sendFcm(token: string, title: string, body: string): Promise<PushAttempt> {
  if (!fcmConfigured())
    return { provider: 'fcm', ok: false, error: 'FCM is not configured (FCM_PROJECT_ID / FCM_SERVICE_ACCOUNT).' };
  let access: string;
  try { access = await fcmAccessToken(); }
  catch (e) { return { provider: 'fcm', ok: false, error: errText(e) }; }

  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.push.fcmProjectId)}/messages:send`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token,
          notification: { title, body },
          android: { priority: 'high' },
          apns: { headers: { 'apns-priority': '10' } },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    return { provider: 'fcm', ok: false, error: `FCM unreachable — ${errText(e)}` };
  }
  const json = (await res.json().catch(() => null)) as
    { name?: string; error?: { status?: string; message?: string; code?: number } } | null;
  if (res.ok && json?.name) return { provider: 'fcm', ok: true };

  const status = json?.error?.status ?? '';
  const msg = json?.error?.message ?? `HTTP ${res.status}`;
  // A 401 is the SERVER's credential problem, never the device's — must not disable a token.
  const permanent = FCM_PERMANENT.has(status) || res.status === 404;
  return { provider: 'fcm', ok: false, error: `FCM: ${status ? `${status} — ` : ''}${msg}`, ...(permanent ? { permanent: true } : {}) };
}

/** Send one message via the Expo push service (no credentials required). */
export async function sendExpo(token: string, title: string, body: string): Promise<PushAttempt> {
  if (!expoConfigured())
    return { provider: 'expo', ok: false, error: 'Expo push is disabled (EXPO_PUSH_ENABLED=false).' };
  let res: Response;
  try {
    res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify([{ to: token, title, body, sound: 'default', priority: 'high' }]),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    return { provider: 'expo', ok: false, error: `Expo push unreachable — ${errText(e)}` };
  }
  const json = (await res.json().catch(() => null)) as {
    data?: Array<{ status?: string; message?: string; details?: { error?: string } }>;
    errors?: Array<{ message?: string; code?: string }>;
  } | null;

  if (!res.ok) {
    const m = json?.errors?.[0]?.message ?? `HTTP ${res.status}`;
    return { provider: 'expo', ok: false, error: `Expo push: ${m}` };
  }
  const ticket = json?.data?.[0];
  if (ticket?.status === 'ok') return { provider: 'expo', ok: true };
  const detail = ticket?.details?.error ?? '';
  const msg = ticket?.message ?? json?.errors?.[0]?.message ?? 'Expo returned no ticket';
  const permanent = EXPO_PERMANENT.has(detail);
  return { provider: 'expo', ok: false, error: `Expo push: ${msg}`, ...(permanent ? { permanent: true } : {}) };
}

/**
 * Send to one device, Firebase first and Expo as the fallback.
 *
 * Ordering, and why:
 *   - an Expo-shaped token can only go to Expo, so FCM is skipped entirely;
 *   - otherwise FCM is preferred when configured;
 *   - if FCM is absent or rejects, Expo is still attempted — for an Expo-managed build
 *     that is the path that actually delivers, and a failed FCM attempt costs one request.
 *
 * A `permanent` verdict is only honoured from the transport that OWNS the token. FCM saying
 * UNREGISTERED about an FCM token is the device being gone; Expo saying "not a valid Expo
 * push token" about that same FCM token is just Expo being the wrong address for it, and
 * treating that as permanent would retire a perfectly good device the moment a deployment
 * ran without FCM credentials — after which configuring FCM later would fix nothing,
 * because the row is already disabled. Verified against the live Expo API, which is exactly
 * how this was caught.
 */
export async function sendToDevice(device: PushDevice, title: string, body: string): Promise<PushSendOutcome> {
  const attempts: PushAttempt[] = [];
  const owner = inferProvider(device.token);
  const isExpoToken = owner === 'expo';
  /** Only the token's own transport may condemn it. */
  const record = (a: PushAttempt) => {
    attempts.push(a.permanent && a.provider !== owner ? { ...a, permanent: false } : a);
  };

  if (!isExpoToken && fcmConfigured()) {
    const a = await sendFcm(device.token, title, body);
    record(a);
    if (a.ok) return { deviceId: device.id, token: maskToken(device.token), ok: true, provider: 'fcm', attempts };
  }
  if (expoConfigured()) {
    const a = await sendExpo(device.token, title, body);
    record(a);
    if (a.ok) return { deviceId: device.id, token: maskToken(device.token), ok: true, provider: 'expo', attempts };
  }
  if (attempts.length === 0) {
    attempts.push({ provider: 'fcm', ok: false, error: 'No push transport is configured on the server.' });
  }
  return {
    deviceId: device.id,
    token: maskToken(device.token),
    ok: false,
    error: attempts.map((a) => a.error).filter(Boolean).join(' | '),
    attempts,
  };
}

// ── Device registry + fan-out ────────────────────────────────────────────────

export interface DeviceRow {
  id: number;
  user_id: number;
  token: string;
  provider: PushProvider;
  platform: DevicePlatform;
  label: string | null;
  created_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
  disabled: boolean | number;
}

/** A device as it is safe to hand to a client — token masked, never whole. */
export function publicDevice(r: DeviceRow) {
  return {
    id: Number(r.id),
    token: maskToken(r.token),
    provider: r.provider,
    platform: r.platform,
    label: r.label,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    lastOkAt: r.last_ok_at ? new Date(r.last_ok_at).toISOString() : null,
    lastError: r.last_error,
    disabled: Boolean(Number(r.disabled)),
  };
}

export async function listDevices(userId: number, includeDisabled = true): Promise<DeviceRow[]> {
  const res = await query<DeviceRow>(
    `select id, user_id, token, provider, platform, label, created_at, last_ok_at, last_error, disabled
       from push_devices where user_id=$1 ${includeDisabled ? '' : `and disabled=${D.false}`}
      order by id desc`,
    [userId],
  );
  return res.rows;
}

/** Count of this user's live (not auto-disabled) devices. */
export async function activeDeviceCount(userId: number): Promise<number> {
  try {
    const r = await query<{ n: number }>(
      `select count(*) as n from push_devices where user_id=$1 and disabled=${D.false}`, [userId]);
    return Number(r.rows[0]?.n ?? 0);
  } catch { return 0; } // table missing pre-migrate — a count must never break the settings page
}

/**
 * Should this outcome retire the token?
 *
 * Only a platform saying the token is GONE counts (FCM UNREGISTERED/INVALID_ARGUMENT/404,
 * Expo DeviceNotRegistered). A 500, a timeout, or a server-side credential problem must
 * not, because disabling on those silently unsubscribes a working phone the first time a
 * push service has a bad minute. A permanent verdict from any attempt stands even if a
 * later fallback attempt failed for some vaguer reason.
 */
export function shouldDisable(outcome: PushSendOutcome): boolean {
  return !outcome.ok && outcome.attempts.some((a) => a.permanent === true);
}

/**
 * Record the outcome of a send against the device row. A permanent rejection disables the
 * device; a transient one only leaves the reason behind.
 */
export async function recordDeviceOutcome(deviceId: number, outcome: PushSendOutcome): Promise<boolean> {
  if (outcome.ok) {
    await query('update push_devices set last_ok_at=now(), last_error=null where id=$1', [deviceId]);
    return false;
  }
  const permanent = shouldDisable(outcome);
  await query(
    `update push_devices set last_error=$2${permanent ? `, disabled=${D.true}` : ''} where id=$1`,
    [deviceId, (outcome.error ?? 'unknown error').slice(0, 1000)],
  );
  return permanent;
}

/**
 * Push to every live device a user has registered. Never throws — the caller is a channel
 * in `deliver()`, which is in turn called from cron.
 */
export async function pushToUser(
  userId: number,
  title: string,
  body: string,
): Promise<{ ok: boolean; sent: number; outcomes: PushSendOutcome[]; error?: string }> {
  let devices: DeviceRow[];
  try {
    devices = await listDevices(userId, false);
  } catch (e) {
    return { ok: false, sent: 0, outcomes: [], error: `Could not read push devices: ${errText(e)}` };
  }
  if (devices.length === 0)
    return { ok: false, sent: 0, outcomes: [], error: 'No push devices registered — open the app and allow notifications.' };
  if (pushTransports().length === 0)
    return { ok: false, sent: 0, outcomes: [], error: 'No push transport is configured on the server (FCM_* unset and EXPO_PUSH_ENABLED=false).' };

  const outcomes: PushSendOutcome[] = [];
  for (const d of devices) {
    const outcome = await sendToDevice(
      { id: Number(d.id), token: d.token, provider: d.provider, platform: d.platform }, title, body,
    ).catch((e): PushSendOutcome => ({
      deviceId: Number(d.id), token: maskToken(d.token), ok: false, error: errText(e), attempts: [],
    }));
    const disabled = await recordDeviceOutcome(Number(d.id), outcome).catch(() => false);
    outcomes.push(disabled ? { ...outcome, disabled: true } : outcome);
  }
  const sent = outcomes.filter((o) => o.ok).length;
  return {
    ok: sent > 0,
    sent,
    outcomes,
    ...(sent > 0 ? {} : { error: outcomes.map((o) => o.error).filter(Boolean).join(' | ') || 'push failed' }),
  };
}

/** Register (or re-register) a device. Provider is inferred from the token, never trusted. */
export async function registerDevice(
  userId: number,
  token: string,
  platform: DevicePlatform,
  label: string | null,
): Promise<DeviceRow | null> {
  const provider = inferProvider(token);
  // Upsert on the token: re-registering the same install re-points it at the current user
  // and clears any prior error/disabled state, because a fresh token is fresh evidence.
  const sql = D.dialect === 'pg'
    ? `insert into push_devices (user_id, token, provider, platform, label)
       values ($1,$2,$3,$4,$5)
       on conflict (token) do update set
         user_id=excluded.user_id, provider=excluded.provider, platform=excluded.platform,
         label=excluded.label, disabled=false, last_error=null`
    : `insert into push_devices (user_id, token, provider, platform, label)
       values ($1,$2,$3,$4,$5)
       on duplicate key update
         user_id=values(user_id), provider=values(provider), platform=values(platform),
         label=values(label), disabled=0, last_error=null`;
  await query(sql, [userId, token, provider, platform, label]);
  const res = await query<DeviceRow>(
    `select id, user_id, token, provider, platform, label, created_at, last_ok_at, last_error, disabled
       from push_devices where token=$1`, [token],
  );
  return res.rows[0] ?? null;
}

export async function deleteDevice(userId: number, id: number): Promise<boolean> {
  const res = await query('delete from push_devices where id=$1 and user_id=$2', [id, userId]);
  return (res.rowCount ?? 0) > 0;
}
