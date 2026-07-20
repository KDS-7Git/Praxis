// Local persistence: a read-through cache for GETs, and an outbox for writes
// made while offline.
//
// The cache exists so a screen opened on a train shows yesterday's plan with a
// clear "offline" marker rather than a spinner into an error. Everything is
// namespaced per user id, because switching profiles must not show the previous
// profile's data.
import AsyncStorage from '@react-native-async-storage/async-storage';

const CACHE_PREFIX = 'praxis.cache.';
const OUTBOX_KEY = 'praxis.outbox';

const cacheKey = (userId, path) => `${CACHE_PREFIX}${userId || 'anon'}:${path}`;

/** Store a successful GET body alongside the time it was fetched. */
export async function putCache(userId, path, body) {
  try {
    await AsyncStorage.setItem(
      cacheKey(userId, path),
      JSON.stringify({ at: Date.now(), body }),
    );
  } catch (e) {
    // A full disk must not break an otherwise-successful request.
  }
}

/** @returns {{body:any, at:number}|null} */
export async function getCache(userId, path) {
  try {
    const raw = await AsyncStorage.getItem(cacheKey(userId, path));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && 'body' in parsed ? parsed : null;
  } catch (e) {
    return null;
  }
}

export async function clearCache(userId) {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const mine = keys.filter((k) => k.startsWith(`${CACHE_PREFIX}${userId || 'anon'}:`));
    if (mine.length) await AsyncStorage.multiRemove(mine);
  } catch (e) {
    /* best effort */
  }
}

// ── Outbox ────────────────────────────────────────────────────────────────
//
// Only plan ticks go through here today. That is safe to replay because
// POST /api/plan/progress is an idempotent upsert keyed by (user, date,
// itemKey) — replaying a tick that already landed changes nothing, so a
// duplicate flush after a flaky reconnect cannot corrupt state.
//
// Entries are deduplicated on that same key, so toggling a checkbox five times
// offline sends one request carrying the final value, not five.

/** @returns {Promise<Array<{id:string,userId:number,path:string,body:object,dedupe:string,at:number}>>} */
export async function readOutbox() {
  try {
    const raw = await AsyncStorage.getItem(OUTBOX_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

async function writeOutbox(list) {
  try {
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(list));
  } catch (e) {
    /* best effort */
  }
}

export async function enqueue(entry) {
  const list = await readOutbox();
  const next = list.filter((e) => e.dedupe !== entry.dedupe);
  next.push({ ...entry, id: `${entry.dedupe}#${Date.now()}`, at: Date.now() });
  await writeOutbox(next);
  return next.length;
}

export async function removeFromOutbox(ids) {
  const drop = new Set(ids);
  const list = await readOutbox();
  await writeOutbox(list.filter((e) => !drop.has(e.id)));
}

export async function outboxCount() {
  return (await readOutbox()).length;
}
