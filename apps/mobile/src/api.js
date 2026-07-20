// Fetch client for the Praxis REST API.
//
// Three things it adds over a bare fetch:
//   • the `x-praxis-user` header, so requests land on the chosen profile rather
//     than silently on the demo user (the previous version sent no identity at
//     all, so every call resolved to whatever the server bootstrapped);
//   • a read-through cache, so screens render offline instead of erroring;
//   • an outbox for writes made offline, flushed on reconnect.
import NetInfo from '@react-native-community/netinfo';

import { API_BASE } from './config';
import { getUserId } from './session';
import {
  enqueue, getCache, putCache, readOutbox, removeFromOutbox,
} from './storage';

export { API_BASE };

// Optional bearer token, for a server running AUTH_MODE=multi. Demo mode
// ignores it and uses the header below instead.
let _token = '';
export const setToken = (t) => { _token = t || ''; };
export const getToken = () => _token;

/** Thrown when a request fails; `offline` distinguishes "no network" from "server said no". */
export class ApiError extends Error {
  constructor(message, { status = 0, offline = false, path = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.offline = offline;
    this.path = path;
  }
}

export async function isOnline() {
  try {
    const s = await NetInfo.fetch();
    // `isInternetReachable` is null while undetermined — treat that as online
    // and let the request itself decide, rather than blocking on a maybe.
    return s.isConnected !== false && s.isInternetReachable !== false;
  } catch (e) {
    return true;
  }
}

async function request(path, opts = {}, { timeoutMs = 20000 } = {}) {
  const headers = { ...opts.headers };
  const uid = getUserId();
  if (uid) headers['x-praxis-user'] = String(uid);
  if (_token) headers.Authorization = 'Bearer ' + _token;
  if (opts.body) headers['Content-Type'] = 'application/json';

  // React Native's fetch has no default timeout; without this a dead LAN
  // address hangs the screen indefinitely instead of showing the error state.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(API_BASE + path, { ...opts, headers, signal: ctl.signal });
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    throw new ApiError(
      aborted ? `Timed out after ${Math.round(timeoutMs / 1000)}s` : `Cannot reach ${API_BASE}`,
      { offline: true, path },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = body && body.error ? `: ${body.error}` : '';
    } catch (e) {
      /* not every error body is JSON */
    }
    throw new ApiError(`HTTP ${res.status}${detail}`, { status: res.status, path });
  }
  return res.json();
}

/**
 * GET with a cache fallback.
 *
 * Returns `{ data, stale, cachedAt }`. `stale: true` means the network failed
 * and this came off disk — screens use it to show the offline marker rather
 * than pretending the data is live.
 */
export async function getCached(path) {
  const uid = getUserId();
  try {
    const data = await request(path);
    await putCache(uid, path, data);
    return { data, stale: false, cachedAt: Date.now() };
  } catch (e) {
    const hit = await getCache(uid, path);
    if (hit) return { data: hit.body, stale: true, cachedAt: hit.at };
    throw e;
  }
}

/** Plain GET — no cache. For things that are meaningless when stale. */
export const get = (path) => request(path);
export const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body || {}) });
export const put = (path, body) => request(path, { method: 'PUT', body: JSON.stringify(body || {}) });
export const del = (path) => request(path, { method: 'DELETE' });

// ── Endpoints ─────────────────────────────────────────────────────────────
export const getOverview = () => getCached('/api/overview');
export const getPlan = (date) => getCached('/api/plan' + (date ? `?date=${encodeURIComponent(date)}` : ''));
export const getContests = (limit = 40) => getCached(`/api/contests?limit=${limit}`);
export const getUsers = () => get('/api/users');
export const getNotifySettings = () => getCached('/api/notify/settings');
export const putNotifySettings = (patch) => put('/api/notify/settings', patch);
export const getDevices = () => get('/api/notify/devices');
export const registerDevice = (token, platform, label) =>
  post('/api/notify/devices', { token, platform, label });
export const deleteDevice = (id) => del(`/api/notify/devices/${id}`);
export const sendTestNotification = (channels) => post('/api/notify/test', channels ? { channels } : {});

/**
 * Tick or untick a plan item.
 *
 * Queued rather than failed when offline: the whole point of the native Today
 * screen is that a tick on a train is not lost. Safe to replay — the endpoint
 * upserts on (user, date, itemKey).
 *
 * @returns {Promise<{queued:boolean}>}
 */
export async function setPlanProgress(date, itemKey, done) {
  const body = { date, itemKey, done };
  if (await isOnline()) {
    try {
      await post('/api/plan/progress', body);
      return { queued: false };
    } catch (e) {
      // A server-side rejection (400, 429) is a real failure and must surface;
      // only a transport failure means "try again later".
      if (!e.offline) throw e;
    }
  }
  await enqueue({
    userId: getUserId(),
    path: '/api/plan/progress',
    body,
    dedupe: `${getUserId()}:${date}:${itemKey}`,
  });
  return { queued: true };
}

/**
 * Send everything the outbox is holding.
 *
 * Entries are dropped on success and on a 4xx — a request the server calls
 * malformed will never succeed, and keeping it would block the queue forever.
 * Transport failures are left in place to retry.
 *
 * @returns {Promise<{sent:number, failed:number, remaining:number}>}
 */
export async function flushOutbox() {
  const list = await readOutbox();
  if (!list.length) return { sent: 0, failed: 0, remaining: 0 };
  if (!(await isOnline())) return { sent: 0, failed: 0, remaining: list.length };

  const done = [];
  let failed = 0;
  for (const entry of list) {
    try {
      await post(entry.path, entry.body);
      done.push(entry.id);
    } catch (e) {
      if (e.status >= 400 && e.status < 500) {
        done.push(entry.id);
        failed += 1;
      }
      // 5xx and transport errors stay queued.
    }
  }
  if (done.length) await removeFromOutbox(done);
  const remaining = (await readOutbox()).length;
  return { sent: done.length - failed, failed, remaining };
}

export default {
  API_BASE, get, post, put, del, getCached,
  getOverview, getPlan, getContests, setPlanProgress, flushOutbox,
};
