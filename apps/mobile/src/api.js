// Tiny fetch client for the Praxis REST API.
// Mirrors the patterns in apps/web/app.js (optional Bearer token, JSON responses).
//
// API_BASE — where the backend lives.
//   • http://localhost:4000 works for the web build and iOS simulator.
//   • On a PHYSICAL device (or Android emulator) localhost points at the phone
//     itself, so point this at your dev machine's LAN IP, e.g.
//     'http://192.168.1.42:4000'. Android emulator can also use
//     'http://10.0.2.2:4000'.
//
// Set it without editing code via an Expo public env var (see .env.example):
//   EXPO_PUBLIC_API_BASE=http://192.168.1.6:4000
// Expo inlines any EXPO_PUBLIC_* var at build time. Falls back to localhost.
export const API_BASE =
  process.env.EXPO_PUBLIC_API_BASE || 'http://localhost:4000';

// Optional auth token. Demo mode needs no token; set one via setToken() to
// send `Authorization: Bearer <token>` with every request.
let _token = '';
export function setToken(t) {
  _token = t || '';
}
export function getToken() {
  return _token;
}

async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers);
  if (_token) headers.Authorization = 'Bearer ' + _token;
  if (opts.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(API_BASE + path, { ...opts, headers });
  if (!res.ok) {
    throw new Error('HTTP ' + res.status + ' for ' + path);
  }
  return res.json();
}

export function getOverview() {
  return api('/api/overview');
}

export function getContests() {
  return api('/api/contests');
}

export default { api, getOverview, getContests, setToken, getToken, API_BASE };
