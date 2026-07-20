// Where the backend lives, and how to address the web app it serves.
//
// apps/api serves apps/web statically from the same origin, which matters more
// than it looks: apps/web/app.js calls fetch() with RELATIVE paths, so the
// embedded WebView only works when it is loaded from the API origin. There is
// no separate web host to point at.
export const API_BASE = (process.env.EXPO_PUBLIC_API_BASE || 'http://localhost:4000').replace(/\/+$/, '');

/**
 * URL for a view of the web app rendered without its own chrome.
 *
 * `?embed=1` must precede the hash — the SPA reads location.search for the flag
 * and location.hash for the route, and a query string after the '#' is part of
 * the hash, not the search.
 *
 * @param route e.g. '/learn', '/lesson/2468', '/code'
 */
export function embedUrl(route) {
  const r = String(route || '/dashboard').replace(/^#/, '');
  return `${API_BASE}/?embed=1#${r.startsWith('/') ? r : '/' + r}`;
}

// Expo Go cannot open a custom scheme reliably in dev, so notification taps are
// routed in-process rather than through a URL. Kept here so the deep-link map
// and the tab names have exactly one source of truth.
export const ROUTES = {
  today: 'Today',
  learn: 'Learn',
  contests: 'Contests',
  profile: 'Profile',
};
