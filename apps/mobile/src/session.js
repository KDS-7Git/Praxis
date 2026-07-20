// The active profile id, shared by the native screens and the WebView.
//
// In demo mode the backend identifies the caller with an `x-praxis-user` header
// (apps/api/src/auth/service.ts). The web app stores the same id in
// localStorage under `praxis_user`, so the native side owns the value and
// injects it into the WebView — one identity, two consumers.
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'praxis_user';
// Matches the web app's own default and the value the brief calls out as the
// account with real data.
const DEFAULT_USER = 3;

let current = DEFAULT_USER;
const listeners = new Set();

export function getUserId() {
  return current;
}

/** Load the persisted id once at startup. */
export async function loadUserId() {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) current = n;
  } catch (e) {
    /* fall back to the default */
  }
  emit();
  return current;
}

export async function setUserId(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return current;
  current = n;
  try {
    await AsyncStorage.setItem(KEY, String(n));
  } catch (e) {
    /* the in-memory value still applies for this session */
  }
  emit();
  return current;
}

function emit() {
  for (const fn of listeners) {
    try {
      fn(current);
    } catch (e) {
      /* one bad subscriber must not stop the rest */
    }
  }
}

/** @returns unsubscribe */
export function onUserChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
