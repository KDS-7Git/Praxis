'use strict';
// ── helpers ────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const view = () => $('view');
// Inverse of esc(). Needed wherever escaped text is read back out of the DOM
// as raw characters rather than rendered as HTML.
const unesc = (s) => String(s ?? '').replace(/&(amp|lt|gt|quot|#39);/g,
  (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[e]));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const activeUser = () => localStorage.getItem('praxis_user') || '';
// Cyber labs are kept OUT of the main (DSA/CP) streak & heatmap unless the user opts in.
const labsInStreak = () => localStorage.getItem('praxis_labs_in_streak') === '1';
function setActiveUser(id) { if (id) localStorage.setItem('praxis_user', String(id)); else localStorage.removeItem('praxis_user'); }

// ── Presentation preferences (Settings → Stylings) ─────────────────────────
// Layout is a taste question, not a fixed opinion: some people want the nav in
// a side rail, some across the top; some want a tight measure, some the whole
// screen. These are stored locally and applied to the shell on every load.
// Embed mode: the native mobile app hosts these same views inside a WebView,
// under its own tab bar. The sidebar and topbar would be a second, redundant
// set of chrome there, so `?embed=1` renders the view alone.
// Hidden with a class on #shell rather than by removing nodes, because the boot
// sequence dereferences #menuToggle/#navCollapse/#crumbs without null checks.
// The query string must precede the hash: `/?embed=1#/lesson/42`.
const isEmbed = () => new URLSearchParams(location.search).get('embed') === '1';

const navMode = () => localStorage.getItem('praxis_nav_mode') || 'side';
const widthPref = () => localStorage.getItem('praxis_width') || 'wide';
const themePref = () => localStorage.getItem('praxis_theme') || 'dark';
const WIDTHS = {
  comfortable: { max: '1280px', read: '1180px' },
  wide: { max: '1720px', read: '1500px' },
  full: { max: 'none', read: 'none' },
};
function applyPrefs() {
  const root = document.documentElement;
  root.setAttribute('data-theme', themePref());
  const w = WIDTHS[widthPref()] || WIDTHS.wide;
  root.style.setProperty('--page-max', w.max);
  root.style.setProperty('--page-read', w.read);
  const shell = $('shell');
  const embed = isEmbed();
  if (shell) {
    shell.classList.toggle('embed', embed);
    // `nav-top` would reinstate a top nav bar, which is the very chrome embed
    // mode exists to remove — so embed wins over the stored preference.
    shell.classList.toggle('nav-top', navMode() === 'top' && !embed);
  }
  // The nav is laid out differently per mode, so it is re-rendered, then the
  // current route's active state is re-applied.
  if ($('nav')) { renderNav(); markActiveNav(); }
}
// Highlights the current route in whichever nav layout is showing, including
// the parent group of an item inside a dropdown.
function markActiveNav() {
  const v = (location.hash || '#/dashboard').slice(2).split('/')[0] || 'dashboard';
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === v));
  document.querySelectorAll('.nav-group').forEach((g) => g.classList.toggle('has-active', !!g.querySelector('a.active')));
}
// ── Navigation generation ──────────────────────────────────────────────────
// Every view is async in the same shape: paint a placeholder, await api(), write the
// real content. Nothing tied that write back to the route that asked for it, so a hash
// change while those fetches were in flight let the OLD view's late write land in the
// container the NEW view already owned — the address bar said #/chat and the dashboard
// was on screen. It needed only a click within a few hundred ms of a page load, and it
// could affect any route.
//
// api() is the one place every view's data passes through, so the check lives here: a
// response belonging to a navigation the user has left never returns to its caller. It
// THROWS rather than returning an error value, because unwinding is the only thing that
// stops both writes — 11 views paint an `{error}` box straight from api()'s return, and
// a stale error box on top of the new page is the same bug wearing a different hat.
// Nothing in this file wraps `await api()` in try/catch, so the throw always unwinds to
// the top of the stale view; the listener below keeps that off the console.
let _nav = 0;
const NAV_STALE = Symbol('nav-stale');
window.addEventListener('unhandledrejection', (e) => { if (e.reason === NAV_STALE) e.preventDefault(); });

// `keepAcrossNav: true` opts a call out of the check. It is for work whose whole point is
// to outlive the view that started it — the generation-job poller reports "Lab published"
// long after you have left AI Studio — not a way to silence an inconvenient unwind.
async function api(path, opts = {}) {
  const { keepAcrossNav, ...init } = opts;
  const gen = _nav;
  const headers = Object.assign({}, init.headers);
  if (activeUser()) headers['X-Praxis-User'] = activeUser();
  if (init.body) headers['Content-Type'] = 'application/json';
  let out;
  try {
    const res = await fetch(path, { ...init, headers });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON (HTML error page, empty, timeout) */ }
    // Never swallow failures into {}: surface a real error string so callers' `r.error`
    // is meaningful (empty toasts / "undefined" messages came from returning {} here).
    out = !res.ok
      ? (body && typeof body === 'object'
        ? { error: body.error || body.message || `${res.status} ${res.statusText}`, ...body }
        : { error: `${res.status} ${res.statusText || 'request failed'}` })
      : (body ?? {});
  } catch (e) {
    out = { error: 'Network error — could not reach the server.' + (e && e.message ? ` (${e.message})` : '') };
  }
  if (!keepAcrossNav && gen !== _nav) throw NAV_STALE;
  return out;
}
const post = (p, b, o) => api(p, { method: 'POST', body: JSON.stringify(b || {}), ...o });
const put = (p, b, o) => api(p, { method: 'PUT', body: JSON.stringify(b || {}), ...o });
const del = (p, o) => api(p, { method: 'DELETE', ...o });

let toastT;
function toast(msg, kind) {
  const t = $('toast'); t.innerHTML = (kind === 'ok' ? icon('check', 15) + ' ' : kind === 'err' ? icon('x', 15) + ' ' : '') + esc(msg);
  t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 3400);
}

const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// Count a stat number up from 0 (coder-native flourish). Skips values with child markup
// (e.g. "12/40") and respects reduced-motion.
function countUp(el) {
  if (!el || el.children.length) return;
  const target = parseInt(String(el.textContent).replace(/,/g, ''), 10);
  if (!Number.isFinite(target) || target <= 0) { return; }
  if (reduceMotion()) { el.textContent = target.toLocaleString(); return; }
  const dur = Math.min(1000, 320 + target * 1.6), t0 = performance.now();
  el.classList.add('counting');
  const tick = (t) => {
    const p = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - p, 3);
    el.textContent = Math.round(e * target).toLocaleString();
    if (p < 1) requestAnimationFrame(tick); else { el.textContent = target.toLocaleString(); el.classList.remove('counting'); }
  };
  requestAnimationFrame(tick);
}
const animateStats = (scope) => (scope || view()).querySelectorAll('.stat .v').forEach(countUp);

// ── Icon system ────────────────────────────────────────────────────────────
// A single stroked 24×24 SVG set (Lucide-shaped) replaces the ad-hoc unicode
// glyphs that used to stand in for icons. `icon(name, size)` is safe to inline
// anywhere; unknown names render nothing rather than a tofu box.
const ICON_PATHS = {
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  roadmap: '<path d="M9 4 3 6.5v13L9 17l6 3 6-2.5v-13L15 7 9 4Z"/><path d="M9 4v13M15 7v13"/>',
  plan: '<rect x="3" y="4.5" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/><path d="m9 14.5 2 2 4-4"/>',
  activity: '<path d="M3 12h4l2.5-7 5 14L17 12h4"/>',
  contests: '<path d="M7 4h10v5a5 5 0 0 1-10 0V4Z"/><path d="M7 6H4.5v1A3.5 3.5 0 0 0 8 10.5M17 6h2.5v1A3.5 3.5 0 0 1 16 10.5"/><path d="M12 14v3.5M8.5 21h7l-.5-3.5h-6L8.5 21Z"/>',
  learn: '<path d="M12 6.5C10.5 5 8.3 4.3 4 4.5v13c4.3-.2 6.5.5 8 2 1.5-1.5 3.7-2.2 8-2v-13c-4.3-.2-6.5.5-8 2Z"/><path d="M12 6.5v14"/>',
  coverage: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.4"/>',
  code: '<path d="m8.5 8.5-4 3.5 4 3.5M15.5 8.5l4 3.5-4 3.5M13.5 5l-3 14"/>',
  practice: '<path d="M15.5 3.5 20 8 9 19l-5 1.5L5.5 15l10-11.5Z"/><path d="m13.5 5.5 4.5 4.5"/>',
  resources: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H9v16H5.5A1.5 1.5 0 0 1 4 18.5v-13Z"/><path d="M9 4h5.5A1.5 1.5 0 0 1 16 5.5v13a1.5 1.5 0 0 1-1.5 1.5H9"/><path d="m17 5.5 2.6 13.2"/>',
  mentor: '<path d="M12 3.5a4 4 0 0 0-4 4v1a3.5 3.5 0 0 0 0 7v1a3 3 0 0 0 6 0v-13a4 4 0 0 0-2-0Z"/><path d="M12 3.5a4 4 0 0 1 4 4v1a3.5 3.5 0 0 1 0 7v1a3 3 0 0 1-6 0"/>',
  interview: '<path d="M20 14.5a2.5 2.5 0 0 1-2.5 2.5H8l-4 3.5v-14A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v8Z"/><path d="M8.5 9.5h7M8.5 13h4"/>',
  studio: '<path d="m5 20 9-9M13.5 5.5 18.5 10.5"/><path d="m12 4 1 2.5L15.5 7.5 13 8.5 12 11l-1-2.5L8.5 7.5 11 6.5 12 4Z"/><path d="m19 14 .7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z"/>',
  cyber: '<path d="M12 3.5 5 6.2v5.6c0 4.3 2.9 7.6 7 8.7 4.1-1.1 7-4.4 7-8.7V6.2L12 3.5Z"/><path d="m9.2 12 2 2 3.6-3.8"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 14.5a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5v.2a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  chevronLeft: '<path d="m14 6-6 6 6 6"/>', chevronRight: '<path d="m10 6 6 6-6 6"/>',
  chevronDown: '<path d="m6 9.5 6 6 6-6"/>',
  theme: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17" /><path d="M12 20.5a8.5 8.5 0 0 0 0-17Z" fill="currentColor" stroke="none"/>',
  sync: '<path d="M20 11.5a8 8 0 0 0-13.7-5.2L3.5 9"/><path d="M4 12.5a8 8 0 0 0 13.7 5.2L20.5 15"/><path d="M3.5 4.5V9H8M20.5 19.5V15H16"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.3l3.4 2"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  play: '<path d="M8 5.5v13l10-6.5-10-6.5Z"/>',
  flag: '<path d="M5 21V4.5M5 5.5h11l-2 3.5 2 3.5H5"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  book: '<path d="M5 4.5h11a2 2 0 0 1 2 2v13H7a2 2 0 0 0-2 2v-17Z"/><path d="M5 19.5a2 2 0 0 1 2-2h11"/>',
  target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".8" fill="currentColor"/>',
  spark: '<path d="m12 3.5 2.1 5.4 5.4 2.1-5.4 2.1L12 18.5l-2.1-5.4L4.5 11l5.4-2.1L12 3.5Z"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  layers: '<path d="m12 3.5 8.5 4.3-8.5 4.4-8.5-4.4L12 3.5Z"/><path d="m3.5 12.2 8.5 4.4 8.5-4.4M3.5 16.4l8.5 4.4 8.5-4.4"/>',
  arrowRight: '<path d="M4.5 12h14M13 6.5l5.5 5.5-5.5 5.5"/>',
  arrowLeft: '<path d="M19.5 12h-14M11 6.5 5.5 12l5.5 5.5"/>',
  bulb: '<path d="M9 17.5h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5.9 1 .9 1.6h5.2c0-.6.3-1.1.9-1.6A6 6 0 0 0 12 3Z"/>',
  refresh: '<path d="M20 11.5a8 8 0 0 0-13.7-5.2L3.5 9M4 12.5a8 8 0 0 0 13.7 5.2L20.5 15"/><path d="M3.5 4.5V9H8M20.5 19.5V15H16"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  calendar: '<rect x="3" y="4.5" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
  flame: '<path d="M12 21c3.6 0 6-2.4 6-5.6 0-3.9-3.4-5.6-4.2-9.9-1.4 1-2.3 2.6-2.3 4.2 0 .9-.7 1.5-1.4 1-1-.7-1.6-1.8-1.7-3C7 9.2 6 11.4 6 13.9 6 18 8.4 21 12 21Z"/>',
  trending: '<path d="M3.5 16.5 9.5 10l4 4 7-7.5"/><path d="M15.5 6.5h5.5V12"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16.5 4.8a3.5 3.5 0 0 1 0 6.4M18 20a6.5 6.5 0 0 0-2.2-4.9"/>',
  terminal: '<rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="m7 10 2.5 2L7 14M12.5 15h4"/>',
  external: '<path d="M14 4.5h5.5V10"/><path d="M19.5 4.5 12 12"/><path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/>',
  // Knowledge domains
  cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M4 10h3M4 14h3M17 10h3M17 14h3M10 4v3M14 4v3M10 17v3M14 17v3"/>',
  database: '<ellipse cx="12" cy="6" rx="7.5" ry="3"/><path d="M4.5 6v12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6"/><path d="M4.5 12c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3"/>',
  network: '<circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="18" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M12 7.5v4M10.5 13 6.8 16M13.5 13l3.7 3"/>',
  boxes: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="8" y="13" width="8" height="8" rx="1.5"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5a13 13 0 0 1 0 17 13 13 0 0 1 0-17Z"/>',
  infinity: '<path d="M7 9a3 3 0 0 0 0 6c2 0 3-2 5-3s3-3 5-3a3 3 0 0 1 0 6c-2 0-3-2-5-3s-3-3-5-3Z"/>',
  brain: '<path d="M9.5 4.5a3 3 0 0 0-3 3 3 3 0 0 0-1.5 5.4A3 3 0 0 0 7 18.5a2.5 2.5 0 0 0 5 .5v-13a2 2 0 0 0-2.5-1.5Z"/><path d="M14.5 4.5a3 3 0 0 1 3 3 3 3 0 0 1 1.5 5.4 3 3 0 0 1-2 5.6 2.5 2.5 0 0 1-5 .5"/>',
  // Cyber-range categories
  key: '<circle cx="8" cy="14" r="4"/><path d="m11 11 8-8 2 2-2 2 2 2-2 2-2-2-2 2"/>',
  magnifier: '<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5 5"/><path d="M8.5 10.5h4"/>',
  rotate: '<path d="M3.5 12a8.5 8.5 0 1 1 2.6 6.1"/><path d="M3.5 19v-5h5"/>',
  phone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>',
  zap: '<path d="M13 2.5 5.5 13.5H11l-1 8 8-11.5h-5.5l.5-7.5Z"/>',
  crosshair: '<circle cx="12" cy="12" r="7.5"/><path d="M12 1.5v5M12 17.5v5M1.5 12h5M17.5 12h5"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  image: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><circle cx="8.5" cy="10" r="1.8"/><path d="m4 17 5-4.5 4 3.5 3-2.5 4 3.5"/>',
  cloud: '<path d="M7 18.5a4.5 4.5 0 0 1-.4-9A6 6 0 0 1 18 10.2a4.2 4.2 0 0 1-.6 8.3H7Z"/>',
  dot: '<circle cx="12" cy="12" r="3.5"/>',
  save: '<path d="M5 3.5h11L20.5 8v11.5a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 5 3.5Z"/><path d="M8 3.5v6h7v-6M8 20.5V14h8v6.5"/>',
  trash: '<path d="M4.5 6.5h15M9.5 6.5V4.5h5v2M6.5 6.5 7.5 20a1.5 1.5 0 0 0 1.5 1.4h6a1.5 1.5 0 0 0 1.5-1.4l1-13.5"/><path d="M10.5 10.5v7M13.5 10.5v7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  chat: '<path d="M20.5 13.5a3 3 0 0 1-3 3h-6L7 20v-3.5H6a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3h11.5a3 3 0 0 1 3 3Z"/><path d="M7.5 8h9M7.5 11.5h5.5"/>',
  pencil: '<path d="M4.5 19.5h4l10-10a2.1 2.1 0 0 0-3-3l-10 10Z"/><path d="m14.5 6.5 3 3"/>',
  download: '<path d="M12 3.5v11"/><path d="m8 11 4 4 4-4"/><path d="M4.5 19.5h15"/>',
  unlock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7a4 4 0 0 1 7.5-1.9"/>',
  warn: '<path d="M12 3.5 21.5 20h-19L12 3.5Z"/><path d="M12 9.5v5M12 17.3h.01"/>',
};
function icon(name, size) {
  const p = ICON_PATHS[name]; if (!p) return '';
  return `<svg class="ic" viewBox="0 0 24 24" width="${size || 18}" height="${size || 18}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
}

// ── Sidebar navigation (rendered so every item carries a real icon) ─────────
// Navigation, defined once as grouped sections. The side rail renders it as a
// flat list under section labels; the top bar renders each section as a
// dropdown — fifteen links strung across a single row is not a menu.
const NAV_GROUPS = [
  { sec: 'Track', items: [
    { v: 'dashboard', label: 'Dashboard', icon: 'dashboard', desc: 'Everything, at a glance' },
    { v: 'roadmap', label: 'Roadmap', icon: 'roadmap', desc: 'Month → week → day, every skill' },
    { v: 'plan', label: 'Daily Plan', icon: 'plan', desc: "Today's focused rep" },
    { v: 'activity', label: 'Activity', icon: 'activity', desc: 'Per-platform history' },
    { v: 'contests', label: 'Contests', icon: 'contests', desc: 'What is coming up' },
  ] },
  { sec: 'Learn', items: [
    { v: 'learn', label: 'Learn', icon: 'learn', desc: 'Courses and articles' },
    { v: 'coverage', label: 'Coverage', icon: 'coverage', desc: 'Topics solved vs untouched' },
    { v: 'code', label: 'Code Lab', icon: 'code', desc: 'Judged problems in any language' },
    { v: 'practice', label: 'Practice', icon: 'practice', desc: 'Timed question sets' },
    { v: 'resources', label: 'Resources', icon: 'resources', desc: 'Curated references' },
  ] },
  { sec: 'Level up', items: [
    { v: 'chat', label: 'Chat', icon: 'chat', desc: 'Ask the model anything' },
    { v: 'mentor', label: 'AI Mentor', icon: 'mentor', desc: 'Hints, never spoilers' },
    { v: 'interview', label: 'Interview', icon: 'interview', desc: 'Mock rounds with a scorecard' },
    { v: 'generate', label: 'AI Studio', icon: 'studio', desc: 'Generate your own content' },
    { v: 'cyber', label: 'Cyber Range', icon: 'cyber', desc: 'Hands-on security labs' },
  ] },
  { sec: '', items: [
    { v: 'settings', label: 'Settings', icon: 'settings', desc: 'Platforms, styling, AI' },
  ] },
];
const navItemHtml = (it) =>
  `<a href="#/${it.v}" data-view="${it.v}" data-tip="${esc(it.label)}"><span class="ico">${icon(it.icon)}</span><span class="nav-label">${esc(it.label)}</span></a>`;
const navDropItemHtml = (it) =>
  `<a href="#/${it.v}" data-view="${it.v}"><span class="ico">${icon(it.icon)}</span><span class="nd-t"><b>${esc(it.label)}</b><span>${esc(it.desc || '')}</span></span></a>`;

function renderNav() {
  const n = $('nav'); if (!n) return;
  if (navMode() === 'top') {
    n.className = 'nav-bar';
    n.innerHTML = NAV_GROUPS.map((g, gi) => g.sec
      ? `<div class="nav-group" data-g="${gi}">
           <button class="nav-trig" type="button" data-g="${gi}">${esc(g.sec)}${icon('chevronDown', 14)}</button>
           <div class="nav-drop" data-g="${gi}">${g.items.map(navDropItemHtml).join('')}</div>
         </div>`
      : g.items.map(navItemHtml).join('')).join('');
    bindNavDropdowns();
  } else {
    n.className = '';
    n.innerHTML = NAV_GROUPS.map((g) =>
      `<span class="nav-sec">${esc(g.sec) || '&nbsp;'}</span>` + g.items.map(navItemHtml).join('')).join('');
  }
}
// Dropdowns open on hover and on click, close on outside click or Escape.
// Hover-intent matters here: with a bare mouseenter/mouseleave pair, drifting the
// pointer diagonally toward an item swapped in a NEIGHBOUR's menu mid-travel, so
// the click landed on whatever that menu happened to put under the cursor —
// "AI Mentor" reliably opened Coverage or Daily Plan. Two guards fix it: a close
// delay so leaving briefly does not dismiss, and an open delay on a *different*
// group so passing over a sibling trigger does not steal an already-open menu.
let _navHoverT = null, _navOpenT = null;
function bindNavDropdowns() {
  const groups = [...document.querySelectorAll('.nav-group')];
  const clearTimers = () => { clearTimeout(_navHoverT); clearTimeout(_navOpenT); _navHoverT = _navOpenT = null; };
  const closeAll = () => { clearTimers(); groups.forEach((g) => g.classList.remove('open')); };
  const openOnly = (g) => { groups.forEach((x) => x.classList.toggle('open', x === g)); };
  groups.forEach((g) => {
    const trig = g.querySelector('.nav-trig');
    trig.onclick = (e) => {
      e.stopPropagation(); clearTimers();
      const was = g.classList.contains('open');
      if (was) g.classList.remove('open'); else openOnly(g);
    };
    g.onmouseenter = () => {
      clearTimeout(_navHoverT); _navHoverT = null;
      if (g.classList.contains('open')) return;
      // Nothing open yet → open immediately (it feels responsive). Something else
      // open → require the pointer to REST here, so a pass-through cannot swap it.
      const someoneOpen = groups.some((x) => x.classList.contains('open'));
      clearTimeout(_navOpenT);
      if (!someoneOpen) openOnly(g);
      else _navOpenT = setTimeout(() => openOnly(g), 220);
    };
    g.onmouseleave = () => {
      clearTimeout(_navOpenT); _navOpenT = null;
      clearTimeout(_navHoverT);
      _navHoverT = setTimeout(() => g.classList.remove('open'), 280);
    };
    g.querySelectorAll('a').forEach((a) => a.onclick = () => closeAll());
  });
  document.addEventListener('click', closeAll);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAll(); });
}

const platMeta = {
  codeforces: { c: '#3b82f6', s: 'CF' }, atcoder: { c: '#9aa4b2', s: 'AtC' }, leetcode: { c: '#f59e2f', s: 'LC' },
  gfg: { c: '#41b06a', s: 'GFG' }, codechef: { c: '#b07a4a', s: 'CC' }, github: { c: '#9aa4b2', s: 'GH' },
  lab: { c: '#a98bff', s: 'LAB' }, hackerrank: { c: '#41b06a', s: 'HR' }, hackerearth: { c: '#3b82f6', s: 'HE' },
  topcoder: { c: '#e0533d', s: 'TC' }, google: { c: '#4285f4', s: 'G' },
};
const pmeta = (p) => platMeta[p] || { c: 'var(--dim)', s: (p || '?').slice(0, 3).toUpperCase() };
function platBadge(p) { const m = pmeta(p); return `<span class="plat" style="color:${m.c}">${m.s}</span>`; }

// Knowledge-domain identity (glyph + accent) → gives Learn/Cyber a coherent, coder-native
// visual language instead of anonymous grey cards.
const DOMAIN_META = {
  dsa: { icon: 'layers', color: '#37d693', label: 'DSA & Algorithms', short: 'DSA' },
  os: { icon: 'cpu', color: '#42b6ff', label: 'Operating Systems', short: 'OS' },
  dbms: { icon: 'database', color: '#a98bff', label: 'Databases', short: 'DBMS' },
  cn: { icon: 'network', color: '#f0b429', label: 'Computer Networks', short: 'Networks' },
  oop: { icon: 'boxes', color: '#f2545b', label: 'OOP & Design', short: 'OOP' },
  lang: { icon: 'code', color: '#18b0b8', label: 'Languages', short: 'Languages' },
  cyber: { icon: 'cyber', color: '#ff5f7e', label: 'Security', short: 'Security' },
  systemdesign: { icon: 'list', color: '#f59e2f', label: 'System Design', short: 'System Design' },
  'system-design': { icon: 'list', color: '#f59e2f', label: 'System Design', short: 'System Design' },
  webdev: { icon: 'globe', color: '#f472b6', label: 'Web Development', short: 'Web Dev' },
  devops: { icon: 'infinity', color: '#38bdf8', label: 'DevOps & Cloud', short: 'DevOps' },
  aiml: { icon: 'brain', color: '#facc15', label: 'AI & Machine Learning', short: 'AI/ML' },
  core: { icon: 'grid', color: '#5eead4', label: 'Core CS Subjects', short: 'Core CS' },
  aptitude: { icon: 'bulb', color: '#ff9e64', label: 'Aptitude & Reasoning', short: 'Aptitude' },
  tools: { icon: 'terminal', color: '#9ece6a', label: 'Developer Tools', short: 'Tools' },
};
const dmeta = (d) => DOMAIN_META[d] || { icon: 'dot', color: 'var(--accent)', label: humanize(d) };
// Slug/enum → human label: "dynamic-programming" → "Dynamic Programming", "two_pointers" → "Two Pointers".
// Known CS acronyms stay upper-case. Used wherever a raw tag/topic/difficulty/level would otherwise show.
const ACRONYMS = { dp: 'DP', dsa: 'DSA', bfs: 'BFS', dfs: 'DFS', dsu: 'DSU', lca: 'LCA', gcd: 'GCD', lcm: 'LCM', kmp: 'KMP', bit: 'BIT', mst: 'MST', scc: 'SCC', fft: 'FFT', ntt: 'NTT', mex: 'MEX', os: 'OS', dbms: 'DBMS', cn: 'CN', oop: 'OOP', sql: 'SQL', nosql: 'NoSQL', api: 'API', io: 'IO', ml: 'ML', ai: 'AI', cpu: 'CPU', gpu: 'GPU', ram: 'RAM', tcp: 'TCP', udp: 'UDP', http: 'HTTP', https: 'HTTPS', ip: 'IP', dns: 'DNS', ctf: 'CTF', xss: 'XSS', csrf: 'CSRF', ssrf: 'SSRF', idor: 'IDOR', jwt: 'JWT', rsa: 'RSA', aes: 'AES', ssti: 'SSTI', url: 'URL', json: 'JSON', html: 'HTML', css: 'CSS', regex: 'Regex' };
function humanize(s) {
  if (s == null || s === '') return '';
  const str = String(s).trim();
  // Only rewrite raw slugs (lowercase words joined by - or _). Anything already containing
  // spaces, capitals or punctuation (e.g. "Hashing / Hash Maps", "Union-Find (DSU)") is an
  // intentional display label — leave it exactly as authored.
  if (!/^[a-z0-9]+([-_][a-z0-9]+)*$/.test(str)) return str;
  return str.split(/[-_]+/).filter(Boolean)
    .map((w) => ACRONYMS[w] || w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}
// Concise, human domain name for chips/headers (falls back to humanize for unknown slugs).
const domLabel = (d) => DOMAIN_META[d]?.short || DOMAIN_META[d]?.label || humanize(d);
function secHead(domain, count) { const m = dmeta(domain); return `<div class="sec-head" style="--dcol:${m.color}"><span class="di">${icon(m.icon, 15)}</span> ${esc(m.label)}<span class="ln"></span>${count != null ? `<span class="ct">${count}</span>` : ''}</div>`; }
// CTF category identity for the Cyber Range (glyph + accent per challenge class).
const CYBER_CAT_META = {
  web: { icon: 'globe', color: '#42b6ff', label: 'Web exploitation' },
  crypto: { icon: 'key', color: '#a98bff', label: 'Cryptography' },
  forensics: { icon: 'magnifier', color: '#f0b429', label: 'Forensics' },
  reversing: { icon: 'rotate', color: '#f2545b', label: 'Reverse engineering' },
  mobile: { icon: 'phone', color: '#3ddc84', label: 'Mobile / Android' },
  pwn: { icon: 'zap', color: '#ff5f7e', label: 'Binary / logic exploitation' },
  network: { icon: 'network', color: '#18b0b8', label: 'Network / protocols' },
  recon: { icon: 'crosshair', color: '#56cfe1', label: 'Recon & enumeration' },
  osint: { icon: 'eye', color: '#37d693', label: 'OSINT / recon' },
  stego: { icon: 'image', color: '#b15cf0', label: 'Steganography' },
  cloud: { icon: 'cloud', color: '#3b82f6', label: 'Cloud misconfig' },
  webdev: { icon: 'globe', color: '#f472b6', label: 'Web dev' },
  devops: { icon: 'infinity', color: '#38bdf8', label: 'DevOps' },
  ml: { icon: 'brain', color: '#facc15', label: 'Machine learning' },
  misc: { icon: 'dot', color: '#9aa4b2', label: 'Misc' },
};
const cmeta = (c) => CYBER_CAT_META[c] || { icon: 'dot', color: 'var(--accent)', label: c };
function secHeadC(cat, count) { const m = cmeta(cat); return `<div class="sec-head" style="--dcol:${m.color}"><span class="di">${icon(m.icon, 15)}</span> ${esc(m.label)}<span class="ln"></span>${count != null ? `<span class="ct">${count} lab${count > 1 ? 's' : ''}</span>` : ''}</div>`; }

function rankColor(r) {
  if (r == null) return 'var(--dim)';
  if (r < 1200) return 'var(--r-gray)'; if (r < 1400) return 'var(--r-green)'; if (r < 1600) return 'var(--r-cyan)';
  if (r < 1900) return 'var(--r-blue)'; if (r < 2100) return 'var(--r-violet)'; if (r < 2400) return 'var(--r-orange)';
  return 'var(--r-red)';
}
function relFuture(ms) { if (ms <= 0) return 'now'; const m = Math.floor(ms / 6e4), h = Math.floor(m / 60), d = Math.floor(h / 24); return d ? `in ${d}d ${h % 24}h` : h ? `in ${h}h ${m % 60}m` : `in ${m}m`; }
function relPast(iso) { const ms = Date.now() - new Date(iso).getTime(); if (ms < 60000) return 'just now'; const m = Math.floor(ms / 6e4), h = Math.floor(m / 60), d = Math.floor(h / 24); return d ? `${d}d ago` : h ? `${h}h ago` : `${m}m ago`; }
const dateStr = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const vdClass = (v) => v === 'OK' ? 'vd-ok' : ['WRONG_ANSWER', 'TLE', 'MLE', 'RTE', 'CE', 'ILE', 'OLE'].includes(v) ? 'vd-bad' : 'vd-other';

// ── Markdown ───────────────────────────────────────────────────────────────
// A real block parser: GFM tables, blockquotes & callouts, nested + task lists,
// rules, images, anchored headings, and fenced code that carries its language.
// The corpus already contains 63 tables and 12 blockquotes that the previous
// line-at-a-time renderer silently mangled into paragraphs — this reads them.
const LANG_ALIAS = { js: 'javascript', ts: 'typescript', py: 'python', 'c++': 'cpp', cxx: 'cpp', cs: 'csharp', 'c#': 'csharp', sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', yml: 'yaml', golang: 'go', rs: 'rust', kt: 'kotlin', plaintext: 'text', txt: 'text' };
const LANG_LABEL = { javascript: 'JavaScript', typescript: 'TypeScript', python: 'Python', cpp: 'C++', c: 'C', java: 'Java', go: 'Go', rust: 'Rust', bash: 'Bash', sql: 'SQL', json: 'JSON', html: 'HTML', css: 'CSS', yaml: 'YAML', jsx: 'JSX', tsx: 'TSX', php: 'PHP', kotlin: 'Kotlin', csharp: 'C#', ruby: 'Ruby', swift: 'Swift', dockerfile: 'Dockerfile', xml: 'XML', text: 'Text', smali: 'Smali', hcl: 'HCL', toml: 'TOML', http: 'HTTP', makefile: 'Makefile', nginx: 'nginx', mermaid: 'Diagram', yara: 'YARA', cmake: 'CMake', diff: 'Diff' };
// Only these count as "the same program written in another language", so only
// these get merged into a GfG-style multi-language tab group.
const PROG_LANGS = new Set(['python', 'cpp', 'c', 'java', 'javascript', 'typescript', 'go', 'rust', 'csharp', 'kotlin', 'ruby', 'php', 'swift']);
const normLang = (l) => { const k = String(l || '').trim().toLowerCase(); return LANG_ALIAS[k] || k; };
const langLabel = (l) => LANG_LABEL[l] || (l ? l.charAt(0).toUpperCase() + l.slice(1) : 'Code');

// Inline formatting. Code spans are lifted out first so nothing reformats inside them.
function mdInline(t) {
  const spans = [];
  let s = String(t ?? '').replace(/`([^`]+)`/g, (m, c) => { spans.push(c); return `\u0000${spans.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+[^)]*)?\)/g, (m, alt, src) => `<img src="${src}" alt="${alt}" loading="lazy">`)
    .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+[^)]*)?\)/g, (m, txt, href) =>
      `<a href="${href}"${/^https?:/i.test(href) ? ' target="_blank" rel="noopener"' : ''}>${txt}</a>`)
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (m, i) => `<code>${esc(spans[+i])}</code>`);
}

const slugifyHeading = (t) => String(t).toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60);
const TABLE_DELIM = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const splitRow = (r) => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
// Blockquotes that open with a bold keyword become coloured callouts, the way a
// good article separates an aside from the argument.
const CALLOUT = { note: 'note', tip: 'tip', info: 'note', warning: 'warn', caution: 'warn', important: 'important', gotcha: 'warn', pitfall: 'warn', remember: 'important', 'key idea': 'important', example: 'note' };

// Parse markdown into a flat block list. Kept separate from rendering so the
// article view can post-process (group code tabs, build a table of contents).
function mdBlocks(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  const out = []; let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // fenced code
    const f = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9+#._-]*)/.exec(line);
    if (f) {
      const ch = f[1][0], n = f[1].length, close = new RegExp('^\\s*\\' + ch + '{' + n + ',}\\s*$');
      const buf = []; i++;
      while (i < lines.length && !close.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      out.push({ t: 'code', lang: normLang(f[2]), code: buf.join('\n') });
      continue;
    }
    // heading
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { out.push({ t: 'h', level: h[1].length, text: h[2].replace(/\s*#+\s*$/, '') }); i++; continue; }
    // horizontal rule
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { out.push({ t: 'hr' }); i++; continue; }
    // display math — $$…$$, \[…\], or a bare \begin{align|equation|…}. These
    // delimiters are unambiguous (unlike a lone $, which in this corpus is
    // currency / $MFT / bcrypt $2b$ — never math), so they compile to a figure.
    const dm = /^\s*(\$\$|\\\[)/.exec(line) || /^\s*\\begin\{(align|alignat|gather|multline|equation|aligned|array|cases|[bBpvV]?matrix)\*?\}/.exec(line);
    if (dm) {
      const closeRe = line.trimStart().startsWith('$$') ? /\$\$\s*$/
        : line.trimStart().startsWith('\\[') ? /\\\]\s*$/
          : /\\end\{(align|alignat|gather|multline|equation|aligned|array|cases|[bBpvV]?matrix)\*?\}\s*$/;
      const buf = [line]; let done = closeRe.test(line) && !/^\s*(\$\$|\\\[)\s*$/.test(line);
      while (!done && i + 1 < lines.length) { i++; buf.push(lines[i]); if (closeRe.test(lines[i])) { done = true; } }
      i++;
      let src = buf.join('\n').trim();
      src = src.replace(/^\$\$/, '').replace(/\$\$$/, '').replace(/^\\\[/, '').replace(/\\\]$/, '').trim();
      out.push({ t: 'code', lang: 'math', code: src });
      continue;
    }
    // table: a pipe row immediately followed by a delimiter row
    if (line.includes('|') && i + 1 < lines.length && TABLE_DELIM.test(lines[i + 1])) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left');
      i += 2; const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { rows.push(splitRow(lines[i])); i++; }
      out.push({ t: 'table', head, align, rows });
      continue;
    }
    // blockquote / callout
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && (/^\s*>/.test(lines[i]) || (buf.length && lines[i].trim() && !/^\s*(#{1,6}\s|```|~~~)/.test(lines[i])))) {
        buf.push(lines[i].replace(/^\s*>\s?/, '')); i++;
      }
      const body = buf.join('\n');
      const kw = /^\*\*([^*:]+):?\*\*:?\s*/.exec(body);
      const kind = kw ? CALLOUT[kw[1].trim().toLowerCase()] : null;
      out.push(kind
        ? { t: 'callout', kind, title: kw[1].trim(), body: body.slice(kw[0].length) }
        : { t: 'quote', body });
      continue;
    }
    // list (ordered or unordered, indentation-nested, with task-list support)
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (li) {
      const items = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (m) { items.push({ indent: m[1].replace(/\t/g, '  ').length, ord: /\d/.test(m[2]), text: m[3] }); i++; continue; }
        // a wrapped continuation line belongs to the previous item
        if (items.length && lines[i].trim() && /^\s{2,}\S/.test(lines[i])) { items[items.length - 1].text += ' ' + lines[i].trim(); i++; continue; }
        break;
      }
      out.push({ t: 'list', items });
      continue;
    }
    // paragraph — soft-wrapped lines join into one
    const buf = [];
    while (i < lines.length && lines[i].trim()
      && !/^\s*(#{1,6}\s|>|```|~~~|([-*+]|\d+[.)])\s)/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && TABLE_DELIM.test(lines[i + 1]))) { buf.push(lines[i].trim()); i++; }
    if (buf.length) out.push({ t: 'p', text: buf.join(' ') }); else i++;
  }
  return out;
}

// Render a nested list from the flat item stream (indent drives depth).
function renderList(items) {
  let html = '', stack = [];
  const open = (ord) => { stack.push(ord ? 'ol' : 'ul'); html += ord ? '<ol>' : '<ul>'; };
  const close = () => { html += `</${stack.pop()}>`; };
  let prevIndent = -1;
  for (const it of items) {
    if (!stack.length) open(it.ord);
    else if (it.indent > prevIndent + 1) { html = html.replace(/<\/li>$/, ''); open(it.ord); }
    else { while (stack.length > 1 && it.indent < prevIndent - 1) { close(); html += '</li>'; } }
    const task = /^\[([ xX])\]\s+(.*)$/.exec(it.text);
    const body = task
      ? `<span class="md-task${task[1] === ' ' ? '' : ' on'}">${task[1] === ' ' ? '' : icon('check', 12)}</span>${mdInline(task[2])}`
      : mdInline(it.text);
    html += `<li${task ? ' class="task"' : ''}>${body}</li>`;
    prevIndent = it.indent;
  }
  while (stack.length) close();
  return html;
}

// Render blocks to HTML. `opts.headings` (an array) collects {id,level,text} for a TOC.
function renderBlocks(blocks, opts = {}) {
  let html = '';
  for (const b of blocks) {
    switch (b.t) {
      case 'h': {
        const id = slugifyHeading(b.text);
        if (opts.headings && b.level <= 3) opts.headings.push({ id, level: b.level, text: b.text });
        const lv = Math.min(6, b.level);
        html += `<h${lv} id="${esc(id)}" class="md-h"><a class="md-anchor" href="#${esc(id)}" aria-label="Link to section">#</a>${mdInline(b.text)}</h${lv}>`;
        break;
      }
      case 'p': html += `<p>${mdInline(b.text)}</p>`; break;
      case 'hr': html += '<hr class="md-hr">'; break;
      case 'list': html += renderList(b.items); break;
      case 'quote': html += `<blockquote class="md-quote">${renderBlocks(mdBlocks(b.body), opts)}</blockquote>`; break;
      case 'callout':
        html += `<div class="callout ${b.kind}"><div class="callout-h">${icon(b.kind === 'tip' ? 'bulb' : b.kind === 'warn' ? 'flag' : 'spark', 15)}${esc(b.title)}</div><div class="callout-b">${renderBlocks(mdBlocks(b.body), opts)}</div></div>`;
        break;
      case 'table':
        html += `<div class="tbl-wrap md-tbl"><table><thead><tr>${b.head.map((c, j) => `<th style="text-align:${b.align[j] || 'left'}">${mdInline(c)}</th>`).join('')}</tr></thead><tbody>`
          + b.rows.map((r) => `<tr>${b.head.map((_, j) => `<td style="text-align:${b.align[j] || 'left'}">${mdInline(r[j] ?? '')}</td>`).join('')}</tr>`).join('')
          + '</tbody></table></div>';
        break;
      case 'code': html += codeBlockHtml(b.lang, b.code); break;
      case 'codetabs': html += codeTabsHtml(b.variants); break;
      default: break;
    }
  }
  return html;
}

let _codeUid = 0;
// A single code block: language chip + copy button + highlighted body.
// ~850 blocks in the corpus carry no language tag. They are not code: they are
// shell sessions, protocol dumps, worked traces, ASCII diagrams, formulas and
// output samples. Labelling all of them "Code" and syntax-highlighting them as
// if they were a program is what made those cells look broken. Sniff what the
// block actually is, label it honestly, and skip highlighting where it would
// only add noise.
function sniffBlock(code) {
  const src = String(code || '');
  const lines = src.split('\n').filter((l) => l.trim());
  if (!lines.length) return { label: 'Example', hl: false };
  const first = lines[0].trim();
  if (lines.filter((l) => /^\s*[$#>]\s+\S/.test(l)).length >= Math.max(1, lines.length * 0.3))
    return { label: 'Terminal', hl: 'bash', cls: 'is-term' };
  if (/^(HTTP\/\d|GET |POST |PUT |DELETE |HEAD |PATCH )/.test(first) || /^[A-Za-z-]+:\s.+$/.test(first) && /^HTTP\//m.test(src))
    return { label: 'HTTP', hl: false, cls: 'is-wire' };
  // Box-drawing, arrows and pipe art: a diagram, so never highlight it.
  const artChars = (src.match(/[│─┌┐└┘├┤┬┴┼╔╗╚╝║═▲▼◄►^|+\-\\/]/g) || []).length;
  if (artChars > src.length * 0.12 && /\n/.test(src))
    return { label: 'Diagram', hl: false, cls: 'is-art' };
  // A formula/derivation: a few short lines, every one carrying a relation, and
  // no line reading as a sentence. Kept deliberately strict — a false positive
  // centres ordinary output, which looks worse than leaving it flush left.
  const wordy = (l) => (l.match(/\b[A-Za-z]{3,}\b/g) || []).length >= 6;
  const mathy = /[·×÷≈≤≥∑∏√αβγθλμσΘΩ]|\^|_\{|\bO\(/.test(src);
  if (lines.length <= 4
    && (lines.length >= 2 || mathy)          // a lone `sysctl -w x=1` is a command, not a formula
    && lines.every((l) => /[=≈≤≥]|[<>]=?/.test(l))
    && lines.every((l) => l.trim().length <= 62)
    && !lines.some(wordy))
    return { label: 'Formula', hl: false, cls: 'is-formula' };
  return { label: 'Example', hl: false, cls: 'is-out' };
}
// ── Figures: TikZ diagrams and display math, compiled server-side ──────────
// A ```tikz or ```math fence becomes a real vector figure rather than a wall of
// LaTeX source. Rendering is lazy (only when scrolled near) and degrades to the
// source as a code block if the server has no TeX toolchain — an article must
// never break because a diagram could not be built.
const FIGURE_LANGS = { tikz: 'tikz', latex: 'tikz', math: 'math', tex: 'tikz' };
function figureHtml(kind, source) {
  const id = 'fig' + (++_codeUid);
  return `<figure class="figblock ${kind === 'math' ? 'is-math' : ''}" id="${id}" data-kind="${esc(kind)}">
    <div class="fig-slot"><span class="fig-pending">${icon('image', 16)} rendering…</span></div>
    <script type="text/x-praxis-figure">${esc(source)}</script>
  </figure>`;
  // NOTE: the source is HTML-escaped going in and MUST be unescaped coming out.
  // Script content is raw text, so the parser does not decode entities for us —
  // `[>=Stealth]` reaches LaTeX as `[&gt;=Stealth]` and pgfkeys rejects it.

}
// ── Downloading a figure ────────────────────────────────────────────────────
// Every picture on the site is a real vector file the reader can keep — for slides,
// for notes, for a print-out. SVG is what the server produced, so SVG is what is
// handed over unaltered; the .tex source goes with it, because a figure you cannot
// edit is only half a figure.
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  // Revoke late: Firefox cancels an in-flight download if the object URL dies too soon.
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
/** A filename that survives every filesystem, derived from the caption. */
function fileSlug(s, fallback) {
  const t = String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return t || fallback || 'figure';
}
function downloadTex(source, name) {
  saveBlob(new Blob([String(source || '')], { type: 'application/x-tex' }), `${fileSlug(name)}.tex`);
}
/**
 * Download the rendered SVG behind a figure URL.
 *
 * Two shapes reach here: `/api/figures/<hash>.svg` and, when the server's cache directory
 * was unwritable, an inline `data:` URI. Both are fetchable, so one path handles both —
 * and a failed fetch must say so rather than silently produce nothing.
 */
async function downloadFigure(url, name) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    saveBlob(await res.blob(), `${fileSlug(name)}.svg`);
  } catch (e) {
    toast(`Could not download the figure — ${e && e.message ? e.message : 'the image could not be fetched'}.`, 'err');
  }
}
// LaTeX source is handed to the download button BY REFERENCE, not stuffed into a data-
// attribute. A tikzpicture is multi-line and full of backslashes and braces; round-tripping
// it through HTML escaping to get it back out again is a class of bug with no upside.
const _texSrc = new Map();
function texRef(source) { const k = 'tx' + (++_codeUid); _texSrc.set(k, String(source || '')); return k; }
// Delegated so it covers figures rendered into articles, previews, and the Studio strip alike.
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-figdl]');
  if (b) { e.preventDefault(); downloadFigure(b.dataset.figdl, b.dataset.figname || 'figure'); return; }
  const t = e.target.closest('[data-texdl]');
  if (!t) return;
  e.preventDefault();
  const src = _texSrc.get(t.dataset.texdl);
  if (!src) { toast('The LaTeX source for that figure is no longer in memory — reload the page.', 'err'); return; }
  downloadTex(src, t.dataset.figname || 'figure');
});

// Render every figure on the page as it comes into view.
function bindFigures(root) {
  const scope = root || view();
  const blocks = [...scope.querySelectorAll('.figblock:not([data-done])')];
  if (!blocks.length) return;
  const render = async (el) => {
    if (el.dataset.done) return;
    el.dataset.done = '1';
    const src = el.querySelector('script[type="text/x-praxis-figure"]');
    const source = src ? unesc(src.textContent) : '';
    const slot = el.querySelector('.fig-slot');
    const r = await post('/api/figures', { kind: el.dataset.kind, source });
    if (r && r.url) {
      const cap = el.previousElementSibling && /^figure\b/i.test(el.previousElementSibling.textContent || '')
        ? el.previousElementSibling.textContent : el.dataset.kind;
      slot.innerHTML = `<img src="${esc(r.url)}" alt="${el.dataset.kind === 'math' ? 'Equation' : 'Diagram'}" loading="lazy">`
        + `<div class="fig-tools">`
        + `<button type="button" class="fig-dl" data-figdl="${esc(r.url)}" data-figname="${esc(cap)}" title="Download this figure as SVG">${icon('download', 13)}<span>SVG</span></button>`
        + `<button type="button" class="fig-dl" data-texdl="${texRef(source)}" data-figname="${esc(cap)}" title="Download the LaTeX source">${icon('download', 13)}<span>.tex</span></button>`
        + `</div>`;
      return;
    }
    // No TeX, a bad diagram, or a timeout: show the source instead of an error
    // box, so the reader still gets the content the author wrote.
    el.classList.add('fig-fallback');
    const why = r && r.unavailable
      ? 'Diagram rendering is not available on this server.'
      : (r && r.error) ? r.error : 'Could not render this figure.';
    // Render the source as a PLAIN code block. Passing 'tikz'/'latex' to
    // codeBlockHtml would re-enter FIGURE_LANGS and emit another .figblock —
    // created after bindFigures already ran, so it would never bind and the
    // reader would get a stuck "rendering…" placeholder instead of the source
    // we promised them.
    const id = 'fb' + (++_codeUid);
    slot.innerHTML = `<div class="fig-why">${icon('warn', 13)} ${esc(why)}</div>`
      + `<figure class="codeblock untagged"><figcaption class="cb-bar">`
      + `<span class="cb-lang">${el.dataset.kind === 'math' ? 'Math source' : 'Diagram source'}</span>`
      + `<span class="cb-grow"></span>`
      + `<button class="cb-copy" data-copy="${id}" type="button">${icon('copy', 13)}<span>Copy</span></button>`
      + `</figcaption><pre class="cb-pre"><code id="${id}">${esc(source)}</code></pre></figure>`;
  };
  if (!('IntersectionObserver' in window)) { blocks.forEach(render); return; }
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => { if (e.isIntersecting) { io.unobserve(e.target); render(e.target); } });
  }, { rootMargin: '400px' });
  blocks.forEach((b) => io.observe(b));
}

function codeBlockHtml(lang, code) {
  // A figure language is a *drawing*, not a listing — hand it to the renderer.
  if (FIGURE_LANGS[lang]) return figureHtml(FIGURE_LANGS[lang], code);
  const id = 'cb' + (++_codeUid);
  const sniff = lang ? null : sniffBlock(code);
  const label = lang ? langLabel(lang) : sniff.label;
  const hlLang = lang || (sniff.hl || null);
  const body = hlLang ? highlightCode(code, hlLang) : esc(code);
  const cls = sniff && sniff.cls ? ' ' + sniff.cls : '';
  return `<figure class="codeblock${lang ? '' : ' untagged'}${cls}" data-lang="${esc(lang || '')}">
    <figcaption class="cb-bar"><span class="cb-lang">${esc(label)}</span><span class="cb-grow"></span>
      <button class="cb-copy" data-copy="${id}" type="button">${icon('copy', 13)}<span>Copy</span></button></figcaption>
    <pre class="cb-pre"><code id="${id}" class="lang-${esc(lang || 'text')}">${body}</code></pre></figure>`;
}
// The GeeksforGeeks move: one concept, the same program in every language,
// switchable in place instead of scrolled past.
function codeTabsHtml(variants) {
  const gid = 'ct' + (++_codeUid);
  return `<figure class="codeblock codetabs" data-tabs="${gid}">
    <figcaption class="cb-bar"><span class="cb-tabs">${variants.map((v, k) =>
      `<button type="button" class="cb-tab${k === 0 ? ' on' : ''}" data-g="${gid}" data-k="${k}">${esc(langLabel(v.lang))}</button>`).join('')}</span>
      <span class="cb-grow"></span><button class="cb-copy" data-copy="${gid}-0" type="button">${icon('copy', 13)}<span>Copy</span></button></figcaption>
    ${variants.map((v, k) => `<pre class="cb-pre cb-panel${k === 0 ? ' on' : ''}" data-g="${gid}" data-k="${k}"><code id="${gid}-${k}" class="lang-${esc(v.lang)}">${highlightCode(v.code, v.lang)}</code></pre>`).join('')}
  </figure>`;
}

// Fold runs of consecutive code blocks in different programming languages into
// one tabbed widget. Authoring stays plain markdown: put the C++ fence right
// after the Python fence and they become tabs.
function groupCodeTabs(blocks) {
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.t !== 'code' || !PROG_LANGS.has(b.lang)) { out.push(b); continue; }
    const run = [b]; const seen = new Set([b.lang]);
    let j = i + 1;
    while (j < blocks.length && blocks[j].t === 'code' && PROG_LANGS.has(blocks[j].lang) && !seen.has(blocks[j].lang)) {
      seen.add(blocks[j].lang); run.push(blocks[j]); j++;
    }
    if (run.length > 1) { out.push({ t: 'codetabs', variants: run.map((x) => ({ lang: x.lang, code: x.code })) }); i = j - 1; }
    else out.push(b);
  }
  return out;
}

// Public entry points. `md()` keeps the old signature (chat bubbles, briefs,
// guides); `mdArticle()` additionally returns the heading outline for a TOC.
function md(src) { return renderBlocks(groupCodeTabs(mdBlocks(src))); }
function mdArticle(src) {
  const headings = [];
  const html = renderBlocks(groupCodeTabs(mdBlocks(src)), { headings });
  return { html, headings };
}

// Show tab `k` of code-tab group `g`. The ONLY place that switches a group, because the
// copy button's target has to move with the visible panel — a click handler and a separate
// restore path each doing three of the four steps is how Copy ended up pinned to panel 0
// while a different language was on screen.
function showCodeTab(g, k) {
  document.querySelectorAll(`.cb-tab[data-g="${g}"]`).forEach((t) => t.classList.toggle('on', t.dataset.k === k));
  document.querySelectorAll(`.cb-panel[data-g="${g}"]`).forEach((p) => p.classList.toggle('on', p.dataset.k === k));
  document.querySelectorAll(`.codetabs[data-tabs="${g}"] .cb-copy`).forEach((cp) => { cp.dataset.copy = `${g}-${k}`; });
}

// Re-select the reader's preferred language in every code-tab group on the page.
function restoreCodeLang() {
  let want = null; try { want = localStorage.getItem('praxis_code_lang'); } catch { /* ignore */ }
  if (!want) return;
  const groups = new Set([...document.querySelectorAll('.cb-tab')].map((t) => t.dataset.g));
  groups.forEach((g) => {
    const t = [...document.querySelectorAll(`.cb-tab[data-g="${g}"]`)].find((x) => x.textContent.trim() === want);
    if (!t || t.classList.contains('on')) return;
    showCodeTab(g, t.dataset.k);
  });
}

// Delegated behaviour for rendered markdown: copy buttons + language tabs.
document.addEventListener('click', (e) => {
  const cp = e.target.closest('.cb-copy');
  if (cp) {
    const el = document.getElementById(cp.dataset.copy); if (!el) return;
    navigator.clipboard?.writeText(el.textContent || '').then(() => {
      const lab = cp.querySelector('span'); if (!lab) return;
      lab.textContent = 'Copied'; cp.classList.add('done');
      setTimeout(() => { lab.textContent = 'Copy'; cp.classList.remove('done'); }, 1400);
    });
    return;
  }
  const tab = e.target.closest('.cb-tab');
  if (tab) {
    showCodeTab(tab.dataset.g, tab.dataset.k);
    // Only this block switches. Ganging every block on the page together made
    // it impossible to compare two languages side by side while reading, and
    // silently moved code the reader had already scrolled past. The Settings
    // preference still chooses which language each block *opens* on.
  }
});

// ── Article reader overlay (title heading + Prev/Next + keyboard nav) ─────────
let _readerKey = null;
function openReader(list, index) {
  let i = index;
  const close = () => { const o = $('readerOverlay'); if (o) o.remove(); if (_readerKey) { document.removeEventListener('keydown', _readerKey); _readerKey = null; } };
  const go = (d) => { const ni = i + d; if (ni >= 0 && ni < list.length) { i = ni; render(); } };
  const render = () => {
    const it = list[i]; if (!it) return;
    let o = $('readerOverlay');
    if (!o) { o = document.createElement('div'); o.id = 'readerOverlay'; o.className = 'reader-overlay'; document.body.appendChild(o); o.onclick = (e) => { if (e.target === o) close(); }; }
    o.innerHTML = `<div class="reader-modal">
      <div class="reader-bar"><span class="mono faint">Article ${i + 1} / ${list.length}</span><span class="grow"></span><button class="btn ghost sm" id="rdrFig" title="Draw new LaTeX/TikZ figures for this article">${icon('spark', 14)} ${figuresIn(it.body) ? 'Add another diagram' : 'Add a diagram'}</button><button class="btn ghost sm" id="rdrCf" title="Describe a figure in your own words, preview it, then add it">${icon('image', 14)} Custom figure</button><button class="icon-btn" id="rdrClose" aria-label="Close">${icon('x', 16)}</button></div>
      <div class="reader-scroll"><article class="reader wide"><h1 class="reader-h1">${esc(it.title)}</h1>${(it.topic || it.domain) ? `<div class="mono faint" style="font-size:.74rem;margin:0 0 14px">${esc(it.domain || '')}${it.topic ? ' · ' + esc(it.topic) : ''}</div>` : ''}<div id="rdrFigOut"></div><div id="rdrCfMount" hidden></div>${md(it.body || '')}</article></div>
      <div class="reader-nav"><button class="btn ghost" id="rdrPrev"${i <= 0 ? ' disabled' : ''}>← Prev</button><span class="grow"></span><span class="mono faint" style="font-size:.72rem">Esc to close · ← → to page</span><span class="grow"></span><button class="btn" id="rdrNext"${i >= list.length - 1 ? ' disabled' : ''}>Next →</button></div>
    </div>`;
    o.querySelector('.reader-scroll').scrollTop = 0;
    // The overlay renders its own markdown, so it must bind its own figures — otherwise
    // every ```tikz fence in a text resource sits at "rendering…" forever.
    bindFigures(o);
    $('rdrClose').onclick = close; $('rdrPrev').onclick = () => go(-1); $('rdrNext').onclick = () => go(1);
    $('rdrFig').onclick = () => addDiagrams(it.id, {
      target: 'resource', btn: $('rdrFig'), out: $('rdrFigOut'),
      // Re-render in place from the row we hold, refreshed from the server.
      refresh: async () => {
        const fresh = ((await api('/api/resources')).resources || []).find((x) => Number(x.id) === Number(it.id));
        if (fresh && fresh.body) { it.body = fresh.body; render(); }
      },
    });
    $('rdrCf').onclick = () => toggleFigurePanel($('rdrCfMount'), {
      target: 'resource', targetId: Number(it.id), title: it.title,
      // The overlay owns its markdown, so re-render the whole article from the fresh body.
      onInserted: async () => {
        const fresh = ((await api('/api/resources')).resources || []).find((x) => Number(x.id) === Number(it.id));
        if (fresh && fresh.body) { it.body = fresh.body; render(); }
      },
    });
  };
  if (_readerKey) document.removeEventListener('keydown', _readerKey);
  _readerKey = (e) => { if (e.key === 'Escape') close(); else if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1); };
  document.addEventListener('keydown', _readerKey);
  render();
}

// ── heatmap (with per-platform hover tooltip + month labels) ──────────────
function heatLevel(c) { return c === 0 ? 0 : c <= 2 ? 1 : c <= 5 ? 2 : c <= 9 ? 3 : 4; }
function heatmap(cells) {
  const map = new Map(cells.map((c) => [c.date, c]));
  const SIZE = 12, GAP = 3, STEP = SIZE + GAP, TOP = 18, LEFT = 26;
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const start = new Date(today); start.setUTCDate(start.getUTCDate() - 364); start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  const rects = [], months = []; let lastMonth = -1, col = 0;
  for (let d = new Date(start); d <= today; d.setUTCDate(d.getUTCDate() + 1)) {
    const iso = d.toISOString().slice(0, 10), dow = d.getUTCDay();
    col = Math.round((d - start) / 864e5 / 7);
    const cell = map.get(iso), count = cell ? cell.count : 0;
    const x = LEFT + col * STEP, y = TOP + dow * STEP;
    rects.push(`<rect class="heat-cell" data-date="${iso}" x="${x}" y="${y}" width="${SIZE}" height="${SIZE}" rx="2.5" fill="var(--h${heatLevel(count)})"></rect>`);
    if (dow === 0) { const m = d.getUTCMonth(); if (m !== lastMonth) { months.push(`<text x="${x}" y="${TOP - 6}" font-size="10" fill="var(--faint)">${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m]}</text>`); lastMonth = m; } }
  }
  const dows = [[1, 'Mon'], [3, 'Wed'], [5, 'Fri']].map(([i, t]) => `<text x="0" y="${TOP + i * STEP + SIZE - 2}" font-size="9" fill="var(--faint)">${t}</text>`).join('');
  const w = LEFT + (col + 1) * STEP + 4, h = TOP + 7 * STEP + 4;
  return { svg: `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="activity heatmap">${months.join('')}${dows}${rects.join('')}</svg>`, map };
}
function bindHeat(root, map) {
  const tip = $('tip');
  root.querySelectorAll('.heat-cell').forEach((el) => {
    el.addEventListener('mousemove', (e) => {
      const iso = el.dataset.date, cell = map.get(iso);
      const dt = new Date(iso + 'T00:00:00Z').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
      let body = `<div class="d">${dt}</div>`;
      if (!cell || !cell.count) body += `<div class="dim">No submissions</div>`;
      else {
        // `solved` is null when it's unknown (calendar-only day, no stored verdicts) —
        // show just the submission count rather than a misleading "0 solved".
        const solvedTxt = cell.solved == null ? '' : ` · ${cell.solved} solved`;
        body += `<div><b>${cell.count}</b> submission${cell.count > 1 ? 's' : ''}${solvedTxt}</div>`;
        for (const [p, v] of Object.entries(cell.byPlatform || {})) {
          // Always label the unit so a per-platform line is never a bare number. When solved
          // is unknown (calendar-only source like GfG/LeetCode without a cookie) say so, rather
          // than implying 0 solved.
          const unit = v.count === 1 ? 'submission' : 'submissions';
          const detail = v.solved == null ? '' : ` · <b style="color:var(--good)">${v.solved}</b> solved`;
          body += `<div class="pl">${platBadge(p)} <b>${v.count}</b> ${unit}${detail}</div>`;
        }
      }
      tip.innerHTML = body; tip.classList.add('show');
      tip.style.left = e.clientX + 'px'; tip.style.top = e.clientY + 'px';
    });
    el.addEventListener('mouseleave', () => $('tip').classList.remove('show'));
  });
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Month-separated heatmap: one mini month-grid per month in the range.
function heatmapMonths(cells, opts) {
  const map = new Map(cells.map((c) => [c.date, c]));
  const months = [];
  if (opts.year) { for (let m = 0; m < 12; m++) months.push([opts.year, m]); }
  else { const now = new Date(); for (let i = 11; i >= 0; i--) { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)); months.push([d.getUTCFullYear(), d.getUTCMonth()]); } }
  const S = 12, G = 3, ST = S + G;
  // Every month shares the same 6-column viewBox so the fluid CSS scales them all
  // identically (whole year on one line when the screen is wide enough, wrapping otherwise).
  const W = 6 * ST - G, H = 7 * ST + 15 - G;
  const blocks = months.map(([y, m]) => {
    const first = new Date(Date.UTC(y, m, 1)), daysIn = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(), startDow = first.getUTCDay();
    let rects = '';
    for (let day = 1; day <= daysIn; day++) {
      const date = new Date(Date.UTC(y, m, day)), iso = date.toISOString().slice(0, 10), dow = date.getUTCDay(), col = Math.floor((startDow + day - 1) / 7);
      const cell = map.get(iso), count = cell ? cell.count : 0;
      rects += `<rect class="heat-cell" data-date="${iso}" x="${col * ST}" y="${dow * ST + 15}" width="${S}" height="${S}" rx="2.5" fill="var(--h${heatLevel(count)})"></rect>`;
    }
    return `<div class="hm-month"><svg viewBox="0 0 ${W} ${H}"><text x="0" y="10" font-size="10.5" fill="var(--dim)">${MON[m]}${opts.year ? '' : " '" + String(y).slice(2)}</text>${rects}</svg></div>`;
  }).join('');
  return { svg: `<div class="hm-months">${blocks}</div>`, map };
}
let hmLayout = localStorage.getItem('heatLayout') || 'cal';
let hmRange = 'last365';
let _hmForceLabs = false; // Activity view forces cyber labs into the heatmap regardless of the setting.
// Renders the activity heatmap into #hm with range + layout controls (call after the card exists).
async function loadHeat() {
  const hm = $('hm'); if (!hm) return;
  const hq = new URLSearchParams(); if (hmRange !== 'last365') hq.set('year', hmRange); if (labsInStreak() || _hmForceLabs) hq.set('includeLabs', '1');
  const h = await api('/api/heatmap' + (hq.toString() ? '?' + hq : ''));
  const sel = $('hmRange');
  if (sel) {
    const yr = new Date().getFullYear();
    sel.innerHTML = `<option value="last365">Last 12 months</option><option value="${yr}">This year (${yr})</option>` + (h.years || []).filter((y) => y !== yr).map((y) => `<option value="${y}">${y}</option>`).join('');
    sel.value = hmRange;
  }
  const r = hmLayout === 'months' ? heatmapMonths(h.cells || [], hmRange === 'last365' ? {} : { year: Number(hmRange) }) : heatmap(h.cells || []);
  hm.innerHTML = r.svg; bindHeat(hm, r.map);
  document.querySelectorAll('.hmv').forEach((x) => x.classList.toggle('on', x.dataset.v === hmLayout));
}

// ── rating chart ─────────────────────────────────────────────────────────
const BANDS = [[0, 1200, 'var(--r-gray)'], [1200, 1400, 'var(--r-green)'], [1400, 1600, 'var(--r-cyan)'], [1600, 1900, 'var(--r-blue)'], [1900, 2100, 'var(--r-violet)'], [2100, 2400, 'var(--r-orange)'], [2400, 4200, 'var(--r-red)']];
function ratingChart(points) {
  if (!points.length) return '<div class="empty">No rated contests yet on this platform.</div>';
  const W = Math.max(560, points.length * 9), H = 220, P = { t: 12, r: 42, b: 22, l: 12 }, iw = W - P.l - P.r, ih = H - P.t - P.b;
  const rs = points.map((p) => p.rating); let lo = Math.min(...rs), hi = Math.max(...rs); lo = Math.floor((lo - 100) / 100) * 100; hi = Math.ceil((hi + 100) / 100) * 100;
  const ts = points.map((p) => new Date(p.occurredAt).getTime()), t0 = ts[0], t1 = ts.at(-1) || t0 + 1;
  const sx = (t) => P.l + (t1 === t0 ? iw / 2 : ((t - t0) / (t1 - t0)) * iw), sy = (r) => P.t + ih - ((r - lo) / (hi - lo)) * ih;
  const bands = BANDS.filter(([a, b]) => b > lo && a < hi).map(([a, b, c]) => { const yT = sy(Math.min(b, hi)), yB = sy(Math.max(a, lo)); return `<rect x="${P.l}" y="${yT}" width="${iw}" height="${Math.max(0, yB - yT)}" fill="${c}" opacity=".08"/>`; }).join('');
  const line = points.map((p) => `${sx(new Date(p.occurredAt).getTime()).toFixed(1)},${sy(p.rating).toFixed(1)}`).join(' ');
  const ticks = []; for (let r = lo; r <= hi; r += (hi - lo) <= 600 ? 200 : 400) ticks.push(`<line x1="${P.l}" x2="${P.l + iw}" y1="${sy(r)}" y2="${sy(r)}" stroke="var(--line)" stroke-dasharray="2 3"/><text x="${P.l + iw + 6}" y="${sy(r) + 3}" font-size="9" fill="var(--faint)">${r}</text>`);
  const last = points.at(-1), lc = rankColor(last.rating);
  // Interactive markers: one hoverable dot per contest, carrying its data for the tooltip.
  const dots = points.map((p, i) => {
    const cx = sx(new Date(p.occurredAt).getTime()).toFixed(1), cy = sy(p.rating).toFixed(1);
    const isLast = i === points.length - 1;
    return `<circle class="rc-pt" cx="${cx}" cy="${cy}" r="${isLast ? 3.5 : 2.4}" fill="${isLast ? lc : 'var(--surface)'}" stroke="${lc}" stroke-width="1.3"`
      + ` data-name="${esc(p.contestName || p.contestId || 'Contest')}" data-rating="${p.rating}" data-delta="${p.delta ?? ''}" data-rank="${p.rank ?? ''}" data-at="${esc(p.occurredAt)}"></circle>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><defs><linearGradient id="rg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${lc}" stop-opacity=".3"/><stop offset="1" stop-color="${lc}" stop-opacity="0"/></linearGradient></defs>${bands}${ticks.join('')}<polygon points="${P.l},${P.t + ih} ${line} ${P.l + iw},${P.t + ih}" fill="url(#rg)"/><polyline points="${line}" fill="none" stroke="${lc}" stroke-width="1.9" stroke-linejoin="round"/>${dots}<text x="${P.l}" y="${H - 6}" font-size="9" fill="var(--faint)">${dateStr(points[0].occurredAt)}</text><text x="${P.l + iw}" y="${H - 6}" font-size="9" fill="var(--faint)" text-anchor="end">${dateStr(last.occurredAt)}</text></svg>`;
}
// Hover tooltips for the rating chart's contest points (reuses the shared #tip).
function bindRatingChart(root) {
  const tip = $('tip'); if (!tip) return;
  root.querySelectorAll('.rc-pt').forEach((el) => {
    el.addEventListener('mousemove', (e) => {
      const d = el.dataset, delta = d.delta === '' ? null : Number(d.delta);
      const dc = delta == null ? 'var(--dim)' : delta >= 0 ? 'var(--good)' : 'var(--crit)';
      tip.innerHTML = `<div class="d">${dateStr(d.at)}</div><div><b>${esc(d.name)}</b></div>`
        + `<div style="margin-top:3px">Rating <b style="color:${rankColor(+d.rating)}">${d.rating}</b>`
        + (delta != null ? ` · <span style="color:${dc}">${delta >= 0 ? '+' : ''}${delta}</span>` : '')
        + (d.rank ? ` · rank ${d.rank}` : '') + `</div>`;
      tip.classList.add('show'); tip.style.left = e.clientX + 'px'; tip.style.top = e.clientY + 'px';
    });
    el.addEventListener('mouseleave', () => tip.classList.remove('show'));
  });
}

// ── user switcher ────────────────────────────────────────────────────────
async function renderUserPick() {
  const el = $('userpick'); if (!el) return;
  // `keepAcrossNav` for the same reason the version line needs it: this is boot-time CHROME, not
  // view data. It is issued before the first router() call, so without the opt-out the very next
  // navigation ages the request out, api() throws NAV_STALE, and the rejection is swallowed —
  // leaving the profile switcher permanently blank next to the Sync button with nothing logged.
  const d = await api('/api/users', { keepAcrossNav: true });
  const users = d.users || []; const curId = Number(activeUser()) || d.demoUserId;
  const cur = users.find((u) => u.id === curId) || users[0] || { displayName: 'Me', id: d.demoUserId };
  const initials = (cur.displayName || 'U').slice(0, 2).toUpperCase();
  el.innerHTML = `<button class="userpick-btn" id="upBtn"><span class="av">${esc(initials)}</span><span>${esc(cur.displayName)}</span><span class="dim">▾</span></button>`;
  $('upBtn').onclick = (e) => {
    e.stopPropagation();
    if (el.querySelector('.menu')) { el.querySelector('.menu').remove(); return; }
    const m = document.createElement('div'); m.className = 'menu';
    m.innerHTML = users.map((u) => `<div class="mi ${u.id === cur.id ? 'act' : ''}" data-sw="${u.id}"><span class="av" style="width:20px;height:20px;font-size:.62rem">${esc((u.displayName || 'U').slice(0, 2).toUpperCase())}</span><span>${esc(u.displayName)}</span><span class="dim" style="margin-left:auto;font-family:var(--mono);font-size:.7rem">${u.submissions} subs</span>${!u.isDemo ? `<span class="del" data-del="${u.id}" title="Delete profile">${icon('trash', 14)}</span>` : ''}</div>`).join('')
      + `<div class="sep"></div><div class="mi" id="newUser">${icon('plus', 15)} New profile…</div>`;
    el.appendChild(m);
    m.querySelectorAll('[data-sw]').forEach((r) => r.onclick = (ev) => { if (ev.target.dataset.del) return; setActiveUser(r.dataset.sw); m.remove(); renderUserPick(); router(); toast('Switched profile', 'ok'); });
    m.querySelectorAll('[data-del]').forEach((x) => x.onclick = async (ev) => { ev.stopPropagation(); if (!confirm('Delete this profile and all its data?')) return; await del('/api/users/' + x.dataset.del); if (Number(activeUser()) === Number(x.dataset.del)) setActiveUser(''); m.remove(); renderUserPick(); router(); toast('Profile deleted', 'ok'); });
    $('newUser').onclick = async () => { const name = prompt('New profile name:'); if (!name) return; const r = await post('/api/users', { displayName: name }); if (r.id) { setActiveUser(r.id); m.remove(); renderUserPick(); location.hash = '#/settings'; toast('Profile created — connect platforms in Settings', 'ok'); } };
  };
}
document.addEventListener('click', () => document.querySelectorAll('.menu').forEach((m) => m.remove()));

// ═══════════════════════ VIEWS ═══════════════════════
function head(title, sub, actions = '') {
  return `<div class="page-head"><div><h1>${title}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div><div class="row">${actions}</div></div>`;
}
const loading = (t) => `<div class="loading"><span class="spinner"></span> ${t || 'Loading…'}</div>`;

// A context bar for drill-in views. It sticks under the topbar so "back" is
// always reachable, and fades in the page title once the masthead scrolls away.
function subbar({ back, backLabel, title, actions }) {
  return `<div class="subbar" id="subbar">
    <a class="sb-back"${back ? ` href="${back}"` : ' data-hist="1"'}>${icon('arrowLeft', 15)}${esc(backLabel || 'Back')}</a>
    <span class="sb-title">${esc(title || '')}</span>
    <span class="sb-actions">${actions || ''}</span></div>`;
}
function bindSubbar() {
  const sb = $('subbar'); if (!sb) return;
  const b = sb.querySelector('[data-hist]');
  if (b) b.onclick = (e) => { e.preventDefault(); history.back(); };
  const onScroll = () => sb.classList.toggle('scrolled', window.scrollY > 96);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

// ── Dashboard ──
async function vDashboard() {
  view().innerHTML = loading('Loading dashboard…');
  const labsQ = labsInStreak() ? '?includeLabs=1' : '';
  const [ov, rating, tags, recent, contests] = await Promise.all([
    api('/api/overview' + labsQ), api('/api/rating'), api('/api/tags'), api('/api/submissions?limit=10'), api('/api/contests?limit=5'),
  ]);
  const platforms = ov.platforms || [];
  const chips = platforms.map((p) => `<span class="pchip"><span class="dot ${p.status !== 'ok' ? 'err' : ''}"></span>${platBadge(p.platform)} <b>${esc(p.handle)}</b>${p.rating != null ? ` · <span style="color:${rankColor(p.rating)}">${p.rating}</span>` : ''}</span>`).join('');
  const series = rating.series || {}; const skey = series.codeforces ? 'codeforces' : Object.keys(series)[0];
  const tabs = Object.keys(series).map((k) => `<span class="pill rs ${k === skey ? 'on' : ''}" data-k="${k}">${platBadge(k)}</span>`).join('');
  const tagList = tags.tags || []; const maxT = Math.max(1, ...tagList.map((t) => t.solved));
  view().innerHTML = head('Dashboard', 'Your coding life across every platform, in one place.') + `
    <section class="card mb"><div class="profile">${platforms[0]?.avatar ? `<img class="av" src="${esc(platforms[0].avatar)}" alt="">` : '<div class="av"></div>'}
      <div class="who"><span class="name">${esc(platforms[0]?.displayName || platforms[0]?.handle || 'Me')}</span><div class="pchips">${chips || '<span class="empty">No platforms yet — add one in Settings.</span>'}</div></div></div></section>
    <section class="card mb plan-cta"><div class="card-body focus-body">
      <div class="focus-glyph">${icon('target', 24)}</div>
      <div class="focus-txt"><div class="kicker">Plan your day</div><h2>Start today's plan</h2>
        <p class="dim">A focused daily track — problems to solve, revisions due, and reading tuned to your weak &amp; untouched topics.</p></div>
      <a class="btn" href="#/plan">${icon('target', 15)} Start daily plan</a></div></section>
    <section class="stats mb">
      <div class="stat g"><div class="v">${ov.solvedCount ?? 0}</div><div class="l">Solved</div><div class="sub">${ov.acceptanceRate ?? 0}% acceptance</div></div>
      <div class="stat"><div class="v">${ov.totalSubmissions ?? 0}</div><div class="l">Submissions</div></div>
      <div class="stat w"><div class="v">${ov.currentStreak ?? 0}</div><div class="l">Streak</div><div class="sub">longest ${ov.longestStreak ?? 0}d</div></div>
      <div class="stat c"><div class="v">${ov.activeDays ?? 0}</div><div class="l">Active days</div></div>
    </section>
    <section class="card mb"><div class="card-head"><h2>Activity</h2><span class="row"><select id="hmRange" style="width:auto"></select><span class="pills"><span class="pill hmv" data-v="cal" title="Calendar view">${icon('grid', 14)}</span><span class="pill hmv" data-v="months" title="Month-by-month">${icon('calendar', 14)}</span></span></span></div>
      <div class="card-body"><div class="heatmap-wrap" id="hm"><div class="loading"><span class="spinner"></span></div></div>
        <div class="legend">Less <i style="background:var(--h0)"></i><i style="background:var(--h1)"></i><i style="background:var(--h2)"></i><i style="background:var(--h3)"></i><i style="background:var(--h4)"></i> More</div></div></section>
    <section class="card mb"><div class="card-head"><h2>Rating</h2><span class="pills">${tabs}</span></div><div class="card-body"><div class="chart-wrap" id="rc">${ratingChart(skey ? series[skey] : [])}</div></div></section>
    <div class="grid g2 mb">
      <section class="card"><div class="card-head"><h2>Skill graph</h2><span class="hint">solved by tag</span></div><div class="card-body"><div class="bars">${tagList.length ? tagList.map((t) => `<div class="bar"><span class="n" title="${esc(t.tag)}">${esc(humanize(t.tag))}</span><span class="track"><i style="width:${Math.max(4, (t.solved / maxT) * 100)}%"></i></span><span class="v">${t.solved}</span></div>`).join('') : '<div class="empty">Sync to build your skill graph.</div>'}</div></div></section>
      <section class="card"><div class="card-head"><h2>Contest radar</h2><a href="#/contests">all →</a></div><div class="card-body"><ul class="list">${(contests.contests || []).slice(0, 5).map((c) => `<li>${platBadge(c.platform)}<span class="grow">${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.name)}</a>` : esc(c.name)}</span><span class="meta" style="color:var(--accent)">${relFuture(c.startsInMs)}</span></li>`).join('') || '<div class="empty">No upcoming contests.</div>'}</ul></div></section>
    </div>
    <section class="card"><div class="card-head"><h2>Recent submissions</h2></div><div class="card-body"><ul class="list">${(recent.submissions || []).map((s) => `<li><span class="vd ${vdClass(s.verdict)}">${esc(s.verdict || '—')}</span>${platBadge(s.platform)}<span class="grow">${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name || s.problemId)}</a>` : esc(s.name || s.problemId)}</span>${s.rating ? `<span class="diff dim">${s.rating}</span>` : ''}<span class="meta">${relPast(s.submittedAt)}</span></li>`).join('') || '<div class="empty">No submissions yet.</div>'}</ul></div></section>`;
  _hmForceLabs = false; // dashboard heatmap follows the setting (coding-only by default)
  animateStats();
  loadHeat();
  bindRatingChart($('rc'));
  $('hmRange').onchange = () => { hmRange = $('hmRange').value; loadHeat(); };
  view().querySelectorAll('.hmv').forEach((b) => b.onclick = () => { hmLayout = b.dataset.v; localStorage.setItem('heatLayout', hmLayout); loadHeat(); });
  view().querySelectorAll('.rs').forEach((b) => b.onclick = () => { $('rc').innerHTML = ratingChart(series[b.dataset.k] || []); bindRatingChart($('rc')); view().querySelectorAll('.rs').forEach((x) => x.classList.toggle('on', x === b)); });
}

// ── Activity: per-source explorer (drill into ONE platform / labs, or All) ──
// Distinct from the Dashboard (merged coding) and Cyber Range (labs): here you
// isolate a single source's activity. The Dashboard's merge toggle is separate.
let _actSrc = 'all';
async function vActivity() {
  view().innerHTML = loading('Loading activity…');
  const [plat, cyber, ov] = await Promise.all([api('/api/platforms'), api('/api/cyber/overview'), api('/api/overview?includeLabs=1')]);
  const connected = (plat.connected || []).filter((p) => (plat.info?.[p.platform]?.category ?? 'coding') === 'coding');
  // Authoritative all-time solved per platform (e.g. LeetCode's true count, cookie-free)
  // so the per-source "Solved" isn't undercounted by the ~20-row public submission cap.
  const authSolved = {}; (plat.connected || []).forEach((p) => { if (p.solvedCount != null) authSolved[p.platform] = p.solvedCount; });
  const hasLabs = (cyber.labs?.solved ?? 0) > 0 || (cyber.labs?.total ?? 0) > 0;
  const sources = [{ k: 'all', label: 'All sources' },
    ...connected.map((p) => ({ k: p.platform, label: (plat.info?.[p.platform]?.label || p.platform) })),
    ...(hasLabs ? [{ k: 'lab', label: 'Cyber labs' }] : [])];
  if (!sources.find((s) => s.k === _actSrc)) _actSrc = 'all';
  view().innerHTML = head('Activity', 'See each source on its own — pick a platform or the Cyber Range to view just its activity. (Merging cyber into your main Dashboard is a separate option in Settings.)') + `
    <div class="pills mb" id="actSrc">${sources.map((s) => `<span class="chip click ${s.k === _actSrc ? 'on' : ''}" data-k="${esc(s.k)}">${s.k === 'all' ? icon('activity', 13) + ' ' : (s.k === 'lab' ? platBadge('lab') + ' ' : platBadge(s.k) + ' ')}${esc(s.label)}</span>`).join('')}</div>
    <section class="stats mb" id="actStats"></section>
    <section class="card mb"><div class="card-head"><h2 id="actTitle">Activity</h2><span class="pills"><span class="pill hmv" data-v="cal" title="Calendar view">${icon('grid', 14)}</span><span class="pill hmv" data-v="months" title="Month-by-month">${icon('calendar', 14)}</span></span></div>
      <div class="card-body"><div class="heatmap-wrap" id="hm"><div class="loading"><span class="spinner"></span></div></div>
        <div class="legend">Less <i style="background:var(--h0)"></i><i style="background:var(--h1)"></i><i style="background:var(--h2)"></i><i style="background:var(--h3)"></i><i style="background:var(--h4)"></i> More</div></div></section>
    <section class="card"><div class="card-head"><h2>Recent activity</h2><span class="hint" id="actRecentHint"></span></div><div class="card-body" id="actRecent"></div></section>`;
  const loadSource = async () => {
    const label = sources.find((s) => s.k === _actSrc)?.label || 'Activity';
    $('actTitle').textContent = label + ' · last 12 months';
    view().querySelectorAll('#actSrc .chip').forEach((c) => c.classList.toggle('on', c.dataset.k === _actSrc));
    // Heatmap for just this source (or all).
    const hq = _actSrc === 'all' ? '?includeLabs=1' : ('?platform=' + encodeURIComponent(_actSrc));
    const h = await api('/api/heatmap' + hq);
    const cells = h.cells || [];
    const r = hmLayout === 'months' ? heatmapMonths(cells, {}) : heatmap(cells);
    $('hm').innerHTML = r.svg; bindHeat($('hm'), r.map);
    // Stats derived from the cells in range.
    const total = cells.reduce((s, c) => s + (c.count || 0), 0);
    const cellSolved = cells.reduce((s, c) => s + (c.solved || 0), 0);
    // Prefer the authoritative all-time solved count over the 12-month cell sum
    // (calendar-only days report no verdicts, so cellSolved undercounts LeetCode/GfG).
    const authAll = _actSrc === 'all'
      ? (ov.solvedCount ?? null)
      : (authSolved[_actSrc] ?? null);
    const solved = authAll != null ? Math.max(authAll, cellSolved) : cellSolved;
    const solvedIsAllTime = authAll != null && _actSrc !== 'lab';
    $('actStats').innerHTML = `
      <div class="stat g"><div class="v">${solved}</div><div class="l">${_actSrc === 'lab' ? 'Flags captured' : 'Solved'}</div>${solvedIsAllTime ? '<div class="sub">all-time</div>' : ''}</div>
      <div class="stat"><div class="v">${total}</div><div class="l">${_actSrc === 'lab' ? 'Flag submissions' : 'Submissions'}</div><div class="sub">last 12 months</div></div>
      <div class="stat c"><div class="v">${cells.length}</div><div class="l">Active days</div></div>`;
    // Recent items for this source.
    const rec = await api('/api/submissions?limit=20');
    const items = (rec.submissions || []).filter((s) => _actSrc === 'all' || s.platform === _actSrc);
    $('actRecentHint').textContent = _actSrc === 'lab' ? 'captured flags, newest first' : 'submissions, newest first';
    $('actRecent').innerHTML = `<ul class="list">${items.map((s) => `<li><span class="vd ${vdClass(s.verdict)}">${esc(s.verdict || '—')}</span>${platBadge(s.platform)}<span class="grow">${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name || s.problemId)}</a>` : esc(s.name || s.problemId)}</span>${s.rating ? `<span class="diff dim">${s.rating}</span>` : ''}<span class="meta">${relPast(s.submittedAt)}</span></li>`).join('') || '<div class="empty">No recent activity for this source.</div>'}</ul>`;
  };
  view().querySelectorAll('#actSrc .chip').forEach((c) => c.onclick = () => { _actSrc = c.dataset.k; loadSource(); });
  view().querySelectorAll('.hmv').forEach((b) => b.onclick = () => { hmLayout = b.dataset.v; localStorage.setItem('heatLayout', hmLayout); loadSource(); });
  loadSource();
}

// ── Contests ──
async function vContests() {
  view().innerHTML = loading();
  const [d, coach] = await Promise.all([api('/api/contests?limit=200'), api('/api/contests/coach')]);
  const all = d.contests || [];
  const counts = d.platforms || {};
  const sel = new Set(); // empty = all platforms; toggle several on/off
  const rec = coach.recent || { count: 0, days: 45, total: 0, list: [] };
  const coachCard = coach.error ? '' : `
    <section class="card mb coach-card"><div class="card-head"><h2>${icon('contests', 16)} Contest coach</h2><span class="hint">${rec.count} in last ${rec.days}d · ${rec.total} all-time</span></div>
      <div class="card-body">
        <p class="dim" style="margin-top:0">${esc(coach.encouragement || '')}</p>
        <div class="coach-grid">
          ${coach.next ? `<div class="coach-slot"><div class="kicker">Next contest</div><div class="coach-main">${platBadge(coach.next.platform)} <span class="grow">${coach.next.url ? `<a href="${esc(coach.next.url)}" target="_blank" rel="noopener">${esc(coach.next.name)}</a>` : esc(coach.next.name)}</span></div><div class="mono faint" style="font-size:.74rem;margin-top:4px">${new Date(coach.next.startsAt).toLocaleString()} · <span style="color:var(--accent)">${relFuture(coach.next.startsInMs)}</span></div></div>` : ''}
          ${coach.virtual ? `<div class="coach-slot"><div class="kicker">Virtual round · timed practice</div><div class="coach-main">${platBadge(coach.virtual.platform)} <span class="grow"><a href="${esc(coach.virtual.url)}" target="_blank" rel="noopener">${esc(coach.virtual.name)}</a></span></div><div class="faint" style="font-size:.74rem;margin-top:4px">${esc(coach.virtual.why)}</div></div>` : ''}
        </div>
        ${(rec.list || []).length ? `<details style="margin-top:12px"><summary class="dim" style="cursor:pointer;font-size:.8rem">Recent participation (${rec.list.length})</summary><ul class="list" style="margin-top:6px">${rec.list.map((r) => `<li>${platBadge(r.platform)}<span class="grow">${esc(r.name)}</span>${r.delta != null ? `<span class="mono" style="color:${r.delta >= 0 ? 'var(--good)' : 'var(--crit)'}">${r.delta >= 0 ? '+' : ''}${r.delta}</span>` : ''}<span class="meta">${relPast(r.at)}</span></li>`).join('')}</ul></details>` : ''}
      </div></section>`;
  view().innerHTML = head('Contests', 'Every upcoming contest across platforms, soonest first — plus a coach that keeps your timed practice going.',
    `<a class="btn ghost sm" href="#/contests/analysis">${icon('activity', 14)} Analyse past contests</a>`) + coachCard + `
    <div class="pills mb" id="cfilter"><span class="chip click on" data-p="">All</span>${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([p, n]) => `<span class="chip click" data-p="${p}">${platBadge(p)} ${n}</span>`).join('')}</div>
    <section class="card"><div class="card-body"><ul class="list" id="clist"></ul></div></section>`;
  function draw() {
    const list = all.filter((c) => !sel.size || sel.has(c.platform));
    $('clist').innerHTML = list.map((c) => `<li>${platBadge(c.platform)}<span class="grow">${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.name)}</a>` : esc(c.name)}</span><span class="meta"><span style="color:var(--accent)">${relFuture(c.startsInMs)}</span><br><span class="faint">${new Date(c.startsAt).toLocaleString()}${c.durationMin ? ` · ${Math.round(c.durationMin / 60 * 10) / 10}h` : ''}</span></span></li>`).join('') || '<div class="empty">No upcoming contests for the selected platforms.</div>';
  }
  $('cfilter').querySelectorAll('.chip').forEach((c) => c.onclick = () => {
    const p = c.dataset.p;
    if (!p) sel.clear();
    else if (sel.has(p)) sel.delete(p);
    else sel.add(p);
    $('cfilter').querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x.dataset.p ? sel.has(x.dataset.p) : sel.size === 0));
    draw();
  });
  draw();
}

// ── Contest analysis ───────────────────────────────────────────────────────
// A rating delta on its own tells you nothing you can act on. This answers the
// questions that follow it: which problems did I get, how fast, and what did I
// fail to solve? The last one is the actionable half — it names what to study.
const deltaCls = (d) => d == null ? '' : d > 0 ? 'up' : d < 0 ? 'down' : '';
const deltaTxt = (d) => d == null ? '—' : (d > 0 ? '+' : '') + d;

async function vContestAnalysis() {
  view().innerHTML = loading('Reading your contest history…');
  const [d, set] = await Promise.all([api('/api/contests/analysis'), api('/api/settings')]);
  if (d.error) { view().innerHTML = head('Contest analysis', '') + `<div class="empty">${esc(d.error)}</div>`; return; }
  const list = d.contests || [];
  const count = (set && set.settings && set.settings.analysisContestCount) || d.limit || 8;
  if (!list.length) {
    view().innerHTML = head('Contest analysis', 'How each rated contest actually went.')
      + '<div class="empty">No rated contests yet — connect a platform and sync.</div>';
    return;
  }
  const deltas = list.map((c) => c.delta).filter((x) => x != null);
  const up = deltas.filter((x) => x > 0).length, down = deltas.filter((x) => x < 0).length;
  const net = deltas.reduce((a, b) => a + b, 0);

  view().innerHTML = head('Contest analysis', `Your last ${list.length} rated contests — what you solved, how fast, and what beat you.`,
    `<span class="row"><label class="faint" style="font-size:.76rem">Analyse</label>
      <select id="caCount" style="width:auto">${[5, 8, 10, 15, 20, 30, 50].map((n) => `<option value="${n}"${n === count ? ' selected' : ''}>${n} contests</option>`).join('')}</select></span>`) + `
    <section class="stats mb">
      <div class="stat ${net >= 0 ? 'g' : 'w'}"><div class="v">${net >= 0 ? '+' : ''}${net}</div><div class="l">Net rating</div><div class="sub">over ${deltas.length} rated</div></div>
      <div class="stat g"><div class="v">${up}</div><div class="l">Rounds up</div></div>
      <div class="stat w"><div class="v">${down}</div><div class="l">Rounds down</div></div>
      <div class="stat c"><div class="v">${list.reduce((a, c) => a + (c.solved || 0), 0)}</div><div class="l">Problems solved</div></div>
    </section>
    <section class="card"><div class="card-head"><h2>${icon('contests', 16)} Rated contests</h2><span class="hint">newest first · click to analyse</span></div>
      <div class="card-body" style="padding:6px 18px"><div class="ca-list">${list.map((c) => `
        <div class="ca-row" data-p="${esc(c.platform)}" data-c="${esc(c.contestId)}" tabindex="0">
          <span class="ca-delta ${deltaCls(c.delta)}">${deltaTxt(c.delta)}</span>
          ${platBadge(c.platform)}
          <span class="ca-name">${esc(c.name || c.contestId)}
            <span class="ca-sub">${esc(shortDate(String(c.occurredAt).slice(0, 10)))}${c.place ? ` · rank ${c.place.toLocaleString()}` : ''}${c.rating != null ? ` · rating ${c.rating}` : ''}</span></span>
          <span class="ca-solved">${c.solved || 0}<span class="faint">/${c.attempted || 0}</span><span class="ca-lab">solved</span></span>
          ${c.matchMethod === 'time-window' ? `<span class="chip" title="Matched by time window — this platform does not link problems to contests, so the list is inferred and may be imprecise.">${icon('clock', 11)} inferred</span>` : ''}
          <span class="ca-go">${icon('arrowRight', 15)}</span>
        </div>`).join('')}</div></div></section>`;

  const open = (el) => { location.hash = `#/contests/${el.dataset.p}/${encodeURIComponent(el.dataset.c)}`; };
  view().querySelectorAll('.ca-row').forEach((r) => {
    r.onclick = () => open(r);
    r.onkeydown = (e) => { if (e.key === 'Enter') open(r); };
  });
  $('caCount').onchange = async () => {
    const n = Number($('caCount').value);
    const r = await put('/api/settings', { analysisContestCount: n });
    if (r && r.error) return toast(r.error, 'err');
    toast(`Analysing your last ${n} contests`, 'ok');
    vContestAnalysis();
  };
}

async function vContestDetail(platform, contestId) {
  view().innerHTML = loading('Analysing that contest…');
  const a = await api(`/api/contests/analysis/${encodeURIComponent(platform)}/${encodeURIComponent(contestId)}`);
  if (a.error) { view().innerHTML = head('Contest', '') + `<div class="empty">${esc(a.error)}</div>`; return; }
  const c = a.contest || {}, r = a.rating || {}, t = a.totals || {}, ctx = a.context || {};
  const probs = a.problems || [];
  const maxMin = Math.max(60, ...(a.pacing || []).map((p) => p.minutes));

  view().innerHTML = subbar({ back: '#/contests/analysis', backLabel: 'Contest analysis', title: c.name || contestId })
    + head(esc(c.name || contestId),
        `${esc(shortDate(String(c.occurredAt).slice(0, 10)))}${r.place ? ` · rank ${r.place.toLocaleString()}` : ''}`,
        c.url ? `<a class="btn ghost sm" href="${esc(c.url)}" target="_blank" rel="noopener">${icon('external', 14)} Open contest</a>` : '') + `
    <section class="stats mb">
      <div class="stat ${(r.delta ?? 0) >= 0 ? 'g' : 'w'}"><div class="v">${deltaTxt(r.delta)}</div><div class="l">Rating change</div>
        <div class="sub">${r.before ?? '—'} → ${r.after ?? '—'}</div></div>
      <div class="stat"><div class="v">${t.solved ?? 0}<span class="dim" style="font-size:1rem">/${t.attempted ?? 0}</span></div><div class="l">Solved</div>
        ${t.solvedInContest != null && t.solvedInContest !== t.solved ? `<div class="sub">${t.solvedInContest} during the round</div>` : ''}</div>
      <div class="stat c"><div class="v">${Math.round((t.accuracy ?? 0) * 100)}%</div><div class="l">Accuracy</div><div class="sub">${t.submissions ?? 0} submissions</div></div>
      <div class="stat v2"><div class="v">${deltaTxt(ctx.avgDelta)}</div><div class="l">Your average</div>
        <div class="sub">${ctx.isBest ? 'this was your best' : ctx.isWorst ? 'this was your worst' : `over ${ctx.ratedContests ?? 0} rated`}</div></div>
    </section>

    ${a.note ? `<div class="banner warn mb" style="align-items:flex-start">${icon('warn', 15)}<span style="white-space:normal">${esc(a.note)}</span></div>` : ''}
    ${a.matchMethod === 'time-window' ? `<div class="banner warn mb" style="align-items:flex-start">${icon('clock', 15)}<span style="white-space:normal">This platform does not link problems to contests, so the list below was matched by <b>when</b> you submitted, within the contest window. It is usually right but cannot be guaranteed — a problem you happened to practise during the round would look like part of it.</span></div>` : ''}

    ${probs.length ? `<section class="card mb"><div class="card-head"><h2>${icon('code', 16)} Problems</h2>
      <span class="hint">${a.window && a.window.startSource === 'first-submission' ? 'times are from your first submission, not the official start' : 'times are from the contest start'}</span></div>
      <div class="card-body" style="padding:6px 18px"><div class="ca-probs">${probs.map((p) => `
        <div class="ca-prob ${p.solved ? 'ok' : 'bad'}">
          <span class="cp-mark">${p.solved ? icon('check', 14) : icon('x', 14)}</span>
          <span class="cp-name">${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name || p.id)}</a>` : esc(p.name || p.id)}
            ${(p.tags || []).length ? `<span class="cp-tags">${p.tags.slice(0, 4).map((x) => `<span class="chip">${esc(humanize(x))}</span>`).join('')}</span>` : ''}</span>
          ${p.rating ? `<span class="diff dim">${p.rating}</span>` : ''}
          <span class="cp-att" title="${p.attempts} submission${p.attempts === 1 ? '' : 's'}">${p.attempts}×</span>
          <span class="cp-time">${p.solved && p.firstAcMinutes != null ? `${p.firstAcMinutes}m` : '—'}</span>
          ${p.inContest === false ? '<span class="chip" title="Solved after the round ended">upsolve</span>' : ''}
        </div>`).join('')}</div></div></section>` : ''}

    ${(a.pacing || []).length > 1 ? `<section class="card mb"><div class="card-head"><h2>${icon('activity', 16)} Pacing</h2><span class="hint">when each solve landed</span></div>
      <div class="card-body"><div class="ca-pace">${a.pacing.map((p) => `
        <div class="cp-row"><span class="cp-n">#${p.solved}</span>
          <span class="cp-track"><i style="width:${Math.max(2, (p.minutes / maxMin) * 100)}%"></i></span>
          <span class="cp-min">${p.minutes}m</span></div>`).join('')}</div></div></section>` : ''}

    <div class="grid g2">
      ${(a.topics?.missed || []).length ? `<section class="card"><div class="card-head"><h2>${icon('target', 16)} What beat you</h2><span class="hint">topics you attempted but did not solve</span></div>
        <div class="card-body"><p class="dim" style="margin-top:0">These are the tags on problems you tried and could not finish — the most direct answer to "what should I study next".</p>
          <div class="pills">${a.topics.missed.map((x) => `<span class="chip" style="color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent)">${esc(humanize(x))}</span>`).join('')}</div>
          <div class="row" style="margin-top:14px"><a class="btn ghost sm" href="#/coverage">${icon('coverage', 14)} See these on your coverage map</a></div></div></section>`
        : `<section class="card"><div class="card-head"><h2>${icon('target', 16)} What beat you</h2></div><div class="card-body">
            <p class="dim" style="margin-top:0">${t.untagged ? `Nothing to show — ${t.untagged} of these problems have no topic tags stored, which is common outside Codeforces.` : 'You solved everything you attempted here.'}</p></div></section>`}
      ${(a.topics?.solved || []).length ? `<section class="card"><div class="card-head"><h2>${icon('check', 16)} What you handled</h2></div>
        <div class="card-body"><div class="pills">${a.topics.solved.map((x) => `<span class="chip" style="color:var(--good);border-color:color-mix(in srgb,var(--good) 40%,transparent)">${esc(humanize(x))}</span>`).join('')}</div></div></section>` : ''}
    </div>`;
  bindSubbar();
}

// ── Mentor ──
let hintLevel = 0;
let convo = null; // running mentor chat: { platform, problemId, customText?, eventId, code, msgs }
let _histCache = [];
const autoSaveOn = () => localStorage.getItem('praxis_autosave_hints') === '1';
const mentorName = (h) => h.name || (h.platform === 'custom' ? 'Custom question' : h.problemId);
function bubbleHtml(m) {
  return m.role === 'user'
    ? `<div class="bubble me"><div class="who">You</div>${esc(m.content)}</div>`
    : `<div class="bubble ai"><div class="who">Mentor${m.head ? ' · ' + esc(m.head) : ''}${m.meta ? ' · ' + esc(m.meta) : ''}</div>${md(m.content)}</div>`;
}
function drawConvo(thinking) {
  const c = $('chat'); if (!c || !convo) return;
  c.innerHTML = convo.msgs.map(bubbleHtml).join('')
    + (thinking ? '<div class="bubble ai"><span class="spinner"></span> thinking…</div>' : '');
  c.scrollTop = c.scrollHeight;
  $('hintActions').style.display = '';
  $('saveNote').textContent = autoSaveOn() ? 'Auto-save is on (Settings → Preferences).' : 'Chats are not kept unless you save them.';
}
async function saveConvo(silent) {
  if (!convo || !convo.eventId || !$('saveHint')) return;
  const parts = [];
  if (convo.customText) parts.push('Question: ' + convo.customText.slice(0, 800));
  parts.push(...convo.msgs.map((m) => (m.role === 'user' ? 'You: ' : m.head ? `[${m.head}] ` : '') + m.content));
  const r = await post('/api/mentor/history', { eventId: convo.eventId, hint: parts.join('\n\n'), code: convo.code });
  if (r.ok) { $('saveHint').textContent = '✓ Saved'; $('saveHint').disabled = true; if (!silent) toast('Saved to history', 'ok'); refreshMentorHistory(); }
  else if (!silent) toast('Could not save', 'err');
}
function continueChat(h) {
  convo = { platform: h.platform, problemId: h.problemId, eventId: h.id, code: h.code || undefined, level: h.level,
    msgs: [{ role: 'assistant', head: 'saved chat', meta: relPast(h.at), content: h.hint || '' }] };
  if ($('saveHint')) { $('saveHint').textContent = icon('save', 14) + ' Save to history'; $('saveHint').disabled = false; }
  drawConvo();
  const card = $('chatCard'); if (card) window.scrollTo({ top: card.offsetTop - 70, behavior: 'smooth' });
  const fq = $('fuQ'); if (fq) fq.focus();
}
function mentorHistoryRows(items) {
  if (!items.length) return '<div class="empty">Nothing saved yet — chat with the mentor above and press "Save to history" to keep it.</div>';
  return items.map((h) => `
    <div class="mh-item">
      <div class="row-link mh-row"><span class="badge medium">L${h.level}${h.revealed ? ' ' + icon('unlock', 11) : ''}</span>${platBadge(h.platform)}<span class="grow">${h.url ? `<a href="${esc(h.url)}" target="_blank" rel="noopener">${esc(mentorName(h))}</a>` : esc(mentorName(h))}</span><span class="meta">${esc(h.provider || '')} · ${relPast(h.at)}</span><button class="btn ghost sm" data-cont="${h.id}" title="Reload this chat and keep asking">↩ Continue</button><span class="del" data-delh="${h.id}" title="Delete this chat">${icon('trash', 14)}</span></div>
      <div class="mh-body" style="display:none;padding:0 4px 12px"><div class="bubble ai" style="max-width:100%">${md(h.hint || '')}</div>${h.code ? `<details style="margin-top:8px"><summary class="dim" style="cursor:pointer;font-size:.78rem">code you shared</summary><pre style="margin:8px 0 0;max-height:260px;overflow:auto"><code>${esc(h.code)}</code></pre></details>` : ''}</div>
    </div>`).join('');
}
function bindMentorHistory(root) {
  root.querySelectorAll('.mh-row').forEach((r) => r.onclick = (e) => {
    if (e.target.closest('a,[data-cont],[data-delh]')) return;
    const b = r.parentElement.querySelector('.mh-body');
    b.style.display = b.style.display === 'none' ? '' : 'none';
  });
  root.querySelectorAll('[data-cont]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    const h = _histCache.find((x) => x.id === +b.dataset.cont); if (h) continueChat(h);
  });
  root.querySelectorAll('[data-delh]').forEach((b) => b.onclick = async (e) => {
    e.stopPropagation();
    if (!confirm('Delete this saved chat?')) return;
    await del('/api/mentor/history/' + b.dataset.delh);
    toast('Chat deleted', 'ok'); refreshMentorHistory();
  });
}
async function refreshMentorHistory() {
  const m = $('mhist'); if (!m) return;
  const h = await api('/api/mentor/history?limit=30');
  _histCache = h.history || [];
  m.innerHTML = mentorHistoryRows(_histCache); bindMentorHistory(m);
}
// Renders either shape: a single-platform response from
// /api/mentor/suggestions, or the interleaved multi-platform result from
// suggestionsAcrossPlatforms(). The platform badge is shown when the list spans
// more than one site, so a mixed list is readable.
function suggBodyHtml(sugg) {
  const items = sugg.suggestions || sugg.picks || [];
  const multi = new Set(items.map((s) => s.platform).filter(Boolean)).size > 1;
  const chips = (sugg.weaknesses || []).slice(0, 5).map((w) => `<span class="chip" title="${esc(w.why)}" style="color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent)">${esc(humanize(w.label))}</span>`).join('');
  const rows = items.map((s) => `<li><span class="diff dim">${s.rating != null ? s.rating : esc(humanize(s.difficulty || ''))}</span>${multi && s.platform ? platBadge(s.platform) : ''}<span class="grow">${probLink(s)}</span><span class="meta">${esc((s.tags || []).slice(0, 2).map(humanize).join(', '))}</span></li>`).join('');
  // A source that could not be reached is named rather than silently omitted —
  // an unreachable platform and a platform with nothing for you look identical
  // otherwise, which is what made every list look Codeforces-only.
  const failed = (sugg.failed || []).length
    ? `<div class="prog-note">${icon('warn', 12)} Could not reach ${esc(sugg.failed.join(', '))} just now.</div>` : '';
  return `${sugg.reason ? `<p class="dim" style="font-size:.83rem;margin:0 0 6px">${esc(sugg.reason)}</p>` : ''}
    ${chips ? `<div class="pills" style="margin:0 0 8px">${chips}</div>` : ''}
    <ul class="list">${rows || `<div class="empty">${esc(sugg.note || 'No suggestions right now.')}</div>`}</ul>
    ${failed}
    ${sugg.methodology ? `<p class="faint" style="font-size:.72rem;margin:8px 0 0">${esc(sugg.methodology)}</p>` : ''}`;
}
async function loadSuggestions(p) {
  const el = $('suggBody'); if (!el) return;
  el.innerHTML = loading('Finding problems…');
  const sugg = await api('/api/mentor/suggestions?platform=' + encodeURIComponent(p));
  if ($('suggPlat')) $('suggPlat').innerHTML = platBadge(p);
  const el2 = $('suggBody'); if (el2) el2.innerHTML = suggBodyHtml(sugg);
}
// ── Chat: a plain conversation with the configured model ────────────────────
// The one AI surface that is not grounded in a problem or a lesson. Threads are saved server-side
// and resumable, so #/chat/<id> is a real address you can bookmark or reload into.
//
// The rule that shapes this whole view: a turn that failed is NEVER drawn as an assistant bubble.
// The API answers 200 with `status !== 'ok'` precisely so the question comes back intact next to the
// reason the reply is missing, and it never writes an assistant row on failure (see chat.ts). A
// bubble here would undo that — a canned apology is indistinguishable from a real answer after a
// reload, which is exactly the durable "error that reads as success" this feature was built around.
let _chat = { id: null, conv: null, msgs: [], convs: [], err: null, busy: false };

const chatBubble = (m) => m.role === 'user'
  ? `<div class="bubble me">${esc(m.content)}</div>`
  : `<div class="bubble ai"><div class="who">${esc(m.provider || 'assistant')}${m.model ? ' · ' + esc(m.model) : ''}</div>${md(m.content)}</div>`;

// Two shades of "no answer", both retryable. 'err' is a failure that just happened, so it carries
// the provider's own reason. 'wait' is a question found unanswered on load — the failure was in an
// earlier session and its reason is long gone, but the gap is still real and must not read as a
// message still in flight.
const chatNote = (kind, title, body) => `<div class="chat-note${kind === 'wait' ? ' wait' : ''}">${icon('warn', 17)}
  <div class="grow"><b>${esc(title)}</b>${esc(body)}</div>
  <button class="btn ghost sm" id="chatRetry">${icon('refresh', 14)} Retry</button></div>`;

const chatConvRow = (c, activeId) => `<div class="chat-conv${Number(c.id) === Number(activeId) ? ' on' : ''}" data-cid="${c.id}" title="${esc(c.title)} · updated ${esc(relPast(c.updatedAt))}">
  <span class="t">${esc(c.title)}</span><span class="n">${c.messageCount || 0}</span>
  <span class="acts"><button class="icon-btn" data-cren="${c.id}" title="Rename">${icon('pencil', 14)}</button><button class="icon-btn" data-cdel="${c.id}" title="Delete">${icon('trash', 14)}</button></span></div>`;

const autoGrowChat = (ta) => { ta.style.height = 'auto'; ta.style.height = Math.min(190, ta.scrollHeight) + 'px'; };

// CHAT_VIEW_CONTINUES
function drawChatHead() {
  if (!$('chatTitle')) return;
  $('chatTitle').textContent = _chat.conv ? _chat.conv.title : 'New chat';
  $('chatMeta').textContent = _chat.conv
    ? `${_chat.msgs.length} message${_chat.msgs.length === 1 ? '' : 's'} · updated ${relPast(_chat.conv.updatedAt)}`
    : 'nothing is saved until you send something';
}

function drawChatConvs() {
  const el = $('chatConvs'); if (!el) return;
  el.innerHTML = _chat.convs.length
    ? _chat.convs.map((c) => chatConvRow(c, _chat.id)).join('')
    : '<div class="empty" style="padding:16px 4px">No saved chats yet.</div>';
  el.querySelectorAll('.chat-conv').forEach((row) => {
    row.onclick = (e) => { if (e.target.closest('[data-cren],[data-cdel]')) return; location.hash = '#/chat/' + row.dataset.cid; };
  });
  el.querySelectorAll('[data-cren]').forEach((b) => b.onclick = async (e) => {
    e.stopPropagation();
    const id = Number(b.dataset.cren), c = _chat.convs.find((x) => Number(x.id) === id);
    const t = prompt('Rename this chat:', c ? c.title : ''); if (t == null || !t.trim()) return;
    const r = await api('/api/chat/conversations/' + id, { method: 'PATCH', body: JSON.stringify({ title: t }) });
    if (r.error) return toast(r.error, 'err');
    if (c) { c.title = r.title; c.updatedAt = r.updatedAt; }
    if (Number(_chat.id) === id) { _chat.conv = r; drawChatHead(); }
    drawChatConvs();
  });
  el.querySelectorAll('[data-cdel]').forEach((b) => b.onclick = async (e) => {
    e.stopPropagation();
    if (!confirm('Delete this chat and its whole transcript? This cannot be undone.')) return;
    const id = Number(b.dataset.cdel);
    const r = await del('/api/chat/conversations/' + id);
    if (r.error) return toast(r.error, 'err');
    _chat.convs = _chat.convs.filter((x) => Number(x.id) !== id);
    // Deleting the OPEN thread has to clear the transcript too. Leaving it on screen would show a
    // conversation that no longer exists, over a composer whose next send would 404.
    if (Number(_chat.id) === id) {
      _chat = { ..._chat, id: null, conv: null, msgs: [], err: null };
      history.replaceState(null, '', '#/chat');
      drawChatHead(); drawChatLog();
    }
    drawChatConvs();
    toast('Chat deleted', 'ok');
  });
}

/** Draw the transcript. `pending` shows the in-flight turn; everything else is settled state. */
function drawChatLog(pending) {
  const el = $('chatLog'); if (!el) return;
  let html = _chat.msgs.map(chatBubble).join('');
  if (!_chat.msgs.length && !pending) {
    html = `<div class="chat-empty">${icon('chat', 34)}<div><b>Ask anything.</b>
      <div class="faint" style="margin-top:5px;max-width:46ch">Code, a concept, a paragraph you want rewritten — this one is not scoped to a problem. The thread is saved, so you can come back to it.</div></div></div>`;
  }
  if (pending) {
    html += '<div class="bubble ai"><span class="spinner"></span> thinking…</div>';
  } else if (_chat.err) {
    html += chatNote('err', 'The reply did not come back.', _chat.err);
  } else if (_chat.msgs.length && _chat.msgs[_chat.msgs.length - 1].role === 'user') {
    // A trailing user turn with nothing after it is the durable trace of a failure: the question
    // was committed, the model never answered, and no assistant row was invented to cover it.
    html += chatNote('wait', 'This question was never answered.',
      'The turn failed and nothing was saved as a reply — the reason was reported at the time. Your question is still here, so a retry costs nothing.');
  }
  el.innerHTML = html;
  const rb = $('chatRetry'); if (rb) rb.onclick = retryChat;
  el.scrollTop = el.scrollHeight;
}

/** Mirror a conversation's server-side state into the rail without re-fetching the list. */
function syncChatConv(conv) {
  if (!conv) return;
  const c = _chat.convs.find((x) => Number(x.id) === Number(conv.id));
  if (c) { c.title = conv.title; c.updatedAt = conv.updatedAt; c.messageCount = _chat.msgs.length; }
}

/**
 * Re-read the thread from the server.
 *
 * Used whenever the local copy might have diverged — a transport failure mid-send, a retry that
 * found nothing to do. What is stored is the only version that counts, so it wins over anything
 * this page thinks it knows.
 */
async function refreshChatThread() {
  if (_chat.id == null) { drawChatHead(); drawChatLog(); return; }
  const r = await api('/api/chat/conversations/' + _chat.id);
  if (!r.error) { _chat.conv = r.conversation; _chat.msgs = r.messages || []; syncChatConv(r.conversation); }
  drawChatHead(); drawChatConvs(); drawChatLog();
}

/**
 * Fold a send/retry response into the transcript.
 *
 * The invariant: an assistant bubble appears only when the server actually stored one. Every other
 * outcome — no provider, budget spent, an empty reply, a dead endpoint — becomes `_chat.err` and is
 * drawn as a banner. `status` is the discriminator; `error` is only ever the reason text.
 */
async function applyTurn(r) {
  _chat.msgs = _chat.msgs.filter((m) => m.id); // drop the optimistic echo; the stored row replaces it
  // No `status` at all means the request never reached the handler (network, 4xx/5xx). Whether the
  // question was saved is unknowable from here, so re-read rather than guess.
  if (!r.status) { _chat.err = r.error || 'The request failed and the server said nothing about why.'; return refreshChatThread(); }
  if (r.status === 'nothing-to-retry') { toast(r.error || 'Already answered.'); return refreshChatThread(); }

  if (r.userMessage && !_chat.msgs.some((m) => Number(m.id) === Number(r.userMessage.id))) _chat.msgs.push(r.userMessage);
  if (r.conversation) _chat.conv = r.conversation;
  if (r.status === 'ok' && r.reply) { _chat.msgs.push(r.reply); _chat.err = null; }
  else _chat.err = r.error || `The turn ended as "${r.status}" and no reason was given.`;
  syncChatConv(_chat.conv);
  drawChatHead(); drawChatConvs(); drawChatLog();
}

const chatBusy = (on) => {
  _chat.busy = on;
  const b = $('chatSend'), ta = $('chatIn');
  if (b) b.disabled = on;
  if (ta) { ta.disabled = on; if (!on) ta.focus(); }
};

async function sendChat() {
  if (_chat.busy) return;
  const ta = $('chatIn'), text = ta.value.trim();
  if (!text) return;
  chatBusy(true); _chat.err = null;

  // A draft thread has no row yet: the conversation is created only when there is something to put
  // in it, so opening Chat and wandering off does not litter the rail with empty threads.
  if (_chat.id == null) {
    const c = await post('/api/chat/conversations', {});
    if (c.error) { chatBusy(false); return toast(c.error, 'err'); }
    _chat.id = c.id; _chat.conv = c;
    _chat.convs.unshift({ ...c, messageCount: 0 });
    // replaceState, not location.hash: the address must become bookmarkable/reloadable, but a real
    // hash change would re-route and tear down the view mid-send.
    history.replaceState(null, '', '#/chat/' + c.id);
    drawChatConvs();
  }

  ta.value = ''; autoGrowChat(ta);
  // Echo the question straight away. The server commits it before it calls the model, so this is
  // what is stored either way — and it is replaced by the real row when the response lands.
  _chat.msgs.push({ id: 0, role: 'user', content: text, provider: null, model: null });
  drawChatHead(); drawChatLog(true);

  await applyTurn(await post(`/api/chat/conversations/${_chat.id}/messages`, { content: text }));
  chatBusy(false);
}

async function retryChat() {
  if (_chat.busy || _chat.id == null) return;
  chatBusy(true); _chat.err = null;
  drawChatLog(true);
  // No body: the question is already stored, and re-posting the text would append a second copy of
  // it for a failure that was never the user's.
  await applyTurn(await post(`/api/chat/conversations/${_chat.id}/retry`, {}));
  chatBusy(false);
}

async function vChat(idStr) {
  const id = /^\d+$/.test(String(idStr || '')) ? Number(idStr) : null;
  view().innerHTML = loading('Loading chat…');
  const [list, ai] = await Promise.all([api('/api/chat/conversations'), api('/api/ai/status')]);
  if (list.error) {
    view().innerHTML = head('Chat', 'A plain conversation with your configured model.')
      + `<section class="card"><div class="card-body"><div class="chat-note">${icon('warn', 17)}<div class="grow"><b>Your saved chats could not be loaded.</b>${esc(list.error)}</div></div></div></section>`;
    return;
  }

  let opened = null;
  if (id != null) {
    opened = await api('/api/chat/conversations/' + id);
    // A stale bookmark to a deleted (or someone else's) thread lands here. Say so and fall back to
    // a fresh draft — rendering an empty transcript would look like a conversation that loaded.
    if (opened.error) { toast(opened.error, 'err'); location.hash = '#/chat'; return; }
  }

  _chat = {
    id: opened ? Number(opened.conversation.id) : null,
    conv: opened ? opened.conversation : null,
    msgs: opened ? (opened.messages || []) : [],
    convs: list.conversations || [],
    err: null, busy: false,
  };

  const offline = ai.provider === 'heuristic';
  view().innerHTML = head('Chat', 'Free-form conversation with your configured model — saved, and resumable.',
    `<span class="chip"${offline ? ' style="color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent)"' : ''}>${esc(ai.provider || 'unknown')}${offline ? ' · offline' : (ai.model ? ' · ' + esc(ai.model) : '')}</span>`)
    + `<div class="chat-shell">
      <aside class="chat-rail">
        <button class="btn" id="chatNew">${icon('plus', 15)} New chat</button>
        <div class="chat-convs" id="chatConvs"></div>
      </aside>
      <section class="card chat-main">
        <div class="card-head"><h2 id="chatTitle"></h2><span class="hint" id="chatMeta"></span></div>
        <div class="chat-log" id="chatLog"></div>
        <div class="chat-compose">
          <textarea id="chatIn" rows="1" placeholder="Ask anything — Enter sends, Shift+Enter for a new line…"></textarea>
          <button class="btn" id="chatSend">${icon('arrowRight', 15)} Send</button>
        </div>
      </section></div>`;

  drawChatHead(); drawChatConvs(); drawChatLog();

  $('chatNew').onclick = () => { if (_chat.id == null) $('chatIn').focus(); else location.hash = '#/chat'; };
  $('chatSend').onclick = sendChat;
  const ta = $('chatIn');
  ta.oninput = () => autoGrowChat(ta);
  ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } };
  // The offline stub cannot answer anything, and chat.ts refuses the turn rather than faking one.
  // Say that up front instead of letting the first send be the way they find out.
  if (offline) toast('No chat model is configured — pick a provider in Settings.', 'err');
  ta.focus();
}

async function vMentor(presetPlatform, presetProblem) {
  view().innerHTML = loading('Loading mentor…');
  const [profile, sugg, revs, ai, hist] = await Promise.all([api('/api/mentor/profile'), suggestionsAcrossPlatforms(10), api('/api/mentor/revisions'), api('/api/ai/status'), api('/api/mentor/history?limit=30')]);
  view().innerHTML = head('AI Mentor', `Personalized to how you think — hints, not spoilers.`, `<span class="chip">${esc(ai.provider)}${ai.provider === 'heuristic' ? ' · offline' : ' · ' + esc(ai.model || '')}</span>`) + `
    <section class="card mb"><div class="card-head"><h2>Learner profile</h2><span class="hint">${profile.dueRevisions || 0} revisions due</span></div>
      <div class="card-body"><p class="dim" style="color:var(--text)">${esc(profile.summary || 'Sync your platforms to build your profile.')}</p>
      <div class="pills" style="margin-top:10px">${(profile.strong || []).map((s) => `<span class="chip" style="color:var(--good);border-color:color-mix(in srgb,var(--good) 40%,transparent)">${esc(humanize(s.topic))}</span>`).join('')}</div></div></section>
    <section class="card mb" id="chatCard"><div class="card-head"><h2>Ask the mentor</h2><span class="hint">hints, not spoilers — follow up anytime</span></div><div class="card-body">
      <div class="row" style="align-items:flex-end">
        <div class="field"><label>Platform</label><select id="hp"><option>codeforces</option><option>atcoder</option><option>leetcode</option><option>gfg</option><option value="custom">Custom question…</option></select></div>
        <div class="field" style="flex:1;min-width:160px" id="pidWrap"><label>Problem ID</label><input id="hpid" placeholder="e.g. 1934A · two-sum · 239 · a URL"></div>
        <div class="field"><label>Hint level</label><div class="pills" id="lv">${[0, 1, 2, 3, 4, 5].map((l) => `<span class="pill ${l === 0 ? 'on' : ''}" data-l="${l}">L${l}${l === 5 ? ' ' + icon('unlock', 11) : ''}</span>`).join('')}</div></div>
        <button class="btn" id="getHint">Get L0 hint</button></div>
      <div class="field" id="customWrap" style="display:none;margin-top:10px"><label>Your question</label><textarea id="customQ" class="editor" rows="4" placeholder="Paste the full problem / question text here — the mentor hints from exactly what you paste."></textarea></div>
      <details style="margin-top:10px"><summary class="dim" style="cursor:pointer;font-size:.8rem">${icon('plus', 13)} Attach your code (optional — enables L4 bug-spotting)</summary><textarea id="hcode" class="editor" rows="4" placeholder="paste your attempt" style="margin-top:8px"></textarea></details>
      <div class="chat" id="chat"><div class="bubble ai"><div class="who">Mentor</div>Pick a problem — or paste a custom question — and a hint level. I work out the full solution privately, then hint only as much as your level allows. Follow-ups <b>clarify at that same level</b> — raise the level to go deeper. You can also continue any saved chat below.</div></div>
      <div id="hintActions" style="margin-top:10px;display:none">
        <div class="row"><input id="fuQ" placeholder="Ask a clarification — stays at this level; raise the level to go deeper…" style="flex:1"><button class="btn sm" id="fuBtn">Ask</button></div>
        <div style="margin-top:6px"><button class="btn ghost sm" id="saveHint">${icon('save', 14)} Save to history</button><span class="faint" style="font-size:.74rem;margin-left:8px" id="saveNote"></span></div>
      </div></div></section>
    <div class="grid g2 mb">
      <section class="card"><div class="card-head"><h2>Suggested problems</h2><span class="chip" id="suggPlat">all platforms</span></div><div class="card-body" id="suggBody">${suggBodyHtml(sugg)}</div></section>
      <section class="card"><div class="card-head"><h2>Revisions</h2><span class="hint">due for review</span></div><div class="card-body" id="revBody">${(revs.revisions || []).length ? (revs.revisions).map((r) => `<div class="row-link" style="align-items:flex-start">${r.platform ? platBadge(r.platform) : ''}<span class="badge ${REV_REASON_CLS[r.reason] || 'medium'}">${esc(REV_REASON_LABEL[r.reason] || humanize(r.reason))}</span><span class="grow" style="white-space:normal">${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name || r.itemId)}</a>` : esc(r.name || r.itemId)}${r.why ? `<div class="faint" style="font-size:.78rem;margin-top:2px">${esc(r.why)}</div>` : ''}</span>${r.rating ? `<span class="diff dim">${r.rating}</span>` : ''}<span class="rev-acts"><button class="btn ghost sm rev" data-id="${esc(r.itemId)}" data-q="2">Again</button><button class="btn sm rev" data-id="${esc(r.itemId)}" data-q="5">Got it</button></span></div>`).join('') : '<div class="empty">Nothing due — your recent solves look genuinely earned.</div>'}</div></section>
    </div>
    <section class="card"><div class="card-head"><h2>Chat history</h2><span class="hint">only chats you saved — reread, continue or delete</span></div><div class="card-body" style="padding:6px 18px" id="mhist">${mentorHistoryRows(_histCache = hist.history || [])}</div></section>`;
  view().querySelectorAll('#lv .pill').forEach((b) => b.onclick = () => { hintLevel = +b.dataset.l; view().querySelectorAll('#lv .pill').forEach((x) => x.classList.toggle('on', x === b)); $('getHint').textContent = `Get L${hintLevel} hint`; });
  $('hp').onchange = () => {
    const custom = $('hp').value === 'custom';
    $('pidWrap').style.display = custom ? 'none' : '';
    $('customWrap').style.display = custom ? '' : 'none';
    if (!custom) loadSuggestions($('hp').value);
  };
  $('getHint').onclick = async () => {
    const custom = $('hp').value === 'custom';
    const pid = $('hpid').value.trim(), cq = $('customQ').value.trim();
    if (custom && !cq) return toast('Paste your question first');
    if (!custom && !pid) return toast('Enter a problem ID');
    $('chat').innerHTML = '<div class="bubble ai"><span class="spinner"></span> thinking…</div>'; $('hintActions').style.display = 'none';
    const r = await post('/api/mentor/hint', custom
      ? { platform: 'custom', custom: cq, level: hintLevel, code: $('hcode').value || undefined }
      : { platform: $('hp').value, problemId: pid, level: hintLevel, code: $('hcode').value || undefined });
    // A failed hint must not become a conversation. Building `convo` from an error response
    // produced a blank bubble headed "Mentor · Lundefined · undefined" that the follow-up box
    // then happily continued from.
    if (r.error || !r.hint) {
      $('chat').innerHTML = `<div class="bubble ai err">${esc(r.error || 'The mentor returned an empty reply. Try again, or lower the hint level.')}</div>`;
      convo = null;
      return;
    }
    const pinfo = r.problem && r.problem.name ? `${r.problem.name}${r.problem.tags && r.problem.tags.length ? ` [${r.problem.tags.slice(0, 4).join(', ')}]` : ''}` : '';
    convo = { platform: custom ? 'custom' : $('hp').value, problemId: (r.problem && r.problem.id) || pid,
      customText: custom ? cq : undefined, eventId: r.eventId, code: $('hcode').value || undefined, level: r.level,
      msgs: [{ role: 'assistant', head: `L${r.level}`, meta: `${r.provider}${pinfo ? ' · ' + pinfo : ''}`, content: r.hint }] };
    $('saveHint').textContent = icon('save', 14) + ' Save to history'; $('saveHint').disabled = false;
    drawConvo();
    if (r.revealed) toast('Solution revealed — added to revisions.');
    if (autoSaveOn()) saveConvo(true);
  };
  $('fuBtn').onclick = async () => {
    const q = $('fuQ').value.trim(); if (!q || !convo) return;
    $('fuQ').value = ''; convo.msgs.push({ role: 'user', content: q }); drawConvo(true);
    const r = await post('/api/mentor/followup', { platform: convo.platform, problemId: convo.problemId, custom: convo.customText, question: q, level: convo.level,
      transcript: convo.msgs.slice(0, -1).map((m) => ({ role: m.role, content: m.content })) });
    convo.msgs.push({ role: 'assistant', content: r.answer || r.error || 'No answer — is the AI provider running?' });
    $('saveHint').textContent = icon('save', 14) + ' Save to history'; $('saveHint').disabled = false;
    drawConvo();
    if (autoSaveOn()) saveConvo(true);
  };
  $('fuQ').onkeydown = (e) => { if (e.key === 'Enter') $('fuBtn').click(); };
  $('saveHint').onclick = () => saveConvo(false);
  bindMentorHistory($('mhist'));
  view().querySelectorAll('.rev').forEach((b) => b.onclick = async () => { const r = await post('/api/mentor/revise', { itemId: b.dataset.id, quality: +b.dataset.q }); toast(`Rescheduled — next in ${r.nextInDays}d`, 'ok'); vMentor(); });
  // Deep-link: #/mentor/<platform>/<problemId> pre-fills the ask box with that exact problem
  // (so a "Get a hint" link from the plan/coverage points precisely at what you're working on).
  if (presetPlatform && presetProblem && $('hp')) {
    const opt = [...$('hp').options].find((o) => o.value === presetPlatform);
    if (opt) { $('hp').value = presetPlatform; loadSuggestions(presetPlatform); }
    $('hpid').value = decodeURIComponent(presetProblem);
    const card = $('chatCard'); if (card) window.scrollTo({ top: card.offsetTop - 70, behavior: 'smooth' });
    $('chat').innerHTML = `<div class="bubble ai"><div class="who">Mentor</div>Ready to hint on <b>${esc(decodeURIComponent(presetProblem))}</b> (${esc(presetPlatform)}). Pick a hint level and press <b>Get L0 hint</b> — I start high-level and go deeper only as you ask.</div>`;
    $('hpid').focus();
  }
}

// A problem reference renders as a link whenever it has a URL — on BOTH sides
// of a cross-platform pair. Only linking the destination made the source look
// like dead text.
const probLink = (p) => (p && p.url)
  ? `<a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name || p.id || '')}</a>`
  : esc((p && (p.name || p.id)) || '');

// Which coding platforms this user actually practises on. Suggestions should
// follow that, not a hardcoded favourite.
let _connectedCache = null;
async function connectedPlatforms() {
  if (_connectedCache) return _connectedCache;
  const d = await api('/api/platforms');
  const info = d.info || {};
  _connectedCache = (d.connected || [])
    .filter((p) => (info[p.platform]?.category ?? 'coding') === 'coding')
    .map((p) => p.platform);
  return _connectedCache;
}
// How suggestions are shared out across the platforms the user is on.
//   'equal'    — every connected platform is equally likely to fill each slot.
//   'weighted' — shares follow the user's own priorities; weight 0 excludes.
// Equal is the default because a self-chosen bias quietly narrows what you
// discover, and the whole point of these suggestions is to surface gaps.
const suggestMode = () => localStorage.getItem('praxis_suggest_mode') || 'equal';
const suggestWeights = () => {
  try { return JSON.parse(localStorage.getItem('praxis_suggest_weights') || '{}') || {}; } catch { return {}; }
};

/**
 * Ask every eligible platform for suggestions and interleave them.
 *
 * Fairness matters over time, not just within one list: a fixed round-robin
 * order would hand the same platform the most-visible first slot every single
 * day. The starting offset therefore rotates with the date, so over a week each
 * platform leads roughly equally often.
 *
 * A platform that yields nothing — source down, or everything eligible already
 * solved — has its slots redistributed to the others, and is reported rather
 * than silently dropped. That silent drop is what used to make every list look
 * like Codeforces only.
 */
async function suggestionsAcrossPlatforms(limit = 8) {
  const connected = await connectedPlatforms();
  if (!connected.length) return { picks: [], failed: [], used: [], mode: suggestMode() };
  const mode = suggestMode();
  const weights = suggestWeights();
  const use = mode === 'weighted'
    ? connected.filter((p) => (weights[p] ?? 1) > 0)
    : connected.slice();
  if (!use.length) return { picks: [], failed: [], used: [], mode };

  const results = await Promise.all(use.map(async (p) => {
    const r = await api('/api/mentor/suggestions?platform=' + encodeURIComponent(p));
    return { platform: p, list: (r && r.suggestions) || [], error: r && r.error };
  }));
  const failed = results.filter((r) => r.error || !r.list.length).map((r) => r.platform);
  const live = results.filter((r) => r.list.length);
  if (!live.length) return { picks: [], failed, used: use, mode };

  // Rotate today's starting platform so no single site permanently owns slot 1.
  const dayIdx = Math.floor(Date.now() / 864e5);
  const order = live.map((_, i) => live[(i + dayIdx) % live.length]);

  // Build a draw sequence: equal mode gives everyone one turn per round;
  // weighted mode gives each platform `weight` turns per round.
  const seq = [];
  for (const r of order) {
    const turns = mode === 'weighted' ? Math.max(1, Math.round(weights[r.platform] ?? 1)) : 1;
    for (let t = 0; t < turns; t++) seq.push(r);
  }
  const cursor = new Map(live.map((r) => [r.platform, 0]));
  const picks = [];
  let guard = 0;
  while (picks.length < limit && guard++ < limit * seq.length + seq.length) {
    let progressed = false;
    for (const r of seq) {
      if (picks.length >= limit) break;
      const i = cursor.get(r.platform);
      if (i < r.list.length) {
        cursor.set(r.platform, i + 1);
        picks.push({ ...r.list[i], platform: r.list[i].platform || r.platform });
        progressed = true;
      }
    }
    if (!progressed) break;                   // every source exhausted
  }
  return { picks: picks.slice(0, limit), failed, used: use, mode };
}

// Which optional AI features are switched on.// Which optional AI features are switched on. The server hard-403s a disabled
// feature, so rendering its card regardless produced a control that looked
// available and errored on click. Cached per page load.
let _aiFeat = null;
async function aiFeatures() {
  if (!_aiFeat) _aiFeat = await api('/api/ai/features').catch(() => ({}));
  return _aiFeat || {};
}

// `reason` is a machine category; the human sentence lives in `why`. Render a
// readable label for the badge and the sentence underneath, rather than
// printing the raw enum at the user.
const REV_REASON_LABEL = {
  decay: 'Going cold', decay_review: 'In review', revealed_solution: 'Solution revealed',
  assisted_solve: 'Solved with help', suspected_peek: 'Suspiciously fast', hard_won: 'Hard-won',
};
const REV_REASON_CLS = { decay: 'medium', decay_review: '', revealed_solution: 'hard', assisted_solve: 'medium', suspected_peek: 'hard', hard_won: 'medium' };

// ── Learn ──
// The Learn index is a course catalogue, not a list of links: what you have in
// progress comes first, then everything else grouped by domain with real
// progress on each card and a filter across the top.
let _learnDomain = '';
async function vLearn() {
  view().innerHTML = loading();
  const [tr, prog] = await Promise.all([api('/api/learn/tracks'), api('/api/learn/progress?by=track')]);
  const tracks = tr.tracks || [];
  const pBySlug = {}; (prog.progress || []).forEach((p) => { pBySlug[p.slug] = p; });
  const withProg = tracks.map((t) => {
    const pg = pBySlug[t.slug] || { done: 0, total: Number(t.lessons) || 0, lastAt: null };
    const total = pg.total || Number(t.lessons) || 0;
    return { ...t, lessonCount: total, done: pg.done, lastAt: pg.lastAt, pct: total ? Math.round(pg.done / total * 100) : 0 };
  });
  // "Continue" = started but not finished, most recently touched first.
  const inProgress = withProg.filter((t) => t.done > 0 && t.pct < 100)
    .sort((a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || '')));
  const domains = [...new Set(tracks.map((t) => t.domain))];
  const totalLessons = withProg.reduce((s, t) => s + t.lessonCount, 0);
  const doneLessons = withProg.reduce((s, t) => s + t.done, 0);

  const card = (t) => {
    const m = dmeta(t.domain);
    return `<article class="course-card" data-slug="${esc(t.slug)}" style="--dcol:${m.color}" tabindex="0">
      <div class="cc-top">
        <span class="cc-domain">${icon(m.icon, 14)} ${esc(m.short || m.label)}</span>
        ${t.pct === 100 ? `<span class="badge easy">${icon('check', 11)} Done</span>`
          : t.pct > 0 ? `<span class="badge">${t.pct}%</span>` : ''}
      </div>
      <h3>${esc(t.title)}</h3>
      <p>${esc(t.summary || '')}</p>
      <div class="cc-foot">
        <span class="cc-meta">${icon('list', 13)} ${t.lessonCount} lessons</span>
        <span class="cc-meta">${icon('clock', 13)} ~${Math.max(1, Math.round(t.lessonCount * 11 / 60))}h</span>
        <span class="cc-go">${t.done > 0 ? 'Continue' : 'Start'} ${icon('arrowRight', 13)}</span>
      </div>
      <div class="cc-bar"><i style="width:${t.pct}%"></i></div>
    </article>`;
  };

  view().innerHTML = head('Learn', 'Self-contained courses — understand the idea, then prove it in code.',
    `<span class="chip">${tracks.length} tracks</span><span class="chip">${doneLessons}/${totalLessons} lessons done</span>`) + `
    ${inProgress.length ? `<div class="sec-head" style="--dcol:var(--accent)"><span class="di">${icon('play', 15)}</span> Continue where you left off<span class="ln"></span><span class="ct">${inProgress.length}</span></div>
      <div class="course-grid mb">${inProgress.slice(0, 3).map(card).join('')}</div>` : ''}
    <div class="pills mb" id="lnDoms">
      <span class="chip click ${_learnDomain ? '' : 'on'}" data-d="">All domains</span>
      ${domains.map((d) => `<span class="chip click ${_learnDomain === d ? 'on' : ''}" data-d="${esc(d)}">${icon(dmeta(d).icon, 13)} ${esc(domLabel(d))}</span>`).join('')}
    </div>
    <div id="lnBody"></div>`;

  const draw = () => {
    const shown = _learnDomain ? domains.filter((d) => d === _learnDomain) : domains;
    $('lnBody').innerHTML = shown.map((dom) => {
      const list = withProg.filter((t) => t.domain === dom);
      // Each domain section links straight to its skill roadmap — the catalogue answers
      // "what exists", the roadmap answers "where am I and what's next".
      return secHead(dom, `${list.length} track${list.length > 1 ? 's' : ''}`).replace('</div>',
        `<a class="wk-open" href="#/roadmap/skill/${esc(dom)}" style="margin-left:10px">roadmap ${icon('arrowRight', 12)}</a></div>`) +
        `<div class="course-grid mb">${list.map(card).join('')}</div>`;
    }).join('') || '<div class="empty">No tracks in this domain yet.</div>';
    $('lnBody').querySelectorAll('.course-card').forEach((c) => {
      c.onclick = () => location.hash = `#/learn/${c.dataset.slug}`;
      c.onkeydown = (e) => { if (e.key === 'Enter') location.hash = `#/learn/${c.dataset.slug}`; };
    });
  };
  view().querySelectorAll('#lnDoms .chip').forEach((c) => c.onclick = () => {
    _learnDomain = c.dataset.d;
    view().querySelectorAll('#lnDoms .chip').forEach((x) => x.classList.toggle('on', x === c));
    draw();
  });
  view().querySelectorAll('.course-grid .course-card').forEach((c) => c.onclick = () => location.hash = `#/learn/${c.dataset.slug}`);
  draw();
}
// A track reads as a course syllabus: numbered chapters, what you've finished,
// where to resume, and the assessments attached to it.
async function vTrack(slug) {
  view().innerHTML = loading();
  const t = await api('/api/learn/tracks/' + slug);
  if (!t || t.error) { view().innerHTML = '<div class="empty">Track not found.</div>'; return; }
  const quizByLesson = {}; (t.quizzes || []).forEach((q) => { if (q.lesson_id) quizByLesson[q.lesson_id] = q; });
  const lessons = t.lessons || [];
  const done = lessons.filter((l) => l.completed).length;
  const pct = lessons.length ? Math.round(done / lessons.length * 100) : 0;
  const resume = lessons.find((l) => !l.completed) || lessons[0];
  const dm = dmeta(t.domain);
  const trackQuizzes = (t.quizzes || []).filter((q) => !q.lesson_id);
  // ~11 min a lesson is the corpus average (7–13k characters of prose + code).
  const hours = Math.max(1, Math.round(lessons.length * 11 / 60));

  view().innerHTML = subbar({ back: '#/learn', backLabel: 'Learn', title: t.title }) + `
    <nav class="crumb-trail"><a href="#/learn">Learn</a>${icon('chevronRight', 13)}<span>${esc(t.title)}</span></nav>
    <section class="course-hero" style="--dcol:${dm.color}">
      <div class="ch-main">
        <span class="kicker" style="color:${dm.color}">${icon('layers', 13)} ${esc(dm.label)}</span>
        <h1>${esc(t.title)}</h1>
        <p class="ch-sum">${esc(t.summary || '')}</p>
        <div class="ch-facts">
          <span>${icon('list', 14)} ${lessons.length} lessons</span>
          <span>${icon('clock', 14)} ~${hours}h of reading</span>
          ${t.quizzes?.length ? `<span>${icon('practice', 14)} ${t.quizzes.length} quizzes</span>` : ''}
        </div>
        <div class="ch-cta">
          <a class="btn" href="#/lesson/${resume ? resume.id : ''}">${icon('play', 15)} ${done ? 'Continue' : 'Start'} — ${esc(resume ? resume.title : '')}</a>
          ${trackQuizzes.length ? `<button class="btn ghost" id="trackTest">${icon('practice', 15)} Track test</button>` : ''}
        </div>
      </div>
      <div class="ch-prog">
        <div class="ch-ring">${progressRing(pct, dm.color)}</div>
        <div class="ch-prog-t"><b>${done}<span class="faint">/${lessons.length}</span></b><span>lessons complete</span></div>
      </div>
    </section>
    <div class="sec-head" style="--dcol:${dm.color}"><span class="di">${icon('list', 15)}</span> Syllabus<span class="ln"></span><span class="ct">${pct}% complete</span></div>
    <ol class="syllabus">${lessons.map((l, i) => `
      <li class="syl${l.completed ? ' done' : ''}" data-lesson="${l.id}">
        <span class="syl-n">${l.completed ? icon('check', 14) : String(i + 1).padStart(2, '0')}</span>
        <span class="syl-t"><b>${esc(l.title)}</b>
          <span class="syl-meta">${quizByLesson[l.id] ? icon('practice', 12) + ' quiz · ' : ''}${readingTimeFromTitle(l)} min read</span></span>
        <span class="syl-go">${icon('arrowRight', 16)}</span>
      </li>`).join('')}</ol>
    <div id="trackTestMount"></div>`;
  bindSubbar();
  view().querySelectorAll('[data-lesson]').forEach((a) => a.onclick = () => location.hash = `#/lesson/${a.dataset.lesson}`);
  if ($('trackTest')) $('trackTest').onclick = () => startTest({
    mountId: 'trackTestMount', kicker: 'Track test', title: t.title + ' — track test',
    blurb: 'Every track quiz, plus questions from the wider bank. Reshuffled on each attempt.',
    quizIds: trackQuizzes.map((q) => q.id), domain: t.domain, practiceCount: 6,
  });
}
// The list endpoint does not carry lesson bodies, so estimate from the title's
// depth rather than pretending to know — the article page shows the real figure.
const readingTimeFromTitle = (l) => 8 + (String(l.title || '').length % 5);
// A compact SVG progress ring used on course cards and track headers.
function progressRing(pct, color, size = 76) {
  const r = size / 2 - 6, c = 2 * Math.PI * r;
  return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--surface-3)" stroke-width="6"/>
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-width="6" stroke-linecap="round"
      stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - pct / 100)}" transform="rotate(-90 ${size / 2} ${size / 2})"/>
    <text x="50%" y="50%" text-anchor="middle" dy=".35em" font-size="${size * 0.26}" font-family="var(--mono)" fill="var(--text)" font-weight="700">${pct}%</text>
  </svg>`;
}
// Reading time from word count — the standard ~230wpm for technical prose,
// with code blocks counted at a slower skim rate.
function readingTime(body) {
  const src = String(body || '');
  const code = (src.match(/```[\s\S]*?```/g) || []).join('\n');
  const prose = src.replace(/```[\s\S]*?```/g, ' ');
  const mins = prose.trim().split(/\s+/).length / 230 + code.split('\n').length / 24;
  return Math.max(1, Math.round(mins));
}
// Scroll-spy: highlights the section you're actually reading in the TOC rail.
function bindToc() {
  const rail = document.querySelector('.toc-rail'); if (!rail) return;
  const links = [...rail.querySelectorAll('a')];
  const targets = links.map((a) => document.getElementById(a.dataset.h)).filter(Boolean);
  if (!targets.length) return;
  const spy = () => {
    const top = 90; let cur = targets[0];
    for (const t of targets) { if (t.getBoundingClientRect().top <= top) cur = t; else break; }
    links.forEach((a) => a.classList.toggle('on', a.dataset.h === cur.id));
  };
  window.addEventListener('scroll', spy, { passive: true });
  view()._tocSpy = spy; spy();
}
async function vLesson(id) {
  view().innerHTML = loading('Loading lesson…');
  const l = await api('/api/learn/lessons/' + id);
  if (!l || l.error) { view().innerHTML = '<div class="empty">Lesson not found.</div>'; return; }
  // Track context gives the article a real home: breadcrumb, position, prev/next.
  const tslug = await slugForTrack(l.track_id);
  const track = tslug ? await api('/api/learn/tracks/' + tslug) : {};
  const lessons = track.lessons || [];
  const idx = lessons.findIndex((x) => Number(x.id) === Number(l.id));
  const prev = idx > 0 ? lessons[idx - 1] : null, next = idx >= 0 && idx < lessons.length - 1 ? lessons[idx + 1] : null;
  const dm = dmeta(track.domain);
  const quiz = (track.quizzes || []).find((q) => q.lesson_id === l.id);
  const { html, headings } = mdArticle(l.body);
  const doneAlready = idx >= 0 && lessons[idx].completed;
  const pctDone = lessons.length ? Math.round(lessons.filter((x) => x.completed).length / lessons.length * 100) : 0;

  view().innerHTML = subbar({
    back: `#/learn/${esc(tslug || '')}`, backLabel: track.title || 'Track', title: l.title,
    actions: `${prev ? `<a class="icon-btn" href="#/lesson/${prev.id}" title="Previous lesson">${icon('arrowLeft', 16)}</a>` : ''}${next ? `<a class="icon-btn" href="#/lesson/${next.id}" title="Next lesson">${icon('arrowRight', 16)}</a>` : ''}`,
  }) + `
    <nav class="crumb-trail"><a href="#/learn">Learn</a>${icon('chevronRight', 13)}<a href="#/learn/${esc(tslug || '')}">${esc(track.title || 'Track')}</a>${icon('chevronRight', 13)}<span>${esc(l.title)}</span></nav>
    <header class="article-head">
      <span class="kicker" style="color:${dm.color}">${icon('book', 13)} ${esc(dm.label)}</span>
      <h1>${esc(l.title)}</h1>
      <div class="article-meta">
        ${idx >= 0 ? `<span>${icon('list', 14)} Lesson ${idx + 1} of ${lessons.length}</span>` : ''}
        <span>${icon('clock', 14)} ${readingTime(l.body)} min read</span>
        ${quiz ? `<span>${icon('check', 14)} Quiz included</span>` : ''}
        ${doneAlready ? '<span class="ok">' + icon('check', 14) + ' Completed</span>' : ''}
      </div>
      <div class="article-prog"><div class="ap-bar"><i style="width:${pctDone}%"></i></div><span class="mono faint">${pctDone}% of ${esc(track.title || 'track')}</span></div>
    </header>
    <div class="article-layout">
      <div class="article-main">
        <article class="reader" id="articleBody">${html}</article>
        <div class="article-actions">
          <button class="btn ${doneAlready ? 'ghost' : ''}" id="done">${icon('check', 15)} ${doneAlready ? 'Completed' : 'Mark complete'}</button>
          ${quiz ? `<button class="btn ghost" id="quizBtn">${icon('practice', 15)} Take the quiz</button>` : ''}
          <button class="btn ghost" id="addFig" title="Draw new LaTeX/TikZ figures for this lesson">${icon('spark', 15)} ${figuresIn(l.body) ? 'Add another diagram' : 'Add a diagram'}</button>
          <button class="btn ghost" id="cfBtn" title="Describe a figure in your own words, preview it, then add it">${icon('image', 15)} Custom figure</button>
        </div>
        <div id="figOut"></div>
        <div id="cfMount" hidden></div>
        <nav class="pager">
          ${prev ? `<a class="pg prev" href="#/lesson/${prev.id}"><span class="pg-k">${icon('arrowLeft', 14)} Previous</span><span class="pg-t">${esc(prev.title)}</span></a>` : '<span></span>'}
          ${next ? `<a class="pg next" href="#/lesson/${next.id}"><span class="pg-k">Next ${icon('arrowRight', 14)}</span><span class="pg-t">${esc(next.title)}</span></a>` : '<span></span>'}
        </nav>
        <section class="card mb" id="practiceCard"><div class="card-head"><h2>${icon('code', 16)} Practice this in code</h2><span class="hint">learn by doing</span></div><div class="card-body" id="practiceBody">${loading('Finding an exercise…')}</div></section>
        <section class="card mb" id="explainCard" hidden><div class="card-head"><h2>${icon('mentor', 16)} Explain it back</h2><span class="hint">Feynman check — prove you get it</span></div><div class="card-body">
          <p class="dim" style="margin-top:0">Explain this lesson's core idea in your own words. You'll be graded on what you nailed, your gaps, and any misconceptions — the fastest way to find out if you really understood it.</p>
          <textarea id="ebText" rows="4" placeholder="In my own words, this lesson is about…"></textarea>
          <div class="row" style="margin-top:10px"><button class="btn" id="ebBtn">Grade my explanation</button></div>
          <div id="ebOut" style="margin-top:12px"></div>
        </div></section>
        <div id="quizMount"></div>
      </div>
      ${headings.length > 2 ? `<aside class="toc-rail"><div class="toc-t">On this page</div>${headings.map((h) => `<a href="#${esc(h.id)}" data-h="${esc(h.id)}" class="lv${h.level}">${esc(h.text)}</a>`).join('')}</aside>` : ''}
    </div>`;
  bindSubbar();
  bindToc();
  restoreCodeLang();
  bindFigures();
  // Explain-Back is toggle-gated in Settings; the server 403s it when off.
  aiFeatures().then((f) => { const c = $('explainCard'); if (c && f.explainBack !== false) c.hidden = false; });
  $('done').onclick = async () => {
    await post(`/api/learn/lessons/${id}/complete`);
    $('done').classList.add('ghost'); $('done').innerHTML = icon('check', 15) + ' Completed';
    toast('Lesson complete!', 'ok');
  };
  if (quiz && $('quizBtn')) $('quizBtn').onclick = () => startLessonQuiz(quiz, track);
  $('addFig').onclick = () => addDiagrams(id);
  $('cfBtn').onclick = () => toggleFigurePanel($('cfMount'), {
    target: 'lesson', targetId: Number(id), title: l.title,
    // Re-render the body in place so the figure the reader just approved is right there,
    // in its section, without a refresh that would lose their scroll position.
    onInserted: async () => {
      const fresh = await api('/api/learn/lessons/' + id);
      if (fresh && fresh.body) {
        const a = $('articleBody');
        if (a) { a.innerHTML = mdArticle(fresh.body).html; restoreCodeLang(); bindFigures(); }
        $('addFig').innerHTML = icon('spark', 15) + ' Add another diagram';
      }
    },
  });
  $('ebBtn').onclick = async () => {
    const text = $('ebText').value.trim(); if (text.length < 20) return toast('Write a couple of sentences first.', 'err');
    $('ebBtn').disabled = true; $('ebOut').innerHTML = '<span class="spinner"></span> grading…';
    const r = await post('/api/mentor/explain', { lessonId: Number(id), text });
    $('ebBtn').disabled = false;
    if (r.error) { $('ebOut').innerHTML = `<div class="banner warn">${esc(r.error)}</div>`; return; }
    const list = (a, label) => (a && a.length) ? `<div class="sec-head" style="margin:12px 2px 6px">${label}</div><ul class="list">${a.map((x) => `<li><span class="grow" style="white-space:normal">${esc(x)}</span></li>`).join('')}</ul>` : '';
    const sc = r.score ?? 0, col = sc >= 75 ? 'var(--good)' : sc >= 45 ? 'var(--warn)' : 'var(--crit)';
    // Say WHO graded this. A keyword-overlap fallback score looks identical to a model grade on
    // screen, so a learner could read "40/100 — key ideas are missing" as a verdict on their
    // understanding when it actually means the model never answered. `reason` is set only on the
    // offline path, and it carries the cause.
    const who = r.reason
      ? `<div class="banner warn" style="margin-top:8px">${icon('warn', 14)}<span class="grow" style="white-space:normal">${esc(r.reason)}</span></div>`
      : r.provider && r.provider !== 'heuristic' ? `<div class="faint" style="margin-top:8px;font-size:.82rem">Graded by ${esc(r.provider)}</div>` : '';
    $('ebOut').innerHTML = `<div class="banner ${sc >= 60 ? 'ok' : 'warn'}"><b style="font-size:1.25rem;color:${col}">${sc}/100</b><span class="grow" style="white-space:normal">${sc >= 75 ? 'Strong understanding.' : sc >= 45 ? 'Getting there — close the gaps below.' : 'Key ideas are missing — re-read and try again.'}</span></div>${list(r.strengths, '✓ You nailed')}${list(r.gaps, '△ Gaps')}${list(r.misconceptions, '✗ Misconceptions')}${r.followupQuestion ? `<div class="explain" style="margin-top:12px"><b>Follow-up:</b> ${esc(r.followupQuestion)}</div>` : ''}${who}`;
  };
  // load matched exercise
  const ex = await api(`/api/learn/lessons/${id}/exercise`);
  const pb = $('practiceBody');
  if (ex && ex.exercise) {
    pb.innerHTML = `<p class="dim" style="margin-top:0">Reinforce this concept by solving a related problem — in whichever language you like:</p>
      <div class="row-link" onclick="location.hash='#/code/${esc(ex.exercise.slug)}'">${diffBadge(ex.exercise.difficulty)}<span class="grow">${esc(ex.exercise.title)}</span><span class="meta">solve ${icon('arrowRight', 13)}</span></div>
      <button class="btn ghost sm" id="genEx" style="margin-top:12px">${icon('spark', 14)} Generate a fresh problem for this lesson</button>`;
  } else {
    pb.innerHTML = `<p class="dim">No pre-made exercise matched. Generate one for this concept:</p><button class="btn" id="genEx">${icon('spark', 14)} Generate a coding problem</button>`;
  }
  const genBtn = $('genEx');
  if (genBtn) genBtn.onclick = async () => { const was = genBtn.innerHTML; genBtn.disabled = true; genBtn.innerHTML = '<span class="spinner"></span> generating…'; const r = await post(`/api/learn/lessons/${id}/exercise/generate`, {}); if (r.error) { toast(r.error, 'err'); genBtn.disabled = false; genBtn.innerHTML = was; return; } toast('Generating in AI Studio — check back shortly');
    // Re-enable on the way out: a failed generation the user cannot retry from is a dead end.
    await pollJobToExercise(r.jobId, pb);
    genBtn.disabled = false; genBtn.innerHTML = was;
  };
}
/** ```tikz / ```math fences already in a body — mirrors figureCount() on the server. */
function figuresIn(body) { return (String(body || '').match(/^```(?:tikz|latex|tex|math)\s*$/gim) || []).length; }
/**
 * Draw extra TikZ figures into the article the reader is on. Every figure is planned,
 * drawn, LaTeX-compiled and repaired server-side, so this can run tens of seconds —
 * it is a queued job, polled like any other. Works whether or not the lesson already
 * has figures: the generator is handed the existing captions and proposes different ones.
 */
async function addDiagrams(id, opts = {}) {
  const target = opts.target || 'lesson';
  const btn = opts.btn || $('addFig'), out = opts.out || $('figOut');
  const label = (t) => icon('spark', 15) + ' ' + t;
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> drawing…';
  const url = target === 'resource' ? `/api/resources/${id}/diagram` : `/api/learn/lessons/${id}/diagram`;
  const r = await post(url, { count: 2 });
  if (r.error || !r.jobId) { toast(r.error || 'Could not queue the job', 'err'); btn.disabled = false; btn.innerHTML = label('Add a diagram'); return; }
  out.innerHTML = `<div class="banner">${icon('spark', 15)}<span class="grow" style="white-space:normal">Planning and compiling figures — this takes a minute. Figures that do not compile are dropped rather than shipped broken.</span></div>`;
  // Each figure is planned, drawn and then actually COMPILED by LaTeX (with one repair pass on
  // a compile error), so two figures on a local model is minutes, not seconds. Wait properly.
  const j = await awaitJob(r.jobId);
  btn.disabled = false;
  btn.innerHTML = label(j.status === 'done' ? 'Add another diagram' : 'Add a diagram');
  if (j.status === 'timeout') { out.innerHTML = '<div class="banner warn">Still working — follow the job in AI Studio.</div>'; return; }
  if (j.status !== 'done') { out.innerHTML = `<div class="banner warn"><span class="grow" style="white-space:normal">${esc(j.error || 'Generation ' + j.status)}. Try again.</span></div>`; return; }
  const d = jobResult(j);
  // `added: 0` is a real outcome, not a success: every candidate figure failed to compile and
  // was dropped. Saying "✓ Added 0 figures" was the bug — it reads as success.
  out.innerHTML = d.added
    ? `<div class="banner ok"><span class="grow" style="white-space:normal">✓ Added ${d.added} figure${d.added === 1 ? '' : 's'}${(d.captions || []).length ? ': ' + d.captions.map(esc).join('; ') : ''}</span></div>`
    : '<div class="banner warn"><span class="grow" style="white-space:normal">No figure survived compilation, so nothing was added — the article is unchanged. Trying again often works; a different model works better.</span></div>';
  if (!d.added) return;
  // Re-render the article so the new fences become pictures without a manual refresh.
  if (opts.refresh) { await opts.refresh(); return; }
  const l = await api('/api/learn/lessons/' + id);
  if (l && l.body) { const a = $('articleBody'); if (a) { a.innerHTML = mdArticle(l.body).html; restoreCodeLang(); bindFigures(); } }
}
// ── Custom figures: describe a picture, look at it, then decide ─────────────
// Three properties make this worth putting in front of a reader, and each one is
// load-bearing:
//   • Nothing is written until the picture has been SEEN. The server enforces it —
//     /api/figures/draft draws and returns, /api/figures/attach is the only writer —
//     so this side is free to be a pure preview.
//   • The words you typed survive a regenerate. You refine a prompt; you do not
//     retype it. The textarea is never cleared, not on success and not on failure.
//   • Every failure says what went wrong and offers the retry that might fix it.
//     "No picture appeared" is the one outcome this must never produce.
let _figCaps = null;
async function figureCaps() {
  if (!_figCaps) {
    const r = await api('/api/figures/status');
    _figCaps = {
      available: r.available === true,
      detail: r.detail || r.error || '',
      styles: (Array.isArray(r.styles) && r.styles.length) ? r.styles : ['auto'],
    };
  }
  return _figCaps;
}
// Labels for the forms the server offers (GET /api/figures/status -> styles). Any id
// without an entry here falls back to humanize(), so adding a form on the server does
// not break this list — it just reads less well until a label lands here.
const FIG_STYLE_LABEL = {
  auto: 'Auto — let the AI pick',
  sequence: 'Sequence — messages over time',
  timeline: 'Timeline — events in order',
  flow: 'Flow — ordered stages',
  cycle: 'Cycle — a loop with no start',
  state: 'State machine — states + transitions',
  tree: 'Tree — a hierarchy',
  stack: 'Layered stack — bands',
  partition: 'Partition — two sides, a barrier',
  quadrant: 'Quadrant — a two-axis map',
  compare: 'Compare — panels side by side',
  matrix: 'Matrix — a grid with headers',
  bar: 'Bar chart — compared quantities',
  budget: 'Budget — spent against a total',
  curve: 'Curve — a plot with axes',
  array: 'Array — indexed cells + pointers',
  packet: 'Packet — header fields by width',
  network: 'Network — nodes and links',
  venn: 'Venn — overlapping sets',
  custom: 'Custom — freehand (last resort)',
};
const FIG_DOMAINS = ['dsa', 'os', 'dbms', 'cn', 'oop', 'lang', 'cyber', 'systemdesign', 'webdev', 'devops', 'aiml', 'core', 'aptitude', 'tools'];
const FIG_PLACEHOLDER = 'e.g. show how a TCP handshake goes back and forth between client and server, with the flag on each arrow';

/** Open the panel, or close it again — built once, so the prompt survives a toggle. */
async function toggleFigurePanel(mount, opts = {}) {
  if (!mount) return;
  if (mount.dataset.built === '1') {
    mount.hidden = !mount.hidden;
    if (!mount.hidden) { const ta = mount.querySelector('.figgen-prompt'); if (ta) ta.focus(); }
    return;
  }
  await buildFigurePanel(mount, opts);
}

/**
 * Render the prompt → preview → approve panel into `mount`.
 *
 * opts: { target?: 'lesson'|'resource', targetId?, title?, showDomain?, onInserted? }
 * With a target the panel can splice the approved figure into that article; without one
 * (AI Studio) it is a standalone picture to look at and download.
 */
async function buildFigurePanel(mount, opts = {}) {
  const caps = await figureCaps();
  mount.dataset.built = '1';
  mount.hidden = false;
  mount.className = 'figgen';
  // No TeX on the box is not a thing to discover after typing a paragraph.
  if (!caps.available) {
    mount.innerHTML = `<div class="banner warn"><span class="grow" style="white-space:normal">${icon('warn', 15)} Figures cannot be drawn on this server — the LaTeX toolchain is missing.${caps.detail ? ' ' + esc(caps.detail) : ''}</span></div>`;
    return;
  }
  const canInsert = !!(opts.target && opts.targetId);
  mount.innerHTML = `
    <div class="figgen-t">${icon('image', 14)} <span>Describe the figure you want${opts.title ? ` for <b>${esc(opts.title)}</b>` : ''}</span></div>
    <textarea class="figgen-prompt" rows="3" placeholder="${esc(FIG_PLACEHOLDER)}"></textarea>
    <div class="figgen-ctl">
      ${opts.showDomain ? `<div class="field"><label>Subject</label><select class="figgen-dom"><option value="auto">Auto-detect</option>${FIG_DOMAINS.map((d) => `<option value="${d}">${esc(dmeta(d).label)}</option>`).join('')}</select></div>` : ''}
      <div class="field"><label>Form</label><select class="figgen-style">${caps.styles.map((s) => `<option value="${esc(s)}">${esc(FIG_STYLE_LABEL[s] || humanize(s))}</option>`).join('')}</select></div>
      <button class="btn sm figgen-go">${icon('spark', 14)} Draw it</button>
      <span class="grow"></span>
      <span class="figgen-note">${canInsert ? 'Nothing is added until you approve the preview.' : 'Ctrl+Enter to draw'}</span>
    </div>
    <div class="figgen-out"></div>`;

  const ta = mount.querySelector('.figgen-prompt');
  const out = mount.querySelector('.figgen-out');
  const go = mount.querySelector('.figgen-go');
  let last = null;

  const setBusy = (on) => {
    go.disabled = on;
    go.innerHTML = on ? '<span class="spinner"></span> drawing…' : icon('spark', 14) + (last ? ' Draw again' : ' Draw it');
  };
  const placeLine = (d) => !canInsert ? '' : `<div class="figgen-place">${icon('list', 13)} ${d.anchor
    ? `Goes under <b>${esc(d.anchor)}</b> — the section it fits best.`
    : 'Goes at the end of the article — no section matched it closely.'}</div>`;

  const renderPreview = (d, busy) => {
    out.innerHTML = `${busy ? `<div class="banner"><span class="spinner"></span><span class="grow" style="white-space:normal">Drawing another one — below is the previous attempt.</span></div>` : ''}
      <figure class="figgen-prev${busy ? ' busy' : ''}">
        <div class="fig-slot"><img src="${esc(d.url)}" alt="${esc(d.caption || 'Generated figure')}"></div>
        <figcaption><b>Figure — ${esc(d.caption || '')}</b>${d.repaired ? ' <span class="badge">repaired once</span>' : ''}</figcaption>
      </figure>
      ${placeLine(d)}
      <div class="figgen-acts">
        ${canInsert ? `<button class="btn sm figgen-ins">${icon('check', 14)} Add it to the article</button>` : ''}
        <button class="btn ghost sm figgen-again">${icon('refresh', 14)} Regenerate</button>
        <span class="grow"></span>
        <button class="btn ghost sm" data-figdl="${esc(d.url)}" data-figname="${esc(d.caption || 'figure')}" title="Download the rendered figure">${icon('download', 14)} SVG</button>
        <button class="btn ghost sm" data-texdl="${texRef(d.tikz || '')}" data-figname="${esc(d.caption || 'figure')}" title="Download the LaTeX/TikZ source">${icon('download', 14)} .tex</button>
      </div>`;
    if (busy) return;
    const ins = out.querySelector('.figgen-ins'); if (ins) ins.onclick = insert;
    out.querySelector('.figgen-again').onclick = draw;
  };

  // A failed draw keeps whatever picture we already had — you lose the attempt, not the work.
  const fail = (msg) => {
    const banner = `<div class="banner warn"><span class="grow" style="white-space:normal">${esc(msg)}</span></div>`;
    if (last) { renderPreview(last, false); out.insertAdjacentHTML('afterbegin', banner); return; }
    out.innerHTML = banner + `<div class="figgen-acts"><button class="btn ghost sm figgen-again">${icon('refresh', 14)} Try again</button></div>`;
    out.querySelector('.figgen-again').onclick = draw;
  };

  const insert = async () => {
    if (!last) return;
    const b = out.querySelector('.figgen-ins'); const was = b.innerHTML;
    b.disabled = true; b.innerHTML = '<span class="spinner"></span> adding…';
    // The source goes back for re-screening and re-compilation; the server does not take
    // the browser's word for what compiles.
    const r = await post('/api/figures/attach', {
      target: opts.target, targetId: opts.targetId,
      tikz: last.tikz, caption: last.caption, concept: last.concept, anchor: last.anchor,
    });
    b.disabled = false; b.innerHTML = was;
    if (r.error) { toast(r.error, 'err'); out.insertAdjacentHTML('afterbegin', `<div class="banner warn"><span class="grow" style="white-space:normal">${esc(r.error)}</span></div>`); return; }
    // `persisted:false` means the row was updated but the on-disk copy was not. The figure
    // IS in the article; pretending the save was total would be the lie.
    toast(r.persisted === false ? 'Figure added — but the article file on disk could not be updated.' : '✓ Figure added.', r.persisted === false ? 'warn' : 'ok');
    out.innerHTML = `<div class="banner ok"><span class="grow" style="white-space:normal">✓ Added under <b>${esc(r.anchor || 'the end of the article')}</b> — this article now has ${r.figures} figure${r.figures === 1 ? '' : 's'}. Describe another one above to keep going.</span></div>`;
    last = null; setBusy(false);
    if (opts.onInserted) await opts.onInserted(r);
  };

  const draw = async () => {
    const prompt = ta.value.trim();
    if (prompt.length < 8) { toast('Describe the figure you want — one sentence is enough.', 'err'); ta.focus(); return; }
    setBusy(true);
    if (last) renderPreview(last, true);
    else out.innerHTML = `<div class="banner"><span class="spinner"></span><span class="grow" style="white-space:normal">Writing the TikZ and compiling it. On a local model this takes up to a minute — a picture that will not compile is reported, never shipped broken.</span></div>`;
    const body = { prompt, style: mount.querySelector('.figgen-style').value };
    if (canInsert) { body.target = opts.target; body.targetId = opts.targetId; }
    const dom = mount.querySelector('.figgen-dom');
    if (dom && dom.value && dom.value !== 'auto') body.domain = dom.value;
    const r = await post('/api/figures/draft', body);
    if (r.error || !r.jobId) { setBusy(false); fail(r.error || 'Could not queue the drawing job.'); return; }
    const j = await awaitJob(r.jobId);
    setBusy(false);
    if (j.status === 'timeout') { fail('Still drawing after 20 minutes. It is not lost — follow the job in AI Studio → Jobs.'); return; }
    if (j.status === 'rejected') { fail(`${j.error || 'LaTeX refused the picture twice.'} Rewording it, or a different form, usually works.`); return; }
    if (j.status !== 'done') { fail(j.error || `The drawing job ended as "${j.status}".`); return; }
    const d = jobResult(j);
    if (!d || !d.url) { fail('The job finished without a picture — nothing was drawn. Try again with a more concrete description.'); return; }
    last = d; setBusy(false);
    renderPreview(d, false);
    if (opts.onDrawn) opts.onDrawn(d);
  };

  go.onclick = draw;
  ta.onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); draw(); } };
  ta.focus();
}

/**
 * Wait for a generation job to reach a terminal state.
 *
 * The old pollers looped a fixed 40–80 times at 3s and then simply RETURNED, leaving the
 * spinner up: a local 9B model that needs six minutes looked identical to a crash. Two things
 * changed. The deadline is now generous enough for a local model (20 min), and running out of
 * it is a reported outcome — `{status:'timeout'}` — not silence. The interval backs off so a
 * long job costs ~90 requests instead of 400.
 *
 * Resolves with the job row, or `{status:'timeout'}`. Never rejects.
 */
async function awaitJob(jobId, maxMs = 20 * 60 * 1000) {
  const started = Date.now();
  let consecutiveErrors = 0;
  while (Date.now() - started < maxMs) {
    const elapsed = Date.now() - started;
    await new Promise((r) => setTimeout(r, elapsed < 60e3 ? 2500 : elapsed < 5 * 60e3 ? 6000 : 12000));
    const j = await api('/api/generate/jobs/' + jobId, { keepAcrossNav: true });
    // A transient fetch failure must not be read as "the job died"; only give up if the
    // endpoint keeps failing, which means the API itself is gone.
    if (!j || !j.status) { if (++consecutiveErrors >= 5) return { status: 'error', error: 'Lost contact with the server while the job was running.' }; continue; }
    consecutiveErrors = 0;
    if (['done', 'error', 'rejected'].includes(j.status)) return j;
  }
  return { status: 'timeout' };
}

/** Parse a job's `result`, which the API may hand back as JSON text or as an object. */
function jobResult(j) {
  try { return typeof j.result === 'string' ? JSON.parse(j.result) : (j.result || {}); } catch { return {}; }
}

async function pollJobToExercise(jobId, mount) {
  const j = await awaitJob(jobId);
  if (j.status === 'done') {
    const slug = jobResult(j).slug;
    mount.innerHTML = slug
      ? `<div class="banner ok">✓ Generated! <a href="#/code/${esc(slug)}">Open the exercise →</a></div>`
      : `<div class="banner ok">✓ Generated — find it in <a href="#/studio">AI Studio</a>.</div>`;
    return;
  }
  mount.innerHTML = j.status === 'timeout'
    ? `<div class="banner warn">Still generating after 20 minutes. It is not lost — watch it in <a href="#/studio">AI Studio → Jobs</a>.</div>`
    : `<div class="banner warn">Generation ${esc(j.status)}${j.error ? ': ' + esc(j.error) : '.'}</div>`;
}
// The tracks index already carries {id, slug} — resolve directly instead of
// fetching every track's detail payload in a loop (that was 31 requests).
let _tracksCache = null;
async function allTracks() { if (!_tracksCache) _tracksCache = (await api('/api/learn/tracks')).tracks || []; return _tracksCache; }
async function slugForTrack(tid) {
  const ts = await allTracks();
  return (ts.find((t) => Number(t.id) === Number(tid)) || ts[0] || {}).slug;
}
// ═══════════════════════ SESSION PERSISTENCE ═══════════════
// A live interview or timed test must survive a page refresh — otherwise the
// "I can't back out" pressure is fake: F5 would escape it. The session is
// mirrored to localStorage and resumed on load, and the wall clock keeps
// running across the refresh (you cannot buy time by reloading). It ends ONLY
// when the candidate explicitly finishes, evaluates, or abandons.
const SESSION_KEY = 'praxis_active_session';
function saveSession(kind, data) {
  try { localStorage.setItem(SESSION_KEY, JSON.stringify({ kind, data, savedAt: Date.now() })); } catch { /* quota */ }
}
function clearSession() { try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ } }
function loadSession() {
  try { const raw = localStorage.getItem(SESSION_KEY); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
// Serialise the parts of _iv / _test that matter (never DOM refs or timers).
function persistInterview() {
  if (!_iv || _iv.done) return;
  saveSession('interview', { mode: _iv.mode, problem: _iv.problem, exercise: _iv.exercise, msgs: _iv.msgs,
    startedAt: _iv.startedAt, hints: _iv.hints, lastSubmit: _iv.lastSubmit, lang: _iv.lang, code: ($('ivCode') ? $('ivCode').value : _iv.code),
    // Provenance too — a reload that dropped these would quietly relabel a rewritten L5 variant
    // as an ordinary problem, which is exactly the kind of silent wrongness to avoid.
    level: _iv.level, twisted: _iv.twisted, twistNote: _iv.twistNote, basedOn: _iv.basedOn,
    company: _iv.company, companySource: _iv.companySource,
    // The phase + probed-topic ledger. Same lifetime as the transcript, so it belongs in the same
    // blob: without it a refresh mid-round drops the phase and the interview restarts at "clarify".
    iv: _iv.iv });
}
function persistTest() {
  if (!_test || _test.submitted) return;
  const t = _test;
  saveSession('test', { cfg: t.cfg, paper: t.paper, answers: t.answers, marked: [...t.marked], visited: [...t.visited],
    cur: t.cur, limitSec: t.limitSec, startedAt: t.startedAt });
}

// ═══════════════════════ FOCUS SESSION ═════════════════════
// A proctored, distraction-free mode for anything that should feel like a real
// exam or interview: the app chrome (sidebar, topbar) is hidden, the browser is
// put into fullscreen, and leaving is tracked and discouraged. A test you can
// wander away from does not create the "I'd better think this through" pressure
// of a real contest — that pressure is the point. It exposes an integrity count
// (tab-switches + fullscreen exits) that the evaluator can weigh.
let _focus = null;
function beginFocus({ label, onLeaveAttempt } = {}) {
  _focus = { label: label || 'Session', away: 0, exits: 0, active: true, startedAt: Date.now() };
  document.body.classList.add('focus-on');
  // Requires a user gesture — the Begin/Start button click is one, so this works.
  try { document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {}); } catch { /* unsupported */ }
  const onVis = () => {
    if (!_focus || !_focus.active) return;
    if (document.hidden) { _focus.away++; toast('You left the test — this is recorded on your scorecard.', 'err'); updateFocusMeter(); }
  };
  const onFsChange = () => {
    if (!_focus || !_focus.active) return;
    if (!document.fullscreenElement) { _focus.exits++; updateFocusMeter(); showFocusGuard(); }
  };
  const onKey = (e) => {
    // Trap the obvious "escape the exam" keys; Esc while in the guard is handled there.
    if (_focus && _focus.active && (e.key === 'F11')) { /* let it toggle, tracked by fschange */ }
  };
  _focus.onVis = onVis; _focus.onFsChange = onFsChange; _focus.onKey = onKey;
  _focus.onLeaveAttempt = onLeaveAttempt;
  document.addEventListener('visibilitychange', onVis);
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('keydown', onKey);
  window.addEventListener('beforeunload', beforeUnloadGuard);
}
function beforeUnloadGuard(e) { if (_focus && _focus.active) { e.preventDefault(); e.returnValue = ''; return ''; } }
function endFocus() {
  if (!_focus) return null;
  const summary = { away: _focus.away, exits: _focus.exits, seconds: Math.round((Date.now() - _focus.startedAt) / 1000) };
  _focus.active = false;
  document.removeEventListener('visibilitychange', _focus.onVis);
  document.removeEventListener('fullscreenchange', _focus.onFsChange);
  document.removeEventListener('keydown', _focus.onKey);
  window.removeEventListener('beforeunload', beforeUnloadGuard);
  document.body.classList.remove('focus-on');
  const g = $('focusGuard'); if (g) g.remove();
  try { if (document.fullscreenElement) document.exitFullscreen?.(); } catch { /* ignore */ }
  _focus = null;
  return summary;
}
const focusIntegrity = () => _focus ? { away: _focus.away, exits: _focus.exits } : { away: 0, exits: 0 };
function updateFocusMeter() {
  const m = $('focusMeter'); if (!m || !_focus) return;
  const n = _focus.away + _focus.exits;
  m.innerHTML = n ? `${icon('flag', 13)} ${n} integrity flag${n > 1 ? 's' : ''}` : `${icon('check', 13)} focused`;
  m.className = 'focus-meter' + (n ? ' flagged' : '');
}
// When the candidate drops out of fullscreen mid-session, block the page with a
// "resume" gate rather than letting them quietly continue outside the exam.
function showFocusGuard() {
  if ($('focusGuard') || !_focus || !_focus.active) return;
  const g = document.createElement('div'); g.id = 'focusGuard'; g.className = 'focus-guard';
  g.innerHTML = `<div class="fg-box">
    <div class="fg-icon">${icon('cyber', 30)}</div>
    <h2>You left full-screen</h2>
    <p>This ${esc(_focus.label)} runs in focus mode. Leaving is logged and counts against your integrity score. Resume to continue, or end the session.</p>
    <div class="fg-actions"><button class="btn" id="fgResume">${icon('play', 15)} Resume in full-screen</button>
      <button class="btn ghost" id="fgEnd">End session</button></div>
  </div>`;
  document.body.appendChild(g);
  $('fgResume').onclick = () => { try { document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {}); } catch { /* ignore */ } g.remove(); };
  $('fgEnd').onclick = () => { g.remove(); if (_focus && _focus.onLeaveAttempt) _focus.onLeaveAttempt(); };
}

// ═══════════════════════ TEST ENGINE ═══════════════════════
// One component drives every assessment surface — lesson quizzes, track quizzes
// and practice sets. It runs in three phases (brief → running → report) and
// behaves like a real exam: a countdown, one question at a time, a question
// palette, mark-for-review, a submit confirmation, and a full analysis
// afterwards. Question order and option order are shuffled on every attempt,
// and the pool mixes the fixed quiz bank with randomised practice questions, so
// a retake is never the same paper twice.

// Track domains and practice domains use slightly different vocabularies.
const PRACTICE_DOMAIN = { systemdesign: 'system-design', 'system-design': 'system-design' };
const practiceDomain = (d) => PRACTICE_DOMAIN[d] || d;
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
// Many bank questions embed a snippet in the prompt as bare indented lines
// ("What is the complexity of this code?\n\nfor i in range(n): …"). Rendering
// that as a paragraph destroys the thing being asked about, so code-shaped
// paragraphs are promoted to a real code block.
const CODEY = /(^|\n)\s{2,}\S|[;{}]|\b(?:for|while|if|def|return|int |void |func |let |const )\b.*[():=]/;
function promptHtml(src) {
  const text = String(src || '');
  if (text.includes('```')) return md(text);
  return text.split(/\n{2,}/).map((chunk) => {
    const c = chunk.replace(/\s+$/, '');
    if (!c.trim()) return '';
    return (c.includes('\n') && CODEY.test(c))
      ? `<pre class="tx-code"><code>${highlightCode(c, 'python')}</code></pre>`
      : `<p>${mdInline(c).replace(/\n/g, '<br>')}</p>`;
  }).join('');
}
// Deterministic-enough shuffle; a fresh attempt genuinely reorders.
function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
const PER_Q_SEC = { beginner: 60, easy: 60, intermediate: 90, medium: 90, advanced: 120, hard: 120, expert: 150 };

// Normalise a quiz question and a practice question into one shape, with the
// option order shuffled and a map back to the original indices for grading.
function normQ(src, base) {
  const order = shuffled(base.options.map((_, i) => i));
  return { ...base, src, order, options: order.map((i) => base.options[i]) };
}

// Assemble a paper. `quizIds` are submitted in full (so their recorded attempt
// score stays honest); practice questions add the variety between retakes.
async function buildPaper({ quizIds = [], domain, difficulty, practiceCount = 0, max = 0 }) {
  const quizzes = await Promise.all(quizIds.map((id) => api('/api/learn/quizzes/' + id)));
  const qs = [];
  quizzes.forEach((qz, qi) => {
    if (!qz || qz.error) return;
    (qz.questions || []).forEach((x) => qs.push(normQ({ k: 'quiz', quizId: quizIds[qi], i: x.i },
      { prompt: x.prompt, options: x.options, topic: qz.title, difficulty: 'intermediate' })));
  });
  if (practiceCount > 0) {
    const p = new URLSearchParams({ n: String(practiceCount) });
    if (domain) p.set('domain', practiceDomain(domain));
    if (difficulty) p.set('difficulty', difficulty);
    const pr = await api('/api/practice?' + p);
    (pr.questions || []).forEach((x) => qs.push(normQ({ k: 'practice', id: x.id },
      { prompt: x.prompt, options: x.options, domain: x.domain, topic: x.topic, difficulty: x.difficulty })));
  }
  const paper = shuffled(qs);
  return max > 0 ? paper.slice(0, max) : paper;
}

let _test = null;
// Phase 1 — the brief. Nobody should be dropped straight into a timed paper.
function startTest(cfg) {
  const mount = cfg.mountId ? $(cfg.mountId) : view();
  if (!mount) return;
  _test = null;
  mount.innerHTML = `<section class="test-brief card" id="testBrief">
      <div class="tb-icon">${icon('practice', 26)}</div>
      <span class="kicker">${esc(cfg.kicker || 'Assessment')}</span>
      <h2>${esc(cfg.title)}</h2>
      <p class="dim">${esc(cfg.blurb || 'Answer every question, then submit for a full breakdown of what you knew and what you did not.')}</p>
      <div class="tb-facts">
        <div><span class="tb-n" id="tbCount">…</span><span class="tb-l">Questions</span></div>
        <div><span class="tb-n" id="tbTime">…</span><span class="tb-l">Time limit</span></div>
        <div><span class="tb-n">+1 / 0</span><span class="tb-l">Right / wrong</span></div>
      </div>
      <ul class="tb-rules">
        <li>${icon('clock', 14)} The timer starts when you press Start, and the paper auto-submits when it runs out.</li>
        <li>${icon('list', 14)} Move freely between questions and flag any of them for review.</li>
        <li>${icon('check', 14)} Answers and explanations stay hidden until you submit — this is a test, not a browse.</li>
        <li>${icon('refresh', 14)} Every attempt reshuffles the questions and the options.</li>
      </ul>
      <div class="tb-actions">
        <label class="tb-mode"><input type="checkbox" id="tbUntimed"> Practice mode (no timer)</label>
        <button class="btn" id="tbStart" disabled>${icon('play', 15)} Start test</button>
      </div>
    </section>`;
  mount.scrollIntoView({ behavior: 'smooth', block: 'start' });
  buildPaper(cfg).then((paper) => {
    if (!$('tbStart')) return;
    if (!paper.length) { $('testBrief').innerHTML = '<div class="empty">No questions available for this topic yet.</div>'; return; }
    const secs = paper.reduce((s, q) => s + (PER_Q_SEC[q.difficulty] || 75), 0);
    $('tbCount').textContent = paper.length;
    $('tbTime').textContent = Math.round(secs / 60) + ' min';
    $('tbStart').disabled = false;
    $('tbStart').onclick = () => runTest(cfg, paper, $('tbUntimed').checked ? 0 : secs, mount);
  });
}

// Phase 2 — the paper itself.
function runTest(cfg, paper, limitSec, mount, restore) {
  _test = { cfg, paper, mount,
    answers: restore ? restore.answers : {},
    marked: new Set(restore ? restore.marked : []),
    visited: new Set(restore ? restore.visited : [0]),
    cur: restore ? restore.cur : 0,
    limitSec, left: limitSec, startedAt: restore ? restore.startedAt : Date.now(), timer: null, submitted: false };
  mount.innerHTML = `<section class="testx" id="testx">
      <header class="tx-bar">
        <div class="tx-title"><span class="kicker">${esc(cfg.kicker || 'Test')}</span><b>${esc(cfg.title)}</b></div>
        <div class="tx-spacer"></div>
        ${limitSec ? `<span id="focusMeter" class="focus-meter">${icon('check', 13)} focused</span>` : ''}
        <div class="tx-clock ${limitSec ? '' : 'off'}" id="txClock">${limitSec ? icon('clock', 15) + '<span>' + fmtClock(limitSec) + '</span>' : icon('clock', 15) + '<span>Untimed</span>'}</div>
        <button class="btn sm" id="txSubmit">${icon('flag', 14)} Submit</button>
      </header>
      <div class="tx-body">
        <div class="tx-main" id="txMain"></div>
        <aside class="tx-side">
          <div class="tx-side-h">Question palette</div>
          <div class="tx-palette" id="txPal"></div>
          <div class="tx-legend">
            <span><i class="pl-ans"></i> Answered</span><span><i class="pl-mark"></i> Flagged</span>
            <span><i class="pl-seen"></i> Seen</span><span><i class="pl-none"></i> Untouched</span>
          </div>
          <div class="tx-tally" id="txTally"></div>
        </aside>
      </div>
    </section>`;
  paintQuestion(); paintPalette();
  $('txSubmit').onclick = () => confirmSubmit();
  // A timed paper is a real exam: enter proctored focus mode. Untimed practice
  // quizzes stay in the normal page — no need to lock someone into a drill.
  if (limitSec) {
    beginFocus({ label: 'test', onLeaveAttempt: () => confirmSubmit() });
    _test.timer = setInterval(() => {
      if (!_test || _test.submitted) return;
      // Wall-clock: derive remaining from startedAt so a refresh cannot reset or
      // pause the clock (you can't buy time by reloading a timed paper).
      _test.left = _test.limitSec - Math.round((Date.now() - _test.startedAt) / 1000);
      const c = $('txClock'); if (!c) { clearInterval(_test.timer); return; }
      c.querySelector('span').textContent = fmtClock(Math.max(0, _test.left));
      c.classList.toggle('warn', _test.left <= Math.max(30, limitSec * 0.15));
      persistTest();
      if (_test.left <= 0) { toast('Time is up — submitting your paper.'); submitTest(); }
    }, 1000);
    pageTimer = _test.timer;
  }
  persistTest();
}

function paintQuestion() {
  const t = _test; if (!t) return;
  const q = t.paper[t.cur]; if (!q) return;
  t.visited.add(t.cur);
  const chosen = t.answers[t.cur];
  $('txMain').innerHTML = `
    <div class="tx-qhead">
      <span class="tx-qn">Question ${t.cur + 1}<span class="faint"> / ${t.paper.length}</span></span>
      ${q.topic ? `<span class="chip">${esc(humanize(q.topic))}</span>` : ''}
      ${q.difficulty ? diffBadge(q.difficulty) : ''}
      <span class="tx-spacer"></span>
      <button class="tx-flag${t.marked.has(t.cur) ? ' on' : ''}" id="txFlag">${icon('flag', 14)} ${t.marked.has(t.cur) ? 'Flagged' : 'Flag for review'}</button>
    </div>
    <div class="tx-prompt">${promptHtml(q.prompt)}</div>
    <div class="tx-opts">${q.options.map((o, i) => `
      <button type="button" class="tx-opt${chosen === i ? ' sel' : ''}" data-o="${i}">
        <span class="tx-key">${LETTERS[i]}</span><span class="tx-otext">${mdInline(o)}</span></button>`).join('')}</div>
    <div class="tx-nav">
      <button class="btn ghost sm" id="txPrev"${t.cur === 0 ? ' disabled' : ''}>${icon('arrowLeft', 14)} Previous</button>
      <button class="btn ghost sm" id="txClear"${chosen == null ? ' disabled' : ''}>Clear answer</button>
      <span class="tx-spacer"></span>
      <button class="btn sm" id="txNext">${t.cur === t.paper.length - 1 ? 'Review paper' : 'Save &amp; next'} ${icon('arrowRight', 14)}</button>
    </div>`;
  $('txMain').querySelectorAll('.tx-opt').forEach((b) => b.onclick = () => {
    t.answers[t.cur] = +b.dataset.o;
    $('txMain').querySelectorAll('.tx-opt').forEach((x) => x.classList.toggle('sel', x === b));
    $('txClear').disabled = false; paintPalette();
  });
  $('txFlag').onclick = () => { if (t.marked.has(t.cur)) t.marked.delete(t.cur); else t.marked.add(t.cur); paintQuestion(); paintPalette(); };
  $('txClear').onclick = () => { delete t.answers[t.cur]; paintQuestion(); paintPalette(); };
  $('txPrev').onclick = () => { if (t.cur > 0) { t.cur--; paintQuestion(); paintPalette(); } };
  $('txNext').onclick = () => { if (t.cur < t.paper.length - 1) { t.cur++; paintQuestion(); paintPalette(); } else confirmSubmit(); };
}

function paintPalette() {
  const t = _test; if (!t || !$('txPal')) return;
  $('txPal').innerHTML = t.paper.map((_, i) => {
    const cls = t.marked.has(i) ? 'mark' : t.answers[i] != null ? 'ans' : t.visited.has(i) ? 'seen' : 'none';
    return `<button type="button" class="pl ${cls}${i === t.cur ? ' cur' : ''}" data-i="${i}">${i + 1}</button>`;
  }).join('');
  $('txPal').querySelectorAll('.pl').forEach((b) => b.onclick = () => { t.cur = +b.dataset.i; paintQuestion(); paintPalette(); });
  const answered = Object.keys(t.answers).length;
  $('txTally').innerHTML = `<div class="tx-tallyrow"><span>Answered</span><b>${answered}/${t.paper.length}</b></div>
    <div class="tx-tallyrow"><span>Flagged</span><b>${t.marked.size}</b></div>`;
  persistTest(); // palette repaints after every answer/flag/nav — mirror to storage
}

function confirmSubmit() {
  const t = _test; if (!t) return;
  const unanswered = t.paper.length - Object.keys(t.answers).length;
  const body = unanswered
    ? `<b>${unanswered}</b> question${unanswered > 1 ? 's are' : ' is'} still unanswered${t.marked.size ? `, and ${t.marked.size} flagged for review` : ''}. Unanswered questions score zero.`
    : `All ${t.paper.length} questions answered${t.marked.size ? `, ${t.marked.size} still flagged for review` : ''}. Ready to submit?`;
  openModal({
    title: 'Submit your paper?', body: `<p class="dim">${body}</p>`,
    actions: [{ label: 'Keep working', ghost: true }, { label: 'Submit paper', primary: true, onClick: submitTest }],
  });
}

// Phase 3 — grading. Quiz questions grade through their own quiz endpoint (we
// always ask a quiz's full set, so the recorded attempt stays accurate);
// practice questions grade through the practice endpoint.
async function submitTest() {
  const t = _test; if (!t || t.submitted) return;
  t.submitted = true;
  if (t.timer) { clearInterval(t.timer); t.timer = null; }
  t.integrity = focusIntegrity();
  if (_focus) { endFocus(); view().className = 'page'; } // leave the exam's focus mode
  const elapsed = Math.round((Date.now() - t.startedAt) / 1000);
  $('txMain') && ($('txMain').innerHTML = loading('Grading your paper…'));

  // Answers are stored against the SHUFFLED option order — map back before sending.
  const orig = (q, dispIdx) => (dispIdx == null ? -1 : q.order[dispIdx]);
  const byQuiz = {}, practice = [];
  t.paper.forEach((q, i) => {
    if (q.src.k === 'quiz') { (byQuiz[q.src.quizId] ??= {})[q.src.i] = orig(q, t.answers[i]); }
    else practice.push({ questionId: q.src.id, answer: orig(q, t.answers[i]) });
  });
  // A grading call that fails must NOT be scored. Without this, a dropped request left every
  // row with no review, which renderReport counted as wrong and presented as a confident 0%
  // — and the session had already been cleared, so the answers were gone.
  const failures = [];
  const quizRes = {}, quizIds = Object.keys(byQuiz);
  await Promise.all(quizIds.map(async (qid) => {
    const size = Math.max(...Object.keys(byQuiz[qid]).map(Number)) + 1;
    const arr = Array.from({ length: size }, (_, i) => byQuiz[qid][i] ?? -1);
    const r = await post(`/api/learn/quizzes/${qid}/submit`, { answers: arr });
    if (r.error || !Array.isArray(r.review)) { failures.push(r.error || 'quiz grading returned no review'); return; }
    r.review.forEach((rv) => { quizRes[`${qid}:${rv.i}`] = rv; });
  }));
  let practiceRes = {};
  if (practice.length) {
    const r = await post('/api/practice/submit', { answers: practice });
    if (r.error || !Array.isArray(r.review)) failures.push(r.error || 'practice grading returned no review');
    else r.review.forEach((rv) => { practiceRes[rv.questionId] = rv; });
  }
  if (failures.length) {
    t.submitted = false; // let the user retry; the paper and their answers are untouched
    persistTest();
    $('txMain') && ($('txMain').innerHTML = `<div class="empty"><b>Could not grade your paper.</b>
      <div class="faint" style="margin:8px 0">${esc(failures[0])}</div>
      <div class="faint">Your answers are safe. Fix the connection and submit again.</div>
      <div style="margin-top:12px"><button class="btn" id="txRegrade">Submit again</button></div></div>`);
    const again = $('txRegrade'); if (again) again.onclick = () => submitTest();
    return;
  }
  clearSession();
  // Stitch the two review streams back into paper order.
  const rows = t.paper.map((q, i) => {
    const rv = q.src.k === 'quiz' ? quizRes[`${q.src.quizId}:${q.src.i}`] : practiceRes[q.src.id];
    const chosenDisp = t.answers[i];
    const correctDisp = rv ? q.order.indexOf(rv.answer) : -1;
    return { q, i, chosenDisp, correctDisp, explain: rv ? rv.explain : null,
      correct: rv ? (chosenDisp != null && q.order[chosenDisp] === rv.answer) : false,
      attempted: chosenDisp != null };
  });
  renderReport(rows, elapsed);
}

function renderReport(rows, elapsed) {
  const t = _test;
  const total = rows.length, correct = rows.filter((r) => r.correct).length;
  const attempted = rows.filter((r) => r.attempted).length;
  const wrong = attempted - correct, skipped = total - attempted;
  const pct = total ? Math.round(correct / total * 100) : 0;
  const acc = attempted ? Math.round(correct / attempted * 100) : 0;
  const verdict = pct >= 80 ? ['Strong', 'var(--good)'] : pct >= 55 ? ['Solid, with gaps', 'var(--warn)'] : ['Needs work', 'var(--crit)'];
  // Per-topic breakdown — the part that tells you what to actually go study.
  const byTopic = {};
  rows.forEach((r) => { const k = humanize(r.q.topic || r.q.domain || 'General'); (byTopic[k] ??= { n: 0, ok: 0 }); byTopic[k].n++; if (r.correct) byTopic[k].ok++; });
  const topicRows = Object.entries(byTopic).sort((a, b) => (a[1].ok / a[1].n) - (b[1].ok / b[1].n));
  const R = 52, C = 2 * Math.PI * R;

  t.mount.innerHTML = `<section class="test-report">
    <div class="tr-hero card">
      <div class="tr-ring">
        <svg viewBox="0 0 120 120" width="132" height="132">
          <circle cx="60" cy="60" r="${R}" fill="none" stroke="var(--surface-3)" stroke-width="10"/>
          <circle cx="60" cy="60" r="${R}" fill="none" stroke="${verdict[1]}" stroke-width="10" stroke-linecap="round"
            stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - pct / 100)}" transform="rotate(-90 60 60)"/>
        </svg>
        <div class="tr-ring-txt"><b>${pct}<small>%</small></b><span>${correct}/${total}</span></div>
      </div>
      <div class="tr-hero-txt">
        <span class="kicker" style="color:${verdict[1]}">${esc(verdict[0])}</span>
        <h2>${esc(t.cfg.title)}</h2>
        <div class="tr-stats">
          <div><b style="color:var(--good)">${correct}</b><span>Correct</span></div>
          <div><b style="color:var(--crit)">${wrong}</b><span>Wrong</span></div>
          <div><b class="dim">${skipped}</b><span>Skipped</span></div>
          <div><b>${acc}%</b><span>Accuracy</span></div>
          <div><b>${fmtClock(elapsed)}</b><span>Time taken</span></div>
          <div><b>${total ? Math.round(elapsed / total) : 0}s</b><span>Per question</span></div>
        </div>
      </div>
    </div>
    ${topicRows.length > 1 ? `<section class="card mb"><div class="card-head"><h2>${icon('target', 16)} By topic</h2><span class="hint">weakest first</span></div>
      <div class="card-body"><div class="bars">${topicRows.map(([k, v]) => {
        const p = Math.round(v.ok / v.n * 100);
        return `<div class="bar"><span class="n" title="${esc(k)}">${esc(k)}</span><span class="track"><i style="width:${Math.max(3, p)}%;background:${p >= 70 ? 'var(--good)' : p >= 40 ? 'var(--warn)' : 'var(--crit)'}"></i></span><span class="v">${v.ok}/${v.n}</span></div>`;
      }).join('')}</div></div></section>` : ''}
    ${(t.integrity && (t.integrity.away || t.integrity.exits)) ? `<div class="iv-integrity" style="margin:0 0 16px">${icon('flag', 13)} <b>Integrity:</b> you left the test screen ${t.integrity.away + t.integrity.exits} time(s) during a timed paper.</div>` : ''}
    <div id="trImprove"></div>
    <div class="tr-actions">
      <button class="btn" id="trRetake">${icon('refresh', 15)} Retake — fresh questions</button>
      <button class="btn ghost" id="trReview">${icon('list', 15)} Jump to first mistake</button>
    </div>
    <div class="sec-head" style="--dcol:var(--accent)"><span class="di">${icon('book', 15)}</span> Answer review<span class="ln"></span><span class="ct">${total} questions</span></div>
    <div class="tr-review">${rows.map((r) => `
      <article class="tr-q${r.correct ? ' ok' : r.attempted ? ' bad' : ' skip'}" id="trq${r.i}">
        <div class="tr-qh"><span class="tr-qn">Q${r.i + 1}</span>
          <span class="tr-tag">${r.correct ? icon('check', 13) + ' Correct' : r.attempted ? icon('x', 13) + ' Incorrect' : 'Not answered'}</span>
          ${r.q.topic ? `<span class="chip">${esc(humanize(r.q.topic))}</span>` : ''}</div>
        <div class="tr-prompt">${promptHtml(r.q.prompt)}</div>
        <div class="tr-opts">${r.q.options.map((o, oi) => {
          const isC = oi === r.correctDisp, isY = oi === r.chosenDisp;
          return `<div class="tr-opt${isC ? ' correct' : ''}${isY && !isC ? ' wrong' : ''}">
            <span class="tx-key">${LETTERS[oi]}</span><span class="tx-otext">${mdInline(o)}</span>
            ${isC ? '<span class="tr-mark ok">Correct answer</span>' : ''}${isY && !isC ? '<span class="tr-mark bad">Your answer</span>' : ''}</div>`;
        }).join('')}</div>
        ${r.explain ? `<div class="tr-explain"><b>${icon('bulb', 14)} Why</b>${mdInline(r.explain)}</div>` : ''}
      </article>`).join('')}</div>
  </section>`;
  t.mount.scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('trRetake').onclick = () => startTest(t.cfg);
  $('trReview').onclick = () => {
    const first = rows.find((r) => !r.correct);
    if (!first) return toast('No mistakes to review — clean sweep.', 'ok');
    $('trq' + first.i)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  renderImprove(rows.filter((r) => !r.correct).map((r) => r.q));
  toast(`Scored ${pct}% — ${correct}/${total}`, pct >= 60 ? 'ok' : '');
}

// Entry points used by the lesson, track and practice views.
function startLessonQuiz(quiz, track) {
  startTest({ mountId: 'quizMount', title: quiz.title, kicker: 'Lesson quiz',
    blurb: 'The lesson\'s own questions, plus a few from the wider bank so no two attempts are alike.',
    quizIds: [quiz.id], domain: track.domain, practiceCount: 4 });
}

// ── A small modal used for confirmations ──
function openModal({ title, body, actions = [] }) {
  const o = document.createElement('div'); o.className = 'modal-overlay';
  o.innerHTML = `<div class="modal"><div class="modal-h"><h3>${esc(title)}</h3></div>
    <div class="modal-b">${body}</div>
    <div class="modal-f">${actions.map((a, i) => `<button class="btn ${a.ghost ? 'ghost' : ''} ${a.danger ? 'danger' : ''}" data-a="${i}">${esc(a.label)}</button>`).join('')}</div></div>`;
  document.body.appendChild(o);
  const close = () => { o.remove(); document.removeEventListener('keydown', key); };
  const key = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', key);
  o.onclick = (e) => { if (e.target === o) close(); };
  o.querySelectorAll('[data-a]').forEach((b) => b.onclick = () => { const a = actions[+b.dataset.a]; close(); if (a.onClick) a.onClick(); });
  return close;
}

// ── Code editor enhancements (Tab-to-indent + optional IDE syntax highlighting) ──
const IDE_ON = () => localStorage.getItem('praxis_ide_editor') === '1';
const HASH_COMMENT_LANGS = /^(python|bash|ruby|yaml|sh|perl|r)$/i;
const CODE_KW = /^(?:if|elif|else|for|while|do|switch|case|default|break|continue|return|def|function|func|class|struct|enum|interface|public|private|protected|static|final|void|int|long|short|float|double|char|bool|boolean|string|str|var|let|const|auto|new|delete|try|catch|except|finally|throw|throws|raise|import|from|package|namespace|using|include|print|println|printf|cout|cin|endl|std|None|nil|null|nullptr|true|false|True|False|and|or|not|in|is|lambda|yield|async|await|map|range|self|this|typedef|template|typename|virtual|override|with|as|pass|global)$/;
// Languages that are NOT code. Problem statements carry IO samples fenced as ```text, and
// keyword-colouring them paints "in", "and", "not", "is" inside plain English sample output —
// noise that reads as though the sample were a program.
const PLAIN_LANGS = /^(text|plain|plaintext|txt|output|none|console)$/i;
function highlightCode(src, lang) {
  if (PLAIN_LANGS.test(lang || '')) return esc(src);
  const hash = HASH_COMMENT_LANGS.test(lang || '');
  const parts = [];
  if (!hash) parts.push('\\/\\*[\\s\\S]*?\\*\\/');       // block comment
  parts.push(hash ? '#[^\\n]*' : '\\/\\/[^\\n]*');       // line comment
  parts.push('"(?:\\\\.|[^"\\\\])*"', "'(?:\\\\.|[^'\\\\])*'", '`(?:\\\\.|[^`\\\\])*`'); // strings
  parts.push('\\b\\d[\\w.]*\\b');                         // numbers
  parts.push('[A-Za-z_$][\\w$]*');                        // identifiers
  const re = new RegExp(parts.join('|'), 'g');
  let out = '', last = 0, m;
  while ((m = re.exec(src))) {
    out += esc(src.slice(last, m.index));
    const t = m[0]; let cls = '';
    if (t.startsWith('/*') || t.startsWith('//') || t[0] === '#') cls = 'cm';
    else if (t[0] === '"' || t[0] === "'" || t[0] === '`') cls = 'st';
    else if (/^\d/.test(t)) cls = 'nu';
    else if (CODE_KW.test(t)) cls = 'kw';
    // A bare identifier followed by "(" reads as a call; a Capitalised one reads
    // as a type. Both are cheap wins that make an article listing scannable.
    else if (src[re.lastIndex] === '(') cls = 'fn';
    else if (/^[A-Z][A-Za-z0-9_]*$/.test(t) && t.length > 1) cls = 'ty';
    out += cls ? `<span class="t-${cls}">${esc(t)}</span>` : esc(t);
    last = m.index + t.length;
  }
  out += esc(src.slice(last));
  return out;
}
function editorKeydown(e) {
  if (e.key !== 'Tab') return;
  e.preventDefault();
  const ta = e.target, s = ta.selectionStart, en = ta.selectionEnd, val = ta.value;
  const lineStart = val.lastIndexOf('\n', s - 1) + 1;
  if (s !== en && val.slice(s, en).includes('\n')) {           // multi-line: indent/outdent block
    const block = val.slice(lineStart, en);
    const nb = e.shiftKey ? block.replace(/^( {1,2}|\t)/gm, '') : block.replace(/^/gm, '  ');
    ta.value = val.slice(0, lineStart) + nb + val.slice(en);
    ta.selectionStart = lineStart; ta.selectionEnd = lineStart + nb.length;
  } else if (e.shiftKey) {                                       // outdent current line
    const rm = /^( {1,2}|\t)/.exec(val.slice(lineStart));
    if (rm) { ta.value = val.slice(0, lineStart) + val.slice(lineStart + rm[0].length); const np = Math.max(lineStart, s - rm[0].length); ta.selectionStart = ta.selectionEnd = np; }
  } else {                                                       // insert 2-space indent
    ta.value = val.slice(0, s) + '  ' + val.slice(en); ta.selectionStart = ta.selectionEnd = s + 2;
  }
  ta.dispatchEvent(new Event('input'));
}
function enhanceEditor(ta, lang, opts = {}) {
  if (!ta) return;
  if (ta.dataset.lang != null) ta.dataset.lang = lang || ta.dataset.lang; else ta.dataset.lang = lang || '';
  if (ta.dataset.enh) { refreshEditor(ta); return; }
  ta.dataset.enh = '1';
  ta.addEventListener('keydown', editorKeydown);
  const wrap = document.createElement('div'); wrap.className = 'code-editor';
  ta.parentNode.insertBefore(wrap, ta);
  let host = wrap; // where the highlight <pre> + textarea live (wrap, or a scroll box when gutter is on)
  if (opts.gutter) {
    wrap.classList.add('has-gutter');
    const g = document.createElement('div'); g.className = 'ln-gutter';
    const gi = document.createElement('div'); gi.className = 'ln-inner'; g.appendChild(gi);
    wrap.appendChild(g);
    host = document.createElement('div'); host.className = 'ce-scroll'; wrap.appendChild(host);
    ta._gutter = gi;
  }
  const pre = document.createElement('pre'); pre.className = 'code-hl'; pre.setAttribute('aria-hidden', 'true');
  const code = document.createElement('code'); pre.appendChild(code); host.appendChild(pre);
  host.appendChild(ta); // move textarea in after the overlay so it sits on top
  const renderLn = () => { if (!ta._gutter) return; const n = Math.max(1, ta.value.split('\n').length); let s = ''; for (let i = 1; i <= n; i++) s += i + '\n'; ta._gutter.textContent = s; };
  const render = () => { if (wrap.classList.contains('ide')) code.innerHTML = highlightCode(ta.value, ta.dataset.lang); };
  ta.addEventListener('input', () => { render(); renderLn(); });
  ta.addEventListener('scroll', () => { pre.scrollTop = ta.scrollTop; pre.scrollLeft = ta.scrollLeft; if (ta._gutter) ta._gutter.style.transform = `translateY(${-ta.scrollTop}px)`; });
  ta._renderHl = render; ta._renderLn = renderLn;
  wrap.classList.toggle('ide', IDE_ON()); render(); renderLn();
}
function refreshEditor(ta) {
  if (!ta) return;
  const wrap = ta.closest('.code-editor'); if (wrap) wrap.classList.toggle('ide', IDE_ON());
  if (ta._renderHl) ta._renderHl();
  if (ta._renderLn) ta._renderLn();
}
function applyIdeToggle() { document.querySelectorAll('.code-editor > textarea').forEach(refreshEditor); }
// A reusable "IDE formatting" checkbox for editor card headers.
function ideToggleHtml() { return `<label class="ide-toggle" title="Syntax highlighting like a code IDE"><input type="checkbox" class="ideChk"${IDE_ON() ? ' checked' : ''}> IDE formatting</label>`; }
function bindIdeToggles() {
  view().querySelectorAll('.ideChk').forEach((c) => c.onchange = () => {
    if (c.checked) localStorage.setItem('praxis_ide_editor', '1'); else localStorage.removeItem('praxis_ide_editor');
    view().querySelectorAll('.ideChk').forEach((x) => { x.checked = IDE_ON(); });
    applyIdeToggle();
  });
}

// ── Code Lab ──
const SNIP = { python: 'n = int(input())\nprint(sum(range(1, n + 1)))', javascript: 'const n=+require("fs").readFileSync(0,"utf8").trim();\nconsole.log(n*n)', cpp: '#include<bits/stdc++.h>\nusing namespace std;\nint main(){int n;cin>>n;cout<<n*n<<"\\n";}', c: '#include<stdio.h>\nint main(){int n;scanf("%d",&n);printf("%d\\n",n*n);}', java: 'import java.util.*;\npublic class Main{public static void main(String[] a){Scanner s=new Scanner(System.in);System.out.println(s.nextInt());}}', go: 'package main\nimport "fmt"\nfunc main(){var n int;fmt.Scan(&n);fmt.Println(n)}', bash: 'read n\necho $((n*n))', sql: '-- stdin (the panel below) is executed first as the seed script, then this file.\nCREATE TABLE IF NOT EXISTS t(x INT);\nINSERT INTO t VALUES (1),(2),(3);\nSELECT sum(x) FROM t;' };
const EXT = { python: 'py', javascript: 'js', typescript: 'ts', cpp: 'cpp', c: 'c', java: 'java', go: 'go', bash: 'sh', ruby: 'rb', rust: 'rs', php: 'php', csharp: 'cs', kotlin: 'kt', sql: 'sql' };
const ext = (l) => EXT[l] || 'txt';
const setStatus = (el, text, kind) => { if (!el) return; el.className = 'ide-status' + (kind ? ' ' + kind : ''); el.innerHTML = text; };
// One-shot Run: writes stdout/stderr into a terminal panel and flips the status + live dot.
async function runInto(outEl, statusEl, dotEl, payload, doneLabel) {
  outEl.innerHTML = '<span class="spinner"></span> running…'; setStatus(statusEl, '<span class="spinner"></span> running', 'run'); if (dotEl) dotEl.classList.add('live');
  const r = await post('/api/code/run', payload);
  if (dotEl) dotEl.classList.remove('live');
  if (r.error) { outEl.textContent = 'Error: ' + r.error; setStatus(statusEl, 'error', 'bad'); return r; }
  const body = (r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '') + (r.timedOut ? '\n[timed out]' : '');
  outEl.textContent = body || '(no output)';
  setStatus(statusEl, (r.timedOut ? 'timed out' : doneLabel || 'done') + (r.ms != null ? ` · ${r.ms}ms` : ''), r.timedOut ? 'bad' : 'ok');
  return r;
}
async function vCode() {
  view().innerHTML = loading();
  const [langs, ex] = await Promise.all([api('/api/code/languages'), api('/api/code/exercises')]);
  const L = langs.languages || [];
  view().innerHTML = head('Code Lab', 'A sandboxed IDE — prototype in the scratch buffer, then take on judged exercises across languages.') + `
    <section class="ide mb" id="plIde">
      <div class="ide-tabbar"><span class="ide-dots"><i></i><i></i><i></i></span>
        <span class="ide-tab active"><span class="fdot">●</span> <span id="plFile">scratch.py</span></span>
        <span class="ide-spacer"></span>${ideToggleHtml()}
        <select id="plLang">${L.map((l) => `<option${l === 'python' ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="ide-body"><textarea id="plCode" class="editor" rows="12" spellcheck="false">${esc(SNIP.python)}</textarea></div>
      <details class="ide-stdin"><summary>stdin</summary><textarea id="plIn" rows="2" spellcheck="false">100</textarea></details>
      <div class="ide-toolbar"><button class="btn sm" id="plRun">${icon('play', 14)} Run</button><button class="btn ghost sm" id="plReset">${icon('refresh', 14)} Reset</button>
        <span class="grow"></span><span class="ide-status ok" id="plStatus">ready · python</span></div>
      <div class="ide-term"><div class="ide-term-head"><span class="tdot" id="plDot"></span> Output</div><div class="term-out" id="plOut">Run your code to see output here.</div></div>
    </section>
    <section class="card" id="exCard"><div class="card-head"><h2>Exercises <span class="hint" id="exCount">${(ex.exercises || []).length} available</span></h2></div>
      <div class="card-body" style="padding:10px 18px 16px">
        <div class="ex-toolbar">
          <input id="exSearch" placeholder="Search exercises by title…">
          <div class="segbar" id="exDiff"><span class="seg on" data-d="">All</span><span class="seg" data-d="easy">Beginner</span><span class="seg" data-d="medium">Intermediate</span><span class="seg" data-d="hard">Advanced</span></div>
        </div>
        <div id="exList"></div>
      </div></section>`;
  enhanceEditor($('plCode'), $('plLang').value, { gutter: true });
  bindIdeToggles();
  const setLang = (l) => { $('plFile').textContent = 'scratch.' + ext(l); setStatus($('plStatus'), 'ready · ' + l, 'ok'); };
  setLang($('plLang').value);
  $('plLang').onchange = () => { const l = $('plLang').value; $('plCode').value = SNIP[l] ?? ''; enhanceEditor($('plCode'), l, { gutter: true }); setLang(l); };
  $('plReset').onclick = () => { $('plCode').value = SNIP[$('plLang').value] ?? ''; enhanceEditor($('plCode'), $('plLang').value, { gutter: true }); $('plOut').textContent = 'Run your code to see output here.'; setStatus($('plStatus'), 'reset · ' + $('plLang').value, 'ok'); };
  $('plRun').onclick = () => runInto($('plOut'), $('plStatus'), $('plDot'), { language: $('plLang').value, code: $('plCode').value, stdin: $('plIn').value }, 'ran');
  // Exercise browser: client-side filter (search + difficulty tier + language), grouped by
  // difficulty, and lazily painted as you scroll — so a large library never dumps at once.
  const allEx = ex.exercises || [];
  let activeTier = '';
  let exIO = null;
  const TIER_ORDER = ['easy', 'medium', 'hard'];
  const TIER_LABEL = { easy: 'Beginner', medium: 'Intermediate', hard: 'Advanced' };
  const TIER_COL = { easy: 'var(--good)', medium: 'var(--warn)', hard: 'var(--crit)' };
  const tierOf = (d) => DIFF_CLS[String(d).toLowerCase()] || 'medium';
  function renderExercises() {
    const listEl = $('exList'); if (!listEl) return;
    const q = ($('exSearch').value || '').trim().toLowerCase();
    // No language filter: the judge compares stdin→stdout, so every exercise is
    // solvable in every supported language. Filtering by the language its
    // reference solution happens to be written in only hides work from people.
    const items = allEx.filter((e) =>
      (!activeTier || tierOf(e.difficulty) === activeTier) &&
      (!q || `${e.title} ${e.difficulty} ${e.language}`.toLowerCase().includes(q)));
    $('exCount').textContent = `${items.length} exercise${items.length === 1 ? '' : 's'}`;
    // Ordered render plan: a group header, then its rows, per difficulty tier.
    const plan = [];
    for (const t of TIER_ORDER) {
      const g = items.filter((e) => tierOf(e.difficulty) === t).sort((a, b) => a.title.localeCompare(b.title));
      if (!g.length) continue;
      plan.push({ head: TIER_LABEL[t], col: TIER_COL[t], count: g.length });
      // A few exercises share a title and differ only in the language their
      // starter/reference is written in. With the language badge gone, those
      // rows would be visually identical — so the starter language is shown
      // only where it is the thing that tells two rows apart.
      const titleCount = {};
      g.forEach((e) => { titleCount[e.title] = (titleCount[e.title] || 0) + 1; });
      g.forEach((e) => plan.push({ ex: e, starter: titleCount[e.title] > 1 ? e.language : null }));
    }
    if (exIO) { exIO.disconnect(); exIO = null; }
    listEl.innerHTML = '';
    if (!plan.length) { listEl.innerHTML = `<div class="empty">No exercises match${q ? ' your search' : ''}.</div>`; return; }
    const nodeHtml = (n) => n.head
      ? `<div class="ex-group-head" style="--dcol:${n.col}">${esc(n.head)}<span class="ct">${n.count}</span></div>`
      // SQL exercises are the one class that is NOT language-portable (the "input" is a seed
      // script the query runs against), so they always carry their identity chip.
      : `<div class="row-link" data-ex="${esc(n.ex.slug)}">${diffBadge(n.ex.difficulty)}<span class="grow">${esc(n.ex.title)}</span>${n.ex.language === 'sql' ? '<span class="chip">SQL</span>' : n.starter ? `<span class="chip">${esc(n.starter)} starter</span>` : ''}${n.ex.source === 'generated' ? '<span class="badge ai">AI</span>' : ''}<span class="meta">solve ${icon('arrowRight', 13)}</span></div>`;
    const sentinel = document.createElement('div'); sentinel.className = 'ex-sentinel';
    const more = document.createElement('div'); more.className = 'ex-more'; more.innerHTML = '<span class="spinner"></span> loading more…';
    listEl.appendChild(sentinel); listEl.appendChild(more);
    let painted = 0; const PAGE = 14;
    const bindRows = () => listEl.querySelectorAll('[data-ex]:not([data-bound])').forEach((a) => { a.dataset.bound = '1'; a.onclick = () => location.hash = '#/code/' + a.dataset.ex; });
    const paintMore = () => {
      let html = ''; const end = Math.min(plan.length, painted + PAGE);
      for (; painted < end; painted++) html += nodeHtml(plan[painted]);
      sentinel.insertAdjacentHTML('beforebegin', html);
      bindRows();
      if (painted >= plan.length) { if (exIO) exIO.disconnect(); more.remove(); sentinel.remove(); }
    };
    paintMore();
    if (painted < plan.length) {
      if ('IntersectionObserver' in window) {
        exIO = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) paintMore(); }, { rootMargin: '320px' });
        exIO.observe(sentinel);
      } else { while (painted < plan.length) paintMore(); }
    }
  }
  renderExercises();
  $('exSearch').oninput = renderExercises;
  $('exDiff').querySelectorAll('.seg').forEach((s) => s.onclick = () => { activeTier = s.dataset.d; $('exDiff').querySelectorAll('.seg').forEach((x) => x.classList.toggle('on', x === s)); renderExercises(); });
}
const testBar = (results) => `<div class="testbar">${(results || []).map((x, i) => `<span class="tcell ${x.pass ? 'pass' : x.timedOut ? 'time' : 'fail'}" title="Test ${i + 1}: ${x.pass ? 'passed' : x.timedOut ? 'timed out' : 'failed'}">${x.pass ? icon('check', 12) : x.timedOut ? icon('clock', 12) : icon('x', 12)}</span>`).join('')}</div>`;
const DIFF_CLS = { beginner: 'easy', easy: 'easy', intermediate: 'medium', medium: 'medium', advanced: 'hard', hard: 'hard', expert: 'hard' };
const diffBadge = (d) => `<span class="badge ${DIFF_CLS[String(d).toLowerCase()] || ''}">${esc(humanize(d))}</span>`;
const fmtClock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
// Worked examples (Input → Output) like a LeetCode/GFG problem statement.
function samplesHtml(samples) {
  if (!(samples || []).length) return '';
  return `<div class="samples">${samples.map((s, i) => `<div class="sample"><div class="sample-h">Example ${i + 1}</div>
    <div class="io"><span class="io-lab">Input</span><pre>${esc(s.input || '(no input)')}</pre></div>
    <div class="io"><span class="io-lab">Output</span><pre>${esc(s.output)}</pre></div></div>`).join('')}</div>`;
}
// Drag-to-resize for the solver workspace. The chosen split is remembered, so
// people who read more than they type keep their layout.
function bindWorkspace() {
  const ws = $('ws'), sp = $('wsSplit');
  if (!ws || !sp) return;
  const saved = localStorage.getItem('praxis_ws_split');
  if (saved) ws.style.setProperty('--ws-left', saved);
  let dragging = false;
  const move = (e) => {
    if (!dragging) return;
    const r = ws.getBoundingClientRect();
    const pct = Math.min(72, Math.max(24, ((e.clientX - r.left) / r.width) * 100));
    ws.style.setProperty('--ws-left', pct.toFixed(1) + '%');
  };
  const stop = () => {
    if (!dragging) return;
    dragging = false; ws.classList.remove('dragging'); sp.classList.remove('dragging');
    localStorage.setItem('praxis_ws_split', ws.style.getPropertyValue('--ws-left'));
    document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', stop);
  };
  sp.addEventListener('mousedown', (e) => {
    e.preventDefault(); dragging = true; ws.classList.add('dragging'); sp.classList.add('dragging');
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', stop);
  });
  sp.addEventListener('dblclick', () => { ws.style.setProperty('--ws-left', '48%'); localStorage.setItem('praxis_ws_split', '48%'); });
}
async function vExercise(slug) {
  view().innerHTML = loading();
  const [e, langs] = await Promise.all([api('/api/code/exercises/' + slug), api('/api/code/languages')]);
  if (!e || e.error) { view().innerHTML = '<div class="empty">Exercise not found.</div>'; return; }
  // The judge compares stdin→stdout, so ANY supported language may be used to solve —
  // EXCEPT SQL, in both directions. A SQL exercise's "input" is a seed script the query runs
  // against inside one SQLite session (nothing to read on stdin), and a stdin-reading program
  // can't be seeded that way; so SQL exercises lock to SQL and other exercises don't offer it.
  const isSql = e.language === 'sql';
  const L = isSql ? ['sql'] : (langs.languages || [e.language]).filter((l) => l !== 'sql');
  const starterFor = (lang) => (lang === e.language && e.starter) ? e.starter : (SNIP[lang] ?? '');
  // The editor language is a *choice*, not a property of the problem. Default to whatever
  // the reader last worked in, falling back to the language the reference solution happens
  // to be written in (that's the one with a real starter template).
  const preferred = localStorage.getItem('praxis_solve_lang');
  const startLang = isSql ? 'sql' : (L.includes(preferred) ? preferred : e.language);
  view().innerHTML = subbar({
    back: '#/code', backLabel: 'Code Lab', title: e.title,
    actions: `<span class="ide-timer" id="exTimer" title="Time on this problem">${icon('clock', 13)} 0:00</span>`,
  }) + `
    <div class="prob-head">
      <h1>${esc(e.title)}</h1>
      <div class="prob-meta">${diffBadge(e.difficulty)}<span class="chip">${e.num_tests} hidden tests</span>${isSql ? '<span class="chip">SQLite</span><span class="chip">seed script → result set</span>' : '<span class="chip">stdin → stdout</span><span class="chip">solve in any language</span>'}</div>
    </div>
    <div class="workspace" id="ws">
      <section class="ws-pane">
        <div class="ws-tabs" id="exTabs">
          <button class="ws-tab on" data-p="desc">${icon('book', 15)} Description</button>
          ${(e.samples || []).length ? `<button class="ws-tab" data-p="ex">${icon('list', 15)} Examples <span class="ct">${e.samples.length}</span></button>` : ''}
          <button class="ws-tab" data-p="ed">${icon('bulb', 15)} Editorial</button>
          <button class="ws-tab" data-p="rev">${icon('search', 15)} Review</button>
        </div>
        <div class="ws-scroll">
          <div class="ws-panel on" data-p="desc"><article class="reader statement">${md(e.prompt)}</article></div>
          <div class="ws-panel" data-p="ex">${samplesHtml(e.samples)}</div>
          <div class="ws-panel" data-p="ed">
            <p class="dim" style="margin-top:0">Work it out yourself first — an editorial you read before trying teaches almost nothing.</p>
            <button class="btn ghost sm" id="exGenEd">${icon('spark', 14)} Generate editorial</button>
            <div id="exEdOut" class="reader" style="margin-top:12px"></div>
            ${e.editorial ? `<details class="editorial" style="margin-top:14px"><summary>Reveal the reference solution</summary><p class="faint" style="font-size:.78rem;margin:8px 0">One correct approach — spoilers ahead. Yours can differ; the judge only checks output.</p>${codeBlockHtml(e.editorialLang || e.language, e.editorial)}</details>` : ''}
          </div>
          <div class="ws-panel" data-p="rev">
            <p class="dim" style="margin-top:0">Get your current code read back to you — structure, edge cases and complexity, not just whether it passes.</p>
            <button class="btn ghost sm" id="exReview">${icon('search', 14)} Review my code</button>
            <span class="hint" id="exReviewProv" style="margin-left:10px"></span>
            <div class="reader" id="exReviewOut" style="margin-top:12px"></div>
          </div>
        </div>
      </section>
      <div class="ws-split" id="wsSplit" role="separator" aria-label="Resize panes"></div>
      <section class="ws-pane ide">
        <div class="ide-tabbar"><span class="ide-dots"><i></i><i></i><i></i></span>
          <span class="ide-tab active"><span class="fdot">●</span> <span id="exFile">solution.${ext(startLang)}</span></span>
          <span class="ide-spacer"></span>
          <select id="exLang" title="The judge is language-agnostic — solve in whichever you like">${L.map((l) => `<option${l === startLang ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="ide-body"><textarea id="exCode" class="editor" spellcheck="false">${esc(starterFor(startLang))}</textarea></div>
        <details class="ide-stdin"><summary>custom stdin · for Run</summary><textarea id="exIn" rows="2" spellcheck="false" placeholder="fed to your program on Run (the judge uses its own hidden tests)"></textarea></details>
        <div class="ide-toolbar"><button class="btn ghost sm" id="exRun">${icon('play', 14)} Run</button><button class="btn sm" id="exSub">${icon('flag', 14)} Submit</button><button class="btn ghost sm" id="exReset">${icon('refresh', 14)} Reset</button>
          <span class="grow"></span><span class="ide-status" id="exStatus">${e.num_tests} hidden tests</span></div>
        <div class="ide-term"><div class="ide-term-head"><span class="tdot" id="exDot"></span> <span id="exTermLabel">Console</span></div>
          <div id="exResult"></div><div class="term-out" id="exOut">Run against your own stdin, or Submit to the judge.</div></div>
      </section>
    </div>`;
  bindSubbar();
  bindWorkspace();
  view().querySelectorAll('#exTabs .ws-tab').forEach((t) => t.onclick = () => {
    view().querySelectorAll('#exTabs .ws-tab').forEach((x) => x.classList.toggle('on', x === t));
    view().querySelectorAll('.ws-panel').forEach((p) => p.classList.toggle('on', p.dataset.p === t.dataset.p));
  });
  enhanceEditor($('exCode'), startLang, { gutter: true });
  bindIdeToggles();
  // Solve timer: counts up from when you open the problem; freezes when all tests pass.
  let exSeconds = 0, exTimerFrozen = false;
  if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
  pageTimer = setInterval(() => {
    if (exTimerFrozen) return;
    const t = $('exTimer'); if (!t) { clearInterval(pageTimer); pageTimer = null; return; }
    exSeconds++; t.innerHTML = icon('clock', 13) + ' ' + fmtClock(exSeconds);
  }, 1000);
  // Switching language swaps in that language's starter snippet — unless you've written your own.
  let pristine = ($('exCode').value === starterFor(startLang));
  $('exCode').addEventListener('input', () => { pristine = false; });
  $('exLang').onchange = () => {
    const lang = $('exLang').value;
    localStorage.setItem('praxis_solve_lang', lang);
    if (pristine || !$('exCode').value.trim() || confirm('Replace your code with the ' + lang + ' starter?')) { $('exCode').value = starterFor(lang); pristine = true; }
    enhanceEditor($('exCode'), lang, { gutter: true }); $('exFile').textContent = 'solution.' + ext(lang);
  };
  $('exReset').onclick = () => { $('exCode').value = starterFor($('exLang').value); pristine = true; enhanceEditor($('exCode'), $('exLang').value, { gutter: true }); $('exResult').innerHTML = ''; $('exOut').textContent = 'Reset to starter.'; setStatus($('exStatus'), 'reset', 'ok'); };
  $('exGenEd').onclick = async () => { const b = $('exGenEd'); b.disabled = true; b.innerHTML = '<span class="spinner"></span> writing…'; $('exEdOut').innerHTML = ''; const r = await post(`/api/code/exercises/${slug}/editorial`, {}); b.disabled = false; b.innerHTML = icon('spark', 14) + ' Regenerate editorial'; if (r.error) { toast(r.error, 'err'); return; } $('exEdOut').innerHTML = md(r.editorial || '') + (r.provider === 'heuristic' ? '<p class="faint" style="font-size:.74rem">Template editorial — configure a local AI model for a tailored one.</p>' : ''); };
  $('exReview').onclick = async () => { const b = $('exReview'); b.disabled = true; b.innerHTML = '<span class="spinner"></span> reviewing…'; $('exReviewOut').innerHTML = loading('reviewing your code…'); const r = await post('/api/code/review', { language: $('exLang').value, code: $('exCode').value, slug }); b.disabled = false; b.innerHTML = icon('search', 14) + ' Review my code'; if (r.error) { $('exReviewOut').innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; } $('exReviewProv').textContent = r.provider && r.provider !== 'heuristic' ? `AI review · ${r.provider}` : 'heuristic checks'; $('exReviewOut').innerHTML = md(r.review || ''); };
  $('exRun').onclick = async () => { $('exResult').innerHTML = ''; $('exTermLabel').textContent = 'Output'; await runInto($('exOut'), $('exStatus'), $('exDot'), { language: $('exLang').value, code: $('exCode').value, stdin: $('exIn').value }, 'ran'); };
  $('exSub').onclick = async () => {
    $('exTermLabel').textContent = 'Judge'; $('exResult').innerHTML = ''; $('exOut').innerHTML = '<span class="spinner"></span> judging…';
    setStatus($('exStatus'), '<span class="spinner"></span> judging', 'run'); $('exDot').classList.add('live');
    const r = await post(`/api/code/exercises/${slug}/submit`, { language: $('exLang').value, code: $('exCode').value });
    $('exDot').classList.remove('live');
    if (r.error) { $('exOut').textContent = r.error; setStatus($('exStatus'), 'error', 'bad'); return; }
    $('exResult').innerHTML = testBar(r.results);
    const failing = (r.results || []).filter((x) => !x.pass).length;
    if (r.ok) { exTimerFrozen = true; if ($('exTimer')) $('exTimer').classList.add('done'); }
    $('exOut').textContent = r.ok ? `✓ All ${r.total} tests passed — solved in ${fmtClock(exSeconds)}. Nice.` : `${r.passed}/${r.total} tests passed · ${failing} failing.`;
    setStatus($('exStatus'), `${r.passed}/${r.total} passed`, r.ok ? 'ok' : 'bad');
    toast(r.ok ? `All tests passed in ${fmtClock(exSeconds)}!` : `${r.passed}/${r.total} passed`, r.ok ? 'ok' : '');
  };
}

// ── Practice ──
async function vPractice(query) {
  view().innerHTML = loading();
  const c = await api('/api/practice/counts'); const counts = c.counts || [];
  const domains = [...new Set(counts.map((x) => x.domain))]; const total = counts.reduce((s, x) => s + x.count, 0);
  const domTotal = (d) => counts.filter((x) => x.domain === d).reduce((s, x) => s + Number(x.count), 0);
  // A deep-link from the daily plan's drill can pre-fill (and auto-start) a paper.
  const q = query || new URLSearchParams();
  const qDom = q.get('domain'), qDiff = q.get('difficulty'), qN = q.get('n'), qAuto = q.get('start') === '1' || !!qDom;
  view().innerHTML = head('Practice tests', `Timed, exam-style sets drawn from a bank of ${total} questions — a fresh paper every attempt.`) + `
    <section class="card mb"><div class="card-head"><h2>${icon('practice', 16)} Build a paper</h2><span class="hint">sampled and shuffled per attempt</span></div><div class="card-body">
      <div class="row" style="align-items:flex-end">
        <div class="field"><label>Subject</label><select id="prDom"><option value="">All subjects</option>${domains.map((d) => `<option value="${esc(d)}"${d === qDom ? ' selected' : ''}>${esc(dmeta(d).label)} · ${domTotal(d)}</option>`).join('')}</select></div>
        <div class="field"><label>Difficulty</label><select id="prDiff">${[['', 'Mixed'], ['beginner', 'Beginner'], ['intermediate', 'Intermediate'], ['advanced', 'Advanced']].map(([v, t]) => `<option value="${v}"${v === (qDiff || '') ? ' selected' : ''}>${t}</option>`).join('')}</select></div>
        <div class="field"><label>Questions</label><select id="prN">${[5, 10, 15, 20, 30].map((n) => `<option${String(n) === (qN || '10') ? ' selected' : ''}>${n}</option>`).join('')}</select></div>
        <button class="btn" id="prStart">${icon('play', 15)} Start test</button></div>
      <p class="faint" style="font-size:.78rem;margin:10px 0 0">You get a countdown sized to the paper (60s/90s/120s per question by difficulty), a question palette and flags for review. Answers stay hidden until you submit.</p>
      </div></section>
    <div id="prMount"></div>`;
  const launch = () => startTest({
    mountId: 'prMount', kicker: 'Practice test',
    title: ($('prDom').value ? dmeta($('prDom').value).label : 'Mixed subjects') + ' — ' + $('prN').value + ' questions',
    domain: $('prDom').value || undefined, difficulty: $('prDiff').value || undefined,
    practiceCount: +$('prN').value, max: +$('prN').value,
  });
  $('prStart').onclick = launch;
  if (qAuto && qDom) launch();
}
// After a test: point at resources for the topics that were actually missed.
async function renderImprove(wrongQs) {
  const mount = $('trImprove'); if (!mount) return;
  if (!wrongQs.length) { mount.innerHTML = ''; return; }
  mount.innerHTML = '<div class="card mb"><div class="card-body"><span class="spinner"></span> finding resources for your weak spots…</div></div>';
  const byTopic = {}; wrongQs.forEach((q) => { const k = humanize(q.topic || q.domain || 'general'); byTopic[k] = (byTopic[k] || 0) + 1; });
  const missed = Object.entries(byTopic).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} (${n})`).join(', ');
  const doms = [...new Set(wrongQs.map((q) => q.domain).filter(Boolean))].slice(0, 3);
  const topics = [...new Set(wrongQs.map((q) => String(q.topic || '').toLowerCase()).filter(Boolean))];
  const fetched = await Promise.all(doms.map((d) => api('/api/resources?domain=' + encodeURIComponent(practiceDomain(d)))));
  const all = fetched.flatMap((r) => r.resources || []);
  const topicHit = (x) => topics.some((t) => `${x.topic} ${x.title} ${x.note || ''}`.toLowerCase().includes(t));
  const picks = [...all.filter(topicHit), ...all.filter((x) => !topicHit(x))].slice(0, 6);
  const mt = $('trImprove'); if (!mt) return;
  mt.innerHTML = `<section class="card mb"><div class="card-head"><h2>${icon('book', 16)} What to study next</h2><span class="hint">matched to what you missed</span></div>
    <div class="card-body">
      <p class="dim" style="margin-top:0">You lost marks on: <b>${esc(missed)}</b>.</p>
      ${picks.length ? `<ul class="list">${picks.map((it) => `<li><span class="chip">${esc(humanize(it.kind))}</span><span class="grow">${it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener">${esc(it.title)}</a>` : `<a href="#/resources">${esc(it.title)}</a>`}${it.note ? `<div class="faint" style="font-size:.78rem;white-space:normal">${esc(it.note)}</div>` : ''}</span><span class="meta">${esc(humanize(it.topic || it.domain))}</span></li>`).join('')}</ul>`
        : `<p class="faint" style="font-size:.82rem;margin:0">No matching resources yet — generate some in <a href="#/generate">AI Studio</a>.</p>`}
    </div></section>`;
}

// ── Resources ──
async function vResources() {
  view().innerHTML = loading();
  const r = await api('/api/resources'); const domains = r.domains || []; const all = r.resources || [];
  let dom = '', q = '';
  view().innerHTML = head('Resources', 'Curated web references and AI-written notes for every topic.') + `
    <div class="row mb"><input id="resQ" placeholder="Search resources — title, topic, note…" style="flex:1;min-width:220px"></div>
    <div class="pills mb" id="rdoms"><span class="chip click on" data-d="">All</span>${domains.map((d) => `<span class="chip click" data-d="${esc(d.domain)}">${esc(domLabel(d.domain))} · ${d.count}</span>`).join('')}</div>
    <div id="resBody"></div>`;
  const resourceRow = (it) => {
    const isText = it.body && (it.kind === 'text' || !it.url);
    const title = isText
      ? `<a data-read="${it.id}" style="cursor:pointer">${esc(it.title)}</a>`
      : it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener">${esc(it.title)}</a>` : esc(it.title);
    return `<li class="res-row"><span class="chip">${esc(humanize(it.kind))}</span><span class="grow"><span class="res-title">${title}</span>${it.note ? `<div class="res-note">${esc(it.note)}</div>` : ''}</span>${it.source === 'generated' ? '<span class="badge ai">AI</span>' : ''}<span class="meta">${isText ? 'read → · ' : ''}${esc(humanize(it.level))}</span></li>`;
  };
  const byId = {}; all.forEach((x) => byId[x.id] = x);
  const match = (x) => (!dom || x.domain === dom) &&
    (!q || `${x.title} ${x.topic} ${x.note || ''} ${x.kind} ${x.domain}`.toLowerCase().includes(q));
  function draw() {
    const list = all.filter(match);
    const byTopic = {}; list.forEach((x) => (byTopic[domLabel(x.domain) + ' · ' + humanize(x.topic)] ??= []).push(x));
    $('resBody').innerHTML = Object.keys(byTopic).length
      ? Object.entries(byTopic).map(([t, items]) => `<section class="card mb"><div class="card-head"><h2>${esc(t)}</h2></div><div class="card-body" style="padding:6px 18px"><ul class="list">${items.map(resourceRow).join('')}</ul></div></section>`).join('')
      : `<div class="empty">No resources match${q ? ' your search' : ''}.</div>`;
    // Text articles open in the reader overlay; Prev/Next pages through every article on screen.
    const nodes = [...$('resBody').querySelectorAll('[data-read]')];
    const readList = nodes.map((n) => byId[+n.dataset.read]).filter(Boolean);
    nodes.forEach((a, idx) => a.onclick = () => openReader(readList, idx));
  }
  $('resQ').oninput = () => { q = $('resQ').value.trim().toLowerCase(); draw(); };
  $('rdoms').querySelectorAll('.chip').forEach((c) => c.onclick = () => { dom = c.dataset.d; $('rdoms').querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === c)); draw(); });
  draw();
}

// ── AI Studio ──
const GEN_FIELDS = { content: ['domain', 'topic', 'difficulty'], quiz: ['domain', 'topic', 'difficulty', 'count'], practice: ['domain', 'topic', 'difficulty', 'count'], resources: ['domain', 'topic', 'difficulty'], resource_text: ['domain', 'topic', 'difficulty'], code_exercise: ['language', 'topic', 'difficulty'], lab: ['category', 'mode', 'topic', 'difficulty'] };
// Full cyber-security taxonomy for lab browsing + AI generation (delivered as isolated challenges).
const CYBER_CATEGORIES = [['web', 'Web exploitation'], ['crypto', 'Cryptography'], ['forensics', 'Forensics'], ['reversing', 'Reverse engineering'], ['mobile', 'Mobile / Android'], ['pwn', 'Binary / logic exploitation'], ['network', 'Network / protocols'], ['recon', 'Recon & enumeration'], ['osint', 'OSINT / recon'], ['stego', 'Steganography'], ['cloud', 'Cloud misconfig'], ['webdev', 'Web dev'], ['devops', 'DevOps'], ['ml', 'Machine learning'], ['misc', 'Misc']];
const KIND_LABEL = { content: 'lesson', resources: 'web resources (links)', resource_text: 'text resource (article)', code_exercise: 'code exercise' };
async function vGenerate() {
  view().innerHTML = loading();
  // Each visit starts collapsed. Expansion is a reading decision about the list in front of
  // you, not a preference worth carrying to the next visit.
  _jobsShown = JOBS_PAGE; _figsShown = FIGS_PAGE;
  const [ai, jobs] = await Promise.all([api('/api/ai/status'), api('/api/generate/jobs')]);
  const off = ai.provider === 'heuristic';
  // Ask the Library is toggle-gated in Settings; when it is off the server
  // refuses the call, so the card must not be offered at all.
  const feat = await aiFeatures();
  // "locally" is only true of ollama — a cloud provider must not be described as local.
  const local = ai.provider === 'ollama' || ai.provider === 'heuristic';
  view().innerHTML = head('AI Studio', `Generate lessons, quizzes, practice, resources, exercises &amp; labs — ${local ? 'locally with' : 'with'} ${esc(ai.genModel || ai.provider)}.`, `<span class="chip">${esc(ai.provider)}</span>`) + `
    ${feat.askLibrary === false ? '' : `<section class="card mb"><div class="card-head"><h2>Ask the Library</h2><span class="hint">answers grounded in your own content, with citations</span></div><div class="card-body"><div class="row"><input id="ssQ" placeholder="ask a question — or search problems, lessons, labs, resources…" style="flex:1"><button class="btn" id="askBtn">${icon('spark', 14)} Ask</button><button class="btn ghost" id="ssBtn">Search</button></div><div id="ssOut" style="margin-top:10px"></div></div></section>`}
    <section class="card mb"><div class="card-head"><h2>Generate</h2></div><div class="card-body">
      <div class="row" style="align-items:flex-end">
        <div class="field"><label>Kind</label><select id="gKind">${Object.keys(GEN_FIELDS).map((k) => `<option value="${k}">${KIND_LABEL[k] || k}</option>`).join('')}</select></div>
        <div class="field" id="wDom"><label>Domain</label><select id="gDom"><option value="auto">Auto-detect</option>${['dsa', 'os', 'dbms', 'cn', 'oop', 'lang', 'cyber', 'systemdesign', 'webdev', 'devops', 'aiml'].map((d) => `<option value="${d}">${esc(dmeta(d).label)}</option>`).join('')}</select></div>
        <div class="field" id="wLang" style="display:none"><label>Language</label><select id="gLang"><option>python</option><option>cpp</option><option>javascript</option><option>java</option><option>go</option><option>bash</option></select></div>
        <div class="field" id="wCat" style="display:none"><label>Category</label><select id="gCat"><option value="auto">Auto-detect</option>${CYBER_CATEGORIES.map((c) => `<option value="${c[0]}">${c[1]}</option>`).join('')}</select></div>
        <div class="field" id="wMode" style="display:none"><label>Lab type</label><select id="gMode"><option value="guided">guided (walkthrough shown)</option><option value="practice">practice (solution gated)</option></select></div>
        <div class="field" style="flex:1;min-width:140px"><label>Topic</label><input id="gTopic" placeholder="e.g. dynamic programming"></div>
        <div class="field"><label>Difficulty</label><select id="gDiff">${['beginner', 'intermediate', 'advanced', 'expert', 'easy', 'medium', 'hard'].map((d) => `<option value="${d}">${humanize(d)}</option>`).join('')}</select></div>
        <div class="field" id="wCount"><label>Count</label><select id="gCount"><option>4</option><option>5</option><option>6</option></select></div>
        <button class="btn" id="gBtn"${off ? ' disabled' : ''}>Generate</button></div>
      <p class="faint" style="font-size:.78rem;margin-top:8px">Jobs run one at a time on ${esc(ai.provider)}${ai.genModel ? ` (${esc(ai.genModel)})` : ''}. Labs are auto-exploited to validate before publishing — every category is delivered as an isolated, self-contained challenge.</p></div></section>
    <section class="card mb"><div class="card-head"><h2>Concept diagram</h2><span class="hint">describe what you want to understand — get a LaTeX-drawn picture of it</span></div><div class="card-body">
      <div id="cdMount"></div>
      <div id="cdRecent"></div></div></section>
    <section class="card"><div class="card-head"><h2>Jobs</h2><button class="btn ghost sm" id="gRef">${icon('refresh', 14)} Refresh</button></div><div class="card-body" style="padding:6px 18px"><div id="gJobs">${jobRows(jobs.jobs || [], _jobsShown)}</div></div></section>`;
  const sync = () => { const f = GEN_FIELDS[$('gKind').value]; $('wLang').style.display = f.includes('language') ? '' : 'none'; $('wCat').style.display = f.includes('category') ? '' : 'none'; $('wMode').style.display = f.includes('mode') ? '' : 'none'; $('wDom').style.display = f.includes('domain') ? '' : 'none'; $('wCount').style.display = f.includes('count') ? '' : 'none'; };
  $('gKind').onchange = sync; sync();
  $('gBtn').onclick = async () => {
    const k = $('gKind').value, f = GEN_FIELDS[k];
    // Validate up front so nothing is submitted half-specified (clear message, no silent fail).
    const topic = $('gTopic').value.trim();
    if (!topic) return toast('Enter a topic first — describe what to generate (e.g. "SQL injection login bypass").', 'err');
    const spec = { kind: k, topic, difficulty: $('gDiff').value };
    if (f.includes('domain')) spec.domain = $('gDom').value;
    if (f.includes('language')) spec.language = $('gLang').value;
    if (f.includes('category')) spec.category = $('gCat').value;
    if (f.includes('mode')) spec.mode = $('gMode').value;
    if (f.includes('count')) spec.count = +$('gCount').value;
    $('gBtn').disabled = true;
    const r = await post('/api/generate', spec);
    $('gBtn').disabled = false;
    if (r.error || !r.jobId) return toast(r.error || 'Could not queue the job — is the AI provider running?', 'err');
    toast(k === 'lab' ? 'Building & validating your lab — this can take a minute…' : 'Queued job #' + r.jobId, 'ok');
    refresh();
    if (k === 'lab') pollLabJob(r.jobId);
  };
  const refresh = async () => {
    const j = await api('/api/generate/jobs');
    if ($('gJobs')) { $('gJobs').innerHTML = jobRows(j.jobs || [], _jobsShown); bindJobs(refresh); }
    if ($('cdRecent')) { $('cdRecent').innerHTML = figureStrip(j.jobs || [], _figsShown); bindFigs(refresh); }
  };
  bindJobs(refresh);
  // The concept-diagram card is the standalone half of the figure feature: no article to
  // attach to, so it is a picture to look at, keep and download.
  buildFigurePanel($('cdMount'), { showDomain: true, onDrawn: refresh });
  if ($('cdRecent')) { $('cdRecent').innerHTML = figureStrip(jobs.jobs || [], _figsShown); bindFigs(refresh); }
  $('gRef').onclick = refresh;
  if ($('ssBtn')) $('ssBtn').onclick = async () => { const q = $('ssQ').value.trim(); if (!q) return; $('ssOut').innerHTML = '<span class="spinner"></span>'; const r = await api('/api/search?q=' + encodeURIComponent(q)); $('ssOut').innerHTML = (r.results || []).length ? `<ul class="list">${r.results.map((x) => `<li><span class="badge">${esc(x.sourceType)}</span><span class="grow">${esc(x.content || x.sourceId)}</span><span class="meta">${x.score}</span></li>`).join('')}</ul>` : '<div class="empty">No matches (embeddings may still be warming).</div>'; };
  if ($('askBtn')) $('askBtn').onclick = async () => {
    const q = $('ssQ').value.trim(); if (!q) return;
    // A grounded answer from a local 9B takes ~60 s on this hardware, and a bare spinner for a
    // full minute is indistinguishable from a hang — so count the seconds and say what is
    // happening. The reassurance line only appears once the wait is long enough to worry about.
    $('ssOut').innerHTML = '<span class="spinner"></span> <span id="askEl">reading your library…</span>';
    const t0 = Date.now();
    const tick = setInterval(() => {
      const s = Math.round((Date.now() - t0) / 1000);
      const el = $('askEl'); if (!el) return;
      el.textContent = s < 4 ? 'reading your library…'
        : `writing a grounded answer… ${s}s${s > 25 ? ' (a local model takes about a minute)' : ''}`;
    }, 1000);
    let r;
    try { r = await post('/api/ask', { question: q }); } finally { clearInterval(tick); }
    if (r.error) { $('ssOut').innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
    const cites = (r.citations || []).map((c) => `<li><span class="badge">${esc(c.sourceType)}</span><span class="grow">${c.link ? `<a href="${esc(c.link)}"${c.link.startsWith('#') ? '' : ' target="_blank" rel="noopener"'}>[${c.n}] ${esc(c.title)}</a>` : `[${c.n}] ${esc(c.title)}`}</span><span class="meta">${c.score}</span></li>`).join('');
    $('ssOut').innerHTML = `<div class="reader" style="max-width:none">${md(r.answer || '')}</div>${cites ? `<div class="sec-head" style="margin:14px 2px 8px">Sources</div><ul class="list">${cites}</ul>` : ''}`;
  };
  if ($('ssQ')) $('ssQ').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('askBtn').click(); } };
  pageTimer = setInterval(refresh, 6000);
}
/**
 * Every diagram this account has drawn to a prompt, newest first — each one still
 * downloadable. A figure job writes nothing, so without this strip the picture would
 * exist only until the tab was closed.
 */
function figureStrip(jobs, shown = Infinity) {
  const all = (jobs || [])
    .filter((j) => j.kind === 'figure' && j.status === 'done')
    .map((j) => jobResult(j))
    .filter((d) => d && d.url);
  if (!all.length) return '';
  // Count the whole set, render a slice. The old hard `.slice(0, 9)` did both at once, so the
  // header reported "9" however many you had drawn and everything older was unreachable.
  const figs = all.slice(0, shown);
  const hidden = all.length - figs.length;
  return `<div class="sec-head">${icon('image', 14)} Diagrams you have drawn <span class="ln"></span><span class="ct">${all.length}</span></div>
    <div class="figstrip">${figs.map((d) => `<figure class="figcard">
      <div class="fig-slot"><img src="${esc(d.url)}" alt="${esc(d.caption || 'Diagram')}" loading="lazy"></div>
      <figcaption>${esc(d.caption || 'Diagram')}${d.target ? ` <span class="faint">· ${esc(d.title || d.target)}</span>` : ''}</figcaption>
      <div class="figgen-acts">
        <button class="btn ghost sm" data-figdl="${esc(d.url)}" data-figname="${esc(d.caption || 'figure')}" title="Download the rendered figure">${icon('download', 13)} SVG</button>
        <button class="btn ghost sm" data-texdl="${texRef(d.tikz || '')}" data-figname="${esc(d.caption || 'figure')}" title="Download the LaTeX/TikZ source">${icon('download', 13)} .tex</button>
      </div></figure>`).join('')}</div>${hidden > 0
    ? `<div class="ex-more" data-figsmore style="cursor:pointer">Show all ${all.length} diagrams (${hidden} more)</div>`
    : ''}`;
}
function jobOpenHash(kind, result) {
  if (!result) return '';
  const r = typeof result === 'string' ? (() => { try { return JSON.parse(result); } catch { return {}; } })() : result;
  if (r.type === 'lesson' || kind === 'content') return r.id ? `#/lesson/${r.id}` : '#/learn';
  if (r.type === 'code_exercise' || kind === 'code_exercise') return r.slug ? `#/code/${r.slug}` : '#/code';
  if (r.type === 'lab' || kind === 'lab') return r.slug ? `#/cyber/${r.slug}` : '#/cyber';
  // A figure job draws but never writes, so there is only somewhere to go when it was
  // drawn FOR an article — and even then only if it was actually added.
  if (kind === 'figure') return r.target === 'lesson' && r.targetId ? `#/lesson/${r.targetId}` : '';
  if (kind === 'quiz') return '#/learn';
  if (kind === 'practice') return '#/practice';
  if (kind === 'resources' || kind === 'resource_text') return '#/resources';
  return '';
}
/**
 * Say what a finished job actually produced.
 *
 * The meta column used to show `String(result).slice(0, 30)` — the first 30 characters of raw
 * JSON — so a job that added six resources and one that added none read the same. Each generator
 * returns its own shape, so translate per kind and fall back to nothing rather than to noise.
 */
function jobSummary(kind, result) {
  const r = (() => { try { return typeof result === 'string' ? JSON.parse(result || '{}') : (result || {}); } catch { return {}; } })();
  const n = (v) => (typeof v === 'number' ? v : Array.isArray(v) ? v.length : null);
  const plural = (c, one, many) => `${c} ${c === 1 ? one : many || one + 's'}`;
  switch (kind) {
    case 'lesson':
    case 'resource_text': {
      const f = n(r.figures);
      return f ? plural(f, 'figure') : 'no figures';
    }
    case 'quiz': { const q = n(r.questions); return q == null ? '' : plural(q, 'question'); }
    case 'practice': { const i = n(r.inserted); return i == null ? '' : `${plural(i, 'question')}${r.difficulty ? ' · ' + r.difficulty : ''}`; }
    case 'resources': { const i = n(r.inserted); return i == null ? '' : plural(i, 'link'); }
    case 'code_exercise': { const t = n(r.tests); return `${t == null ? '' : plural(t, 'test')}${r.validated ? ' ✓' : ''}`.trim(); }
    case 'lab': return `${r.difficulty || ''}${r.validated ? ' ✓ exploitable' : ''}`.trim();
    case 'diagram': { const a = n(r.added); return a ? plural(a, 'figure') + ' added' : 'none compiled'; }
    // A drawn figure is a draft, not an edit — say so, or the Jobs list implies an article changed.
    case 'figure': return `${r.caption ? String(r.caption).slice(0, 46) : 'drawn'} · preview`;
    default: return '';
  }
}
/**
 * How much of each Studio list is on screen. Deliberately module-scope rather than a local or
 * a `<details open>` attribute: `refresh` below rebuilds both subtrees wholesale every 6
 * seconds, so any state kept inside them is wiped mid-read — the list would silently collapse
 * under the reader. Reset per visit in vGenerate.
 */
let _jobsShown = 6;
let _figsShown = 6;
const JOBS_PAGE = 6;
const FIGS_PAGE = 6;

function jobRows(jobs, shown = Infinity) {
  if (!jobs.length) return '<div class="empty">No jobs yet.</div>';
  const col = { done: 'var(--good)', error: 'var(--crit)', rejected: 'var(--warn)', running: 'var(--accent)', queued: 'var(--dim)' };
  const rows = jobs.slice(0, shown).map((j) => {
    const spec = typeof j.spec === 'string' ? JSON.parse(j.spec || '{}') : (j.spec || {});
    const isFail = j.status === 'rejected' || j.status === 'error';
    const open = j.status === 'done' ? jobOpenHash(j.kind, j.result) : '';
    const sum = j.status === 'done' ? jobSummary(j.kind, j.result) : '';
    const label = esc(spec.topic || spec.language || spec.category || spec.domain || '');
    // A failed job's reason must stay reachable in full, but a few long ones stacked up were most
    // of the wall of text this list had become — so anything long folds behind its own summary.
    const errLine = isFail && j.error
      ? (j.error.length > 160
        ? `<details style="margin-top:3px"><summary class="dim" style="cursor:pointer;font-size:.76rem">why it failed</summary><div class="faint" style="font-size:.76rem;white-space:normal;line-height:1.45;margin-top:3px">${esc(j.error)}</div></details>`
        : `<div class="faint" style="font-size:.76rem;white-space:normal;margin-top:3px;line-height:1.45">${esc(j.error)}</div>`)
      : '';
    return `<div class="row-link"${open ? ` data-open="${open}"` : ' style="cursor:default"'} style="align-items:flex-start"><span class="vd" style="color:${col[j.status] || 'var(--dim)'};margin-top:1px">${esc(j.status)}${j.status === 'running' ? ' <span class="spinner"></span>' : ''}</span><span class="badge" style="margin-top:1px">${esc(j.kind)}</span><span class="grow" style="white-space:normal">${label}${errLine}</span><span class="meta">${sum ? esc(sum) : ''}${sum && open ? ' · ' : ''}${open ? 'open →' : ''}</span></div>`;
  }).join('');
  const hidden = jobs.length - Math.min(shown, jobs.length);
  return rows + (hidden > 0
    ? `<div class="ex-more" data-jobsmore style="cursor:pointer">Show all ${jobs.length} jobs (${hidden} more)</div>`
    : '');
}
// Re-bound after every refresh, so the "show all" control never outlives the markup it points at.
// `:not([data-bound])` matches the house idiom in renderExercises and avoids re-assigning every
// row's handler on each 6-second tick.
function bindJobs(onMore) {
  view().querySelectorAll('#gJobs [data-open]:not([data-bound])').forEach((r) => {
    r.dataset.bound = '1';
    r.onclick = () => location.hash = r.dataset.open;
  });
  const m = view().querySelector('#gJobs [data-jobsmore]');
  if (m) m.onclick = () => { _jobsShown = Infinity; if (onMore) onMore(); };
}
// The strip's own controls. The SVG/.tex download buttons are document-delegated (see texRef
// above), so this only has to reattach the "show all" affordance after each re-render.
function bindFigs(onMore) {
  const m = view().querySelector('#cdRecent [data-figsmore]');
  if (m) m.onclick = () => { _figsShown = Infinity; if (onMore) onMore(); };
}
// Watch a lab-generation job to completion and surface the FULL outcome (labs were silently
// "queued" then rejected with a truncated, hidden reason).
async function pollLabJob(jobId) {
  const j = await awaitJob(jobId);
  if (j.status === 'done') { toast(jobResult(j).slug ? '✓ Lab published — open it from the Jobs list.' : '✓ Lab published!', 'ok'); return; }
  if (j.status === 'rejected') { toast('Lab not published: ' + (j.error || 'it failed the automated exploit check. Try again or tweak the topic.'), 'err'); return; }
  if (j.status === 'timeout') { toast('The lab is still building after 20 minutes — follow it in AI Studio → Jobs.', 'warn'); return; }
  toast('Lab generation error: ' + (j.error || 'the AI/Docker backend was unavailable.'), 'err');
}

// ── Cyber Range ──
async function vCyber() {
  view().innerHTML = loading();
  const [d, ov, tr] = await Promise.all([api('/api/labs'), api('/api/cyber/overview'), api('/api/learn/tracks')]);
  const cyChips = (ov.platforms || []).map((p) => `<span class="pchip"><span class="dot ${p.status !== 'ok' ? 'err' : ''}"></span>${platBadge(p.platform)} <b>${esc(p.handle)}</b>${p.rating != null ? ` · ${p.rating}` : ''}${p.rank ? ` · ${esc(p.rank)}` : ''}</span>`).join('');
  const cyTracks = (tr.tracks || []).filter((t) => t.domain === 'cyber');
  const cats = {}; (d.labs || []).forEach((l) => (cats[l.category] ??= []).push(l));
  const labN = (d.labs || []).length;
  view().innerHTML = head('Cyber Range', 'Your cybersecurity home — learn here, track your platforms, then hit the labs.') + `
    <section class="stats mb">
      <div class="stat v2"><div class="v">${ov.labs?.solved ?? 0}<span class="dim" style="font-size:1rem">/${ov.labs?.total ?? 0}</span></div><div class="l">Labs solved</div></div>
      <div class="stat g"><div class="v">${ov.labs?.points ?? 0}</div><div class="l">Points</div></div>
      <div class="stat w"><div class="v">${ov.streak ?? 0}</div><div class="l">Flag streak</div><div class="sub">${ov.activeDays ?? 0} active days</div></div>
      <div class="stat c"><div class="v">${(ov.platforms || []).length}</div><div class="l">Cyber platforms</div></div>
    </section>
    ${cyChips ? `<section class="card pad mb"><div class="pchips">${cyChips}</div></section>` : `<div class="banner warn mb" style="align-items:flex-start">${icon('target', 15)} New to cybersecurity? Start with the <a href="#/learn">learning tracks</a> and these labs. When you're ready, connect <b>CTFtime</b>, <b>TryHackMe</b> or <b>Hack The Box</b> in <a href="#/settings">Settings</a> to track your journey here.</div>`}
    <section class="card mb"><div class="card-head"><h2>Lab activity</h2><span class="hint">flags captured here — tracked separately from your coding streak</span></div>
      <div class="card-body"><div class="heatmap-wrap" id="cyhm"><div class="loading"><span class="spinner"></span></div></div>
        <div class="legend">Less <i style="background:var(--h0)"></i><i style="background:var(--h1)"></i><i style="background:var(--h2)"></i><i style="background:var(--h3)"></i><i style="background:var(--h4)"></i> More · <a href="#/settings">merge into main dashboard</a></div></div></section>
    ${(ov.ctfEvents || []).length ? `<section class="card mb"><div class="card-head"><h2>Upcoming CTFs</h2><span class="hint">ctftime.org</span></div><div class="card-body" style="padding:6px 18px"><ul class="list">${ov.ctfEvents.map((c) => `<li>${platBadge('ctftime')}<span class="grow">${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.name)}</a>` : esc(c.name)}</span><span class="meta" style="color:var(--accent)">${relFuture(c.startsInMs)}</span></li>`).join('')}</ul></div></section>` : ''}
    ${cyTracks.length ? `<h2 style="margin:8px 2px 0;font-size:1.08rem">Learning paths <span class="faint mono" style="font-size:.78rem;font-weight:400">${cyTracks.length} tracks · understand it, then own the lab</span></h2>
      <div class="tiles mb" style="margin-top:12px">${cyTracks.map((t) => `<div class="tile-card" data-track="${esc(t.slug)}" style="--dcol:#ff5f7e"><span class="k"><span class="di">${icon('cyber', 14)}</span> Security track</span><h3>${esc(t.title.replace(/^Cybersecurity[\s:—-]*/i, ''))}</h3><p>${esc(t.summary || '')}</p><div class="foot"><span class="mono faint" style="font-size:.72rem">${t.lessons || 0} lessons</span><span class="badge" style="margin-left:auto">open →</span></div></div>`).join('')}</div>` : ''}
    <div class="banner warn mb">${icon('warn', 15)} Labs are intentionally vulnerable, run in isolated throwaway containers, and are for authorized learning &amp; CTF practice only.</div>
    ${(d.running || []).length ? `<section class="card mb"><div class="card-head"><h2>Running</h2></div><div class="card-body">${d.running.map((r) => `<div class="banner ok"><span class="pchip"><span class="dot"></span></span> ${esc(r.title)} → <a href="${esc(r.accessUrl)}" target="_blank" rel="noopener">${esc(r.accessUrl)}</a><button class="btn ghost sm stopLab" data-id="${r.instanceId}" style="margin-left:auto">Stop</button></div>`).join('')}</div></section>` : ''}
    ${labN ? `<h2 style="margin:10px 2px 0;font-size:1.08rem">Challenge labs <span class="faint mono" style="font-size:.78rem;font-weight:400">${labN} across ${Object.keys(cats).length} categories</span></h2>` : ''}
    ${Object.entries(cats).map(([cat, labs]) => { const m = cmeta(cat); return secHeadC(cat, labs.length) + `<div class="tiles mb">${labs.map((l) => `<div class="tile-card" data-slug="${esc(l.slug)}" style="--dcol:${m.color}"><span class="k"><span class="di">${icon(m.icon, 15)}</span> ${esc(m.label)}</span><h3>${esc(l.title)}</h3><p>${esc(l.summary)}</p><div class="foot"><span class="badge ${l.difficulty}">${esc(l.difficulty)}</span><span class="badge">${l.points}pts</span>${l.mode === 'practice' ? '<span class="badge medium">practice</span>' : ''}${l.solved ? '<span class="badge easy">' + icon('check', 11) + ' solved</span>' : ''}${String(l.slug).startsWith('gen-') ? '<span class="badge ai">AI</span>' : ''}${l.mode === 'practice' ? `<button class="btn sm startTile" data-slug="${esc(l.slug)}" style="margin-left:auto">${icon('play', 13)} Start</button>` : ''}</div></div>`).join('')}</div>`; }).join('')}`;
  animateStats();
  view().querySelectorAll('[data-track]').forEach((c) => c.onclick = () => location.hash = `#/learn/${c.dataset.track}`);
  view().querySelectorAll('.tile-card[data-slug]').forEach((c) => c.onclick = () => location.hash = `#/cyber/${c.dataset.slug}`);
  view().querySelectorAll('.startTile').forEach((b) => b.onclick = (e) => { e.stopPropagation(); _autostartLab = b.dataset.slug; location.hash = `#/cyber/${b.dataset.slug}`; });
  view().querySelectorAll('.stopLab').forEach((b) => b.onclick = async (e) => { e.stopPropagation(); const r = await post(`/api/labs/instances/${b.dataset.id}/stop`); if (!r || r.error || r.ok === false) toast((r && (r.error || r.detail)) || 'Could not stop the lab — try again.', 'err'); else toast('Lab stopped', 'ok'); vCyber(); });
  // Cyber-only activity heatmap (lab flag captures), independent of the coding dashboard.
  const cyEl = $('cyhm');
  if (cyEl) { const h = await api('/api/heatmap?platform=lab'); const r = heatmap(h.cells || []); cyEl.innerHTML = r.svg; bindHeat(cyEl, r.map); }
}
let _autostartLab = null;
async function vLab(slug) {
  view().innerHTML = loading();
  await renderLab(slug);
  if (_autostartLab === slug) { _autostartLab = null; const b = $('startLab2') || $('startLab'); if (b) b.click(); }
}
async function renderLab(slug) {
  const lab = await api('/api/labs/' + slug);
  if (!lab || lab.error) { view().innerHTML = '<div class="empty">Lab not found.</div>'; return; }
  const practice = lab.mode === 'practice';
  const running = lab.running; // { instanceId, accessUrl, expiresAt } | null
  const modeBadge = practice ? '<span class="badge medium">practice</span>' : '<span class="badge">guided</span>';
  const solvedBadge = lab.solved ? '<span class="badge easy">' + icon('check', 11) + ' solved</span>' : '';
  const locked = practice && lab.briefLocked;
  view().innerHTML = `<span class="back" onclick="location.hash='#/cyber'">← Cyber Range</span>`
    + head(`${esc(lab.title)} ${modeBadge} ${solvedBadge}`, `${esc(lab.category)} · ${esc(lab.difficulty)} · ${lab.points} pts`,
        `<button class="btn" id="startLab">${running ? icon('refresh', 15) + ' Restart' : icon('play', 15) + ' Start lab'}</button>`)
    + `<div id="labAccess" class="mb"></div>`
    + (locked
        ? `<section class="card pad mb" style="text-align:center;padding:34px 20px"><p class="dim" style="max-width:520px;margin:0 auto 16px">🔒 This is a <b>practice challenge</b>. Start the lab to reveal the task — the walkthrough stays hidden until you explicitly ask for it.</p><button class="btn" id="startLab2">${icon('play', 15)} Start challenge</button></section>`
        : `<div class="flag-row mb"><input id="flagIn" placeholder="praxis{...}"><button class="btn" id="subFlag">Submit flag</button></div>
           <article class="card pad reader wide mb">${md(practice ? (lab.brief || '') : lab.guide || '')}</article>`)
    + (practice && !locked
        ? `<section class="card"><div class="card-head"><h2>Solution</h2><span class="hint">gated — reveal only when you want it</span></div><div class="card-body" id="solBox">${
            lab.guide
              ? `<article class="reader wide">${md(lab.guide)}</article>`
              : `<p class="dim" style="margin-top:0">The full walkthrough is hidden so you can solve it yourself. Reveal it whenever you're ready.</p><button class="btn ghost" id="revealSol">${icon('unlock', 14)} Reveal solution</button>`
          }</div></section>`
        : '');
  bindFigures(); // lab guides are markdown too — compile any diagram they carry

  const doStart = async (btn) => {
    btn.disabled = true; const old = btn.innerHTML; btn.innerHTML = '<span class="spinner"></span> provisioning…';
    const r = await post(`/api/labs/${slug}/start`, {});
    if (r.error) { btn.disabled = false; btn.innerHTML = old; return toast('Start failed: ' + r.error, 'err'); }
    // The button says "Restart" once an instance exists, but the server reuses a healthy container
    // rather than rebuilding it. Say which happened — a green "Lab is live" for an untouched
    // container is how a hung lab looked like a successful restart.
    toast(
      r.reused ? 'That lab was already running — reusing the same session. Stop it first if you want a fresh container.'
        : practice ? 'Challenge is live — the task is now shown.'
        : 'Lab is live — open the link and start hacking.',
      r.reused ? 'warn' : 'ok',
    );
    await renderLab(slug); // re-render: brief becomes visible + live countdown starts
  };
  if ($('startLab')) $('startLab').onclick = () => doStart($('startLab'));
  if ($('startLab2')) $('startLab2').onclick = () => doStart($('startLab2'));
  // A transport/HTTP failure is NOT a wrong flag: api() returns {error} with no `correct`
  // key, and reporting that as "keep trying" sends the user off to re-type an answer that
  // may well have been right. Same for the reveal — an error must not toast success over
  // an empty panel.
  if ($('subFlag')) $('subFlag').onclick = async () => { const flag = $('flagIn').value.trim(); if (!flag) return toast('Paste a flag first'); const r = await post(`/api/labs/${slug}/flag`, { flag }); if (r.error || typeof r.correct !== 'boolean') return toast(r.error || 'Could not check that flag — try again.', 'err'); if (r.correct) { toast(r.alreadySolved ? '✓ Correct — but you had already captured this one, so no new points.' : `✓ Correct! +${r.points} points`, r.alreadySolved ? 'warn' : 'ok'); renderLab(slug); } else toast('Not the flag — keep trying.', 'err'); };
  if ($('revealSol')) $('revealSol').onclick = async () => { if (!confirm('Reveal the full solution walkthrough? Try solving it yourself first.')) return; const r = await post(`/api/labs/${slug}/solution`, {}); if (!r || r.error || !r.guide) return toast((r && r.error) || 'The walkthrough is not available for this lab.', 'err'); $('solBox').innerHTML = `<article class="reader wide">${md(r.guide)}</article>`; toast('Solution revealed'); };

  // Live time-remaining countdown while an instance is running.
  if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
  if (running && running.expiresAt) {
    const exp = new Date(running.expiresAt).getTime();
    const paint = () => {
      const box = $('labAccess'); if (!box) { if (pageTimer) { clearInterval(pageTimer); pageTimer = null; } return; }
      const ms = exp - Date.now();
      if (ms <= 0) { box.innerHTML = `<div class="banner warn">${icon('clock', 14)} This lab session expired — start it again.</div>`; if (pageTimer) { clearInterval(pageTimer); pageTimer = null; } return; }
      const mm = Math.floor(ms / 60000), ss = Math.floor((ms % 60000) / 1000), warn = ms < 5 * 60000;
      box.innerHTML = `<div class="banner ok" style="align-items:center;gap:10px"><span class="pchip"><span class="dot"></span></span> Live at <a href="${esc(running.accessUrl)}" target="_blank" rel="noopener">${esc(running.accessUrl)}</a><span class="chip" style="margin-left:auto;font-family:var(--mono);color:${warn ? 'var(--crit)' : 'var(--accent)'}">${icon('clock', 13)} ${mm}:${String(ss).padStart(2, '0')} left</span><button class="btn ghost sm" id="stopLabBtn">Stop</button></div>`;
      // Stop can genuinely fail (Docker unresponsive, row already gone). Toasting "Lab stopped"
      // regardless left the user believing a still-running container had been torn down.
      const sb = $('stopLabBtn'); if (sb) sb.onclick = async () => { const r = await post(`/api/labs/instances/${running.instanceId}/stop`); if (!r || r.error || r.ok === false) toast((r && (r.error || r.detail)) || 'Could not stop the lab — try again.', 'err'); else toast('Lab stopped', 'ok'); renderLab(slug); };
    };
    paint(); pageTimer = setInterval(paint, 1000);
  }
}

// ── Settings ──
// A preference row: title + description on the left, an iOS-style toggle switch pinned right.
// `desc` may contain inline HTML; `title` is plain text.
function prefRow(id, title, desc, { checked = false, disabled = false } = {}) {
  return `<div class="pref-row${disabled ? ' disabled' : ''}">
      <div class="pref-txt"><span class="pt">${esc(title)}</span><span class="pd">${desc}</span></div>
      <label class="switch" title="${checked ? 'On' : 'Off'}"><input type="checkbox" id="${id}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}><span class="track"></span><span class="thumb"></span></label>
    </div>`;
}
// Per-platform fetch-progress: submission count + a source-code completion bar + a live status chip.
// Three different quantities used to be shown side by side with no labels —
// all-time solved, stored submission rows, and rows whose source code we have —
// which read as one number contradicting itself. Show the comparable pair
// (distinct solved we hold vs. the platform's own count), label the rest, and
// print the server's explanation whenever a gap remains.
function platProgInner(pg) {
  if (!pg) return '';
  const chip = pg.syncing ? '<span class="prog-chip run"><span class="spinner sm"></span>fetching…</span>'
    : pg.status === 'error' || pg.lastError ? '<span class="prog-chip err">error</span>'
    : pg.fetchComplete || pg.backfillDone ? `<span class="prog-chip done">${icon('check', 11)} complete</span>`
    : '<span class="prog-chip">idle</span>';

  const solved = pg.storedSolved != null ? pg.storedSolved : null;
  const target = pg.solvedCount != null ? pg.solvedCount : pg.target;
  const subs = pg.storedSubmissions != null ? pg.storedSubmissions : pg.stored;
  const accepted = pg.accepted;

  // Each figure counts a different thing, and they legitimately disagree: one
  // problem can have several accepted submissions. Say what each one is rather
  // than printing three bare numbers side by side.
  const rows = [];
  if (target != null) rows.push({
    k: 'Problems solved', v: solved != null ? `${solved}<span class="faint">/${target}</span>` : String(target),
    note: solved != null && solved >= target ? 'all imported' : 'imported / reported by the platform',
    t: 'Distinct problems solved, as reported by the platform, and how many of them we have imported.',
  });
  rows.push({
    k: 'Submissions stored', v: (subs ?? 0).toLocaleString(),
    note: accepted != null ? `${accepted.toLocaleString()} accepted` : '',
    t: 'Every submission we hold, including wrong answers and re-submissions — so this is larger than your solved count.',
  });
  if (pg.codeCapable) {
    const pct = pg.codeTarget ? Math.round((pg.codeFilled / pg.codeTarget) * 100) : 0;
    rows.push({
      k: 'Source code fetched', v: `${pg.codeFilled}<span class="faint">/${pg.codeTarget}</span>`,
      note: 'of accepted submissions', bar: pct,
      t: 'Accepted submissions whose actual source code we could download — this is what the AI mentor reads when it reviews your code.',
    });
  }

  const grid = `<div class="prog-grid">${rows.map((r) => `
    <div class="prog-stat" title="${esc(r.t)}">
      <span class="ps-k">${esc(r.k)}</span>
      <span class="ps-v">${r.v}</span>
      ${r.bar != null ? `<span class="ps-bar"><i class="${r.bar >= 100 ? 'full' : ''}" style="width:${r.bar}%"></i></span>` : ''}
      ${r.note ? `<span class="ps-n">${esc(r.note)}</span>` : ''}
    </div>`).join('')}</div>`;

  // Explain the one comparison that genuinely looks contradictory.
  const manyAcs = accepted != null && solved != null && accepted > solved
    ? `<div class="prog-note">${icon('bulb', 12)} ${accepted.toLocaleString()} accepted submissions across ${solved} problems — you solved some of them more than once.</div>` : '';
  const note = pg.lastError
    ? `<div class="prog-note err">${icon('warn', 12)} ${esc(pg.lastError)}</div>`
    : pg.capReason ? `<div class="prog-note">${icon('bulb', 12)} ${esc(pg.capReason)}</div>` : manyAcs;

  return `${grid}${chip}${note}`;
}
const platProgHtml = (pg) => `<div class="plat-prog" data-p="${esc(pg.platform)}">${platProgInner(pg)}</div>`;
async function refreshPlatProgress() {
  if (!location.hash.startsWith('#/settings')) return;
  const r = await api('/api/platforms/progress'); if (r.error) return;
  let running = false;
  (r.platforms || []).forEach((pg) => { const el = view().querySelector(`.plat-prog[data-p="${pg.platform}"]`); if (el) el.innerHTML = platProgInner(pg); if (pg.syncing) running = true; });
  if (running) setTimeout(refreshPlatProgress, 3000);
}
// Settings sections. Splitting them keeps each screen about one decision
// instead of presenting a wall of unrelated switches.
const SET_SECTIONS = [
  { k: 'platforms', label: 'Platforms', icon: 'layers', blurb: 'Connect the sites you practise on so Praxis can track your real activity.' },
  { k: 'profiles', label: 'Profiles', icon: 'users', blurb: 'Separate learners, each with their own platforms, history and progress.' },
  { k: 'stylings', label: 'Stylings', icon: 'grid', blurb: 'How Praxis looks and lays out — navigation, theme, reading width and code.' },
  { k: 'notifications', label: 'Notifications', icon: 'interview', blurb: 'Get told about a contest before it starts, on whichever channel you actually read.' },
  { k: 'ai', label: 'AI & Features', icon: 'studio', blurb: 'Which AI features are on, and how much work they are allowed to do.' },
  { k: 'system', label: 'System', icon: 'terminal', blurb: 'Provider, deployment profile and storage — what this instance is running.' },
];
async function vSettings(section) {
  const sec = SET_SECTIONS.find((s) => s.k === section) ? section : 'platforms';
  view().innerHTML = loading();
  const [plat, ai, health, users, set, prog] = await Promise.all([api('/api/platforms'), api('/api/ai/status'), api('/api/health'), api('/api/users'), api('/api/settings'), api('/api/platforms/progress')]);
  const progMap = {}; (prog.platforms || []).forEach((p) => { progMap[p.platform] = p; });
  const anyCodeCapable = (prog.platforms || []).some((p) => p.codeCapable);
  const S = (set && set.settings) || {};
  const aiOn = !!(set && set.aiAvailable);
  const ccDesc = 'Runs the AI model over your solved problems to reconcile each one\'s topic tags against a canonical second opinion — sharpens coverage accuracy across LeetCode, GfG, Codeforces and the rest. '
    + (aiOn
        ? `<span class="tag warn">GPU-heavy</span>${set.crosscheckPending ? ` <span class="tag">${set.crosscheckPending} to check</span>` : ''}`
        : '<span class="tag warn">needs a real AI provider (set AI_PROVIDER=ollama or anthropic)</span>');
  const meta = SET_SECTIONS.find((s) => s.k === sec);
  const connectedCoding = (plat.connected || []).filter((p) => (plat.info?.[p.platform]?.category ?? 'coding') === 'coding');
  const secPlatforms = `
    <section class="card mb"><div class="card-head"><h2>Connected platforms</h2><span class="row" style="gap:6px">${anyCodeCapable ? `<button class="btn ghost sm" id="fetchCode" title="Import submission source code (AtCoder public; Codeforces uses your pasted cookie)">${icon('sync', 14)} Fetch code</button>` : ''}<button class="btn ghost sm" id="syncAll">${icon('refresh', 14)} Sync all</button></span></div><div class="card-body">
      ${(plat.connected || []).map((p) => { const canCookie = ['optional', 'recommended', 'required'].includes(plat.info?.[p.platform]?.cookie) && p.authTier < 3; return `<div class="row-link"><span class="pchip"><span class="dot ${p.status !== 'ok' ? 'err' : ''}"></span>${platBadge(p.platform)}</span><span>${esc(p.handle)}</span>${p.authTier >= 3 ? '<span class="badge easy">' + icon('key', 11) + ' cookie</span>' : ''}${p.solvedCount != null ? `<span class="badge">${p.solvedCount} solved</span>` : ''}${p.rating != null ? `<span class="diff" style="color:${rankColor(p.rating)}">${p.rating}</span>` : ''}<span class="meta">${p.lastSyncedAt ? relPast(p.lastSyncedAt) : 'never'}</span>${canCookie ? `<button class="btn ghost sm addCookie" data-p="${esc(p.platform)}" data-h="${esc(p.handle)}" title="Optional — unlock submission source code / richer detail for the AI mentor. Solved counts &amp; heatmap already work without it." style="margin-left:auto">${plat.info?.[p.platform]?.auth === 'login' ? icon('key', 13) + ' Add login' : icon('key', 13) + ' Add cookie'}</button>` : ''}<button class="btn danger sm disc" data-p="${esc(p.platform)}"${canCookie ? '' : ' style="margin-left:auto"'}>Disconnect</button></div>${progMap[p.platform] ? platProgHtml(progMap[p.platform]) : ''}`; }).join('') || '<div class="empty">No platforms yet.</div>'}
      ${(plat.connected || []).some((p) => ['optional', 'recommended', 'required'].includes(plat.info?.[p.platform]?.cookie) && p.authTier < 3) ? '<p class="faint" style="font-size:.76rem;margin:10px 2px 0"><b>Add cookie</b> imports every past submission with its source code (powers the AI mentor\'s bug-spotting). Your solved counts, ratings and activity heatmap are already complete without it.</p>' : ''}
      <div class="sep-h"></div>
      <div class="row" style="align-items:flex-end">
        <div class="field"><label>Platform</label><select id="np">
          <optgroup label="Coding">${(plat.supported || []).filter((s) => (plat.info?.[s]?.category ?? 'coding') === 'coding').map((s) => `<option value="${s}">${esc(plat.info?.[s]?.label || s)}</option>`).join('')}</optgroup>
          <optgroup label="Cybersecurity">${(plat.supported || []).filter((s) => plat.info?.[s]?.category === 'cyber').map((s) => `<option value="${s}">${esc(plat.info?.[s]?.label || s)}</option>`).join('')}</optgroup>
        </select></div>
        <div class="field" style="flex:1;min-width:160px"><label id="nhLabel">Handle</label><input id="nh" placeholder="username"></div>
        <button class="btn" id="addPlat">Connect</button></div>
      <p class="faint" id="handleHint" style="font-size:.78rem;margin-top:6px;display:none"></p>
      <div class="field" id="cookieWrap" style="margin-top:10px;display:none"><label id="cookieLabel">Session cookie / token</label><input id="ntok" placeholder="paste session cookie"><label id="ntok2Label" style="display:none;margin-top:8px">JSESSIONID</label><input id="ntok2" placeholder="JSESSIONID" autocomplete="off" style="margin-top:4px;display:none"><input id="npass" type="password" placeholder="password" autocomplete="off" style="margin-top:8px;display:none"><p class="faint" id="cookieHelp" style="font-size:.78rem;margin-top:4px"></p></div>
      </div></section>`;

  const secProfiles = `
    <section class="card mb"><div class="card-head"><h2>Profiles</h2><button class="btn ghost sm" id="newProf">${icon('plus', 14)} New profile</button></div><div class="card-body">
      ${(users.users || []).map((u) => `<div class="row-link"><span class="pchip"><span class="av" style="width:20px;height:20px;font-size:.62rem">${esc((u.displayName || 'U').slice(0, 2).toUpperCase())}</span></span><span class="grow"><b>${esc(u.displayName)}</b> ${u.id === (Number(activeUser()) || users.demoUserId) ? '<span class="badge easy">active</span>' : ''}${u.isDemo ? '<span class="badge">default</span>' : ''}</span><span class="meta">${u.submissions} subs · ${u.platforms} platforms</span>${u.id !== (Number(activeUser()) || users.demoUserId) ? `<button class="btn ghost sm swU" data-id="${u.id}">Switch</button>` : ''}${!u.isDemo ? `<button class="btn danger sm delU" data-id="${u.id}">Delete</button>` : ''}</div>`).join('')}</div></section>`;

  const secStylings = `
    <section class="card mb"><div class="card-head"><h2>Navigation</h2><span class="hint">where the menu lives</span></div><div class="card-body">
      <p class="dim" style="margin-top:0">A side rail keeps every section one click away; a top bar hands the full height back to your content.</p>
      <div class="choice" id="chNav">
        <div class="choice-opt${navMode() === 'side' ? ' on' : ''}" data-v="side"><span class="co-prev side"><i></i><i></i></span><span class="co-t">Side rail</span><span class="co-d">Vertical, collapsible to icons. Best on wide screens.</span></div>
        <div class="choice-opt${navMode() === 'top' ? ' on' : ''}" data-v="top"><span class="co-prev top"><i></i><i></i></span><span class="co-t">Top bar</span><span class="co-d">Horizontal across the top. Best on short screens.</span></div>
      </div></div></section>

    <section class="card mb"><div class="card-head"><h2>Appearance</h2></div><div class="card-body">
      <label>Theme</label>
      <div class="choice" id="chTheme">
        ${[['dark', 'Dark', 'Low-light, the default.'], ['light', 'Light', 'Bright surfaces, dark code.']].map(([v, t, d]) =>
          `<div class="choice-opt${themePref() === v ? ' on' : ''}" data-v="${v}"><span class="co-t">${t}</span><span class="co-d">${d}</span></div>`).join('')}
      </div>
      <label style="display:block;margin-top:20px">Content width</label>
      <div class="choice" id="chWidth">
        ${[['comfortable', 'Comfortable', 'Narrower columns, easier long reads.'], ['wide', 'Wide', 'The default — fills most screens.'], ['full', 'Full bleed', 'Uses every pixel available.']].map(([v, t, d]) =>
          `<div class="choice-opt${widthPref() === v ? ' on' : ''}" data-v="${v}"><span class="co-t">${t}</span><span class="co-d">${d}</span></div>`).join('')}
      </div></div></section>

    <section class="card mb"><div class="card-head"><h2>Problem sources</h2><span class="hint">where suggestions come from</span></div><div class="card-body">
      <p class="dim" style="margin-top:0">Every platform you have connected can supply problems. Choose whether they all get an equal share, or set your own priorities.</p>
      <div class="choice" id="chSugMode">
        <div class="choice-opt${suggestMode() === 'equal' ? ' on' : ''}" data-v="equal">
          <span class="co-t">Equal share</span>
          <span class="co-d">Every connected platform is equally likely to supply each suggestion. Best for finding gaps.</span></div>
        <div class="choice-opt${suggestMode() === 'weighted' ? ' on' : ''}" data-v="weighted">
          <span class="co-t">My priorities</span>
          <span class="co-d">You decide how much each platform contributes. Set a weight to zero to exclude it.</span></div>
      </div>
      <div id="sugWeights" ${suggestMode() === 'weighted' ? '' : 'hidden'} style="margin-top:18px">
        <label>Platform priority</label>
        <div class="wt-list">
          ${connectedCoding.map((p) => {
            const w = suggestWeights()[p.platform] ?? 1;
            return `<div class="wt-row" data-p="${esc(p.platform)}">
              <span class="wt-name">${platBadge(p.platform)} ${esc(plat.info?.[p.platform]?.label || p.platform)}</span>
              <input class="wt-range" type="range" min="0" max="5" step="1" value="${w}" data-p="${esc(p.platform)}">
              <span class="wt-val" data-for="${esc(p.platform)}">${w === 0 ? 'off' : '\u00d7' + w}</span>
            </div>`;
          }).join('') || '<span class="faint">Connect a platform first.</span>'}
        </div>
        <p class="faint" style="font-size:.77rem;margin-top:10px">A platform at ×3 supplies three times as many problems as one at ×1. Narrowing your sources also narrows what you discover.</p>
      </div>
    </div></section>

    <section class="card mb"><div class="card-head"><h2>Code</h2><span class="hint">how code is shown to you</span></div><div class="card-body">
      <label>Preferred language in articles</label>
      <p class="faint" style="font-size:.78rem;margin:4px 0 0">Lessons show the same program in several languages. Pick the one that opens by default.</p>
      <div class="choice" id="chLang">
        ${['Python', 'C++', 'Java', 'JavaScript'].map((l) =>
          `<div class="choice-opt${(localStorage.getItem('praxis_code_lang') || 'Python') === l ? ' on' : ''}" data-v="${l}" style="flex:0 1 120px;min-width:110px"><span class="co-t">${l}</span></div>`).join('')}
      </div>
      <div style="margin-top:18px">${prefRow('prefIde', 'Syntax highlighting in the editor', 'Colour keywords, strings and comments while you type in the Code Lab and interview pad.', { checked: IDE_ON() })}</div>
    </div></section>`;

  // Effective vs configured provider (the backend resolves an override over env).
  const effProv = ai.provider || 'heuristic';
  const cfgProv = ai.configuredProvider || ai.provider || 'heuristic';
  const provSource = ai.source === 'settings' ? 'set here' : 'from .env';
  const AI_PROVIDERS = [['', 'Use .env default (' + cfgProv + ')'], ['heuristic', 'Heuristic (offline, no model)'], ['ollama', 'Ollama (local models)'], ['anthropic', 'Anthropic (Claude, cloud)'], ['openai-compatible', 'OpenAI-compatible endpoint']];
  const needsEndpoint = ['ollama', 'openai-compatible'].includes(S.aiProvider || cfgProv);
  const secAi = `
    <section class="card mb"><div class="card-head"><h2>Model configuration</h2><span class="hint">provider &amp; model — changes apply live, no restart</span></div><div class="card-body">
      <p class="dim" style="margin-top:0">Running now: <b style="color:${effProv === 'heuristic' ? 'var(--warn)' : 'var(--good)'}">${esc(effProv)}</b>${ai.model ? ` · <span class="mono">${esc(ai.model)}</span>` : ''} <span class="faint">(${provSource})</span>. Leave a field blank to inherit your <code>.env</code>.</p>
      <div class="row" style="align-items:flex-end;margin-top:12px">
        <div class="field"><label>AI provider</label><select id="aiProv">${AI_PROVIDERS.map(([v, t]) => `<option value="${esc(v)}"${(S.aiProvider || '') === v ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></div>
        <div class="field" style="flex:1;min-width:180px"><label>Model</label><input id="aiModel" value="${esc(S.aiModel || '')}" placeholder="${esc(ai.model || 'e.g. qwen2.5-coder:7b')}"></div>
        <div class="field" id="aiEndpointWrap" style="flex:1;min-width:200px;display:${needsEndpoint ? '' : 'none'}"><label>Endpoint</label><input id="aiEndpoint" value="${esc(S.aiEndpoint || '')}" placeholder="${esc(ai.endpoint || 'http://localhost:11434')}"></div>
        <button class="btn" id="aiSave">Save</button>
      </div>
      <p class="faint" style="font-size:.77rem;margin-top:8px">Anthropic needs <code>ANTHROPIC_API_KEY</code> in <code>.env</code>; Ollama needs the Ollama server running at the endpoint with the model pulled. If a provider can't be used it falls back to heuristic — the "Running now" line above always shows what's actually active.</p>
    </div></section>
    <section class="card mb"><div class="card-head"><h2>AI features</h2>${!aiOn ? '<span class="hint">needs a real AI provider</span>' : ''}</div><div class="card-body">
      ${prefRow('prefAskLibrary', 'Ask the Library', 'Grounded Q&amp;A over your own lessons, labs &amp; resources with citations (in AI Studio). On by default — turn off to reduce AI usage.', { checked: S.aiAskLibrary !== false, disabled: !aiOn })}
      ${prefRow('prefExplainBack', 'Explain-Back (Feynman check)', 'On any lesson, explain the idea in your own words and get graded on gaps &amp; misconceptions. On by default — turn off to reduce AI usage.', { checked: S.aiExplainBack !== false, disabled: !aiOn })}
      ${prefRow('prefTagCrosscheck', 'LLM tag cross-check', ccDesc, { checked: !!S.llmTagCrosscheck, disabled: !aiOn })}
    </div></section>

    <section class="card mb"><div class="card-head"><h2>Interview</h2><span class="hint">what a mock round is drawn from</span></div><div class="card-body">
      <p class="dim" style="margin-top:0">Interviews can pull problems from the coding platforms you practise on, or target a specific company using the problems that company is actually tagged with.</p>
      <div class="choice" id="chIvTarget">
        <div class="choice-opt${localStorage.getItem('praxis_iv_target') !== 'company' ? ' on' : ''}" data-v="platform"><span class="co-t">Platforms</span><span class="co-d">Draw from Codeforces, LeetCode, AtCoder or GfG — or any of them at random.</span></div>
        <div class="choice-opt${localStorage.getItem('praxis_iv_target') === 'company' ? ' on' : ''}" data-v="company"><span class="co-t">Companies</span><span class="co-d">Target an employer. Uses their tagged problems, or one written in their interview style.</span></div>
      </div>
      <p class="faint" style="font-size:.77rem;margin-top:10px">The interview <b>level</b> (L1–L5) is chosen per round on the interview screen. From L2 up, the problem is rewritten into a variant so a memorised solution does not transfer — judged coding rounds keep the original statement, because their hidden tests belong to it.</p>
    </div></section>

    <section class="card mb"><div class="card-head"><h2>Mentor &amp; tracking</h2></div><div class="card-body">
      ${prefRow('prefAutoSave', 'Auto-save AI-mentor exchanges', 'Keep every mentor hint in your history automatically. Off by default — hints are otherwise kept only when you press “Save to history”.', { checked: localStorage.getItem('praxis_autosave_hints') === '1' })}
      ${prefRow('prefLabsStreak', 'Count Cyber Range labs in my streak', 'Include cyber labs in your main dashboard streak &amp; heatmap. Off by default — labs are tracked separately in the Cyber Range so they don\'t mix with your DSA/CP activity.', { checked: labsInStreak() })}
    </div></section>`;

  const dbInfo = health.db || {};
  const secSystem = `
    <section class="card mb"><div class="card-head"><h2>System</h2></div><div class="card-body"><ul class="list">
      <li><span class="grow">AI provider</span><span class="meta">${esc(ai.provider)}${ai.model ? ' · ' + esc(ai.model) : ''} · embeddings: ${esc(ai.embeddings || '—')}</span></li>
      <li><span class="grow">Deployment profile</span><span class="meta">${esc(health.profile)}</span></li>
      <li><span class="grow">Database</span><span class="meta">${esc(dbInfo.summary || health.dialect || 'postgres')}</span></li>
    </ul></div></section>
    <section class="card"><div class="card-head"><h2>Database</h2><span class="hint">which server this instance is on</span></div><div class="card-body">
      <ul class="list">
        <li><span class="grow">Engine</span><span class="meta">${esc((dbInfo.dialect || 'postgres') === 'mysql' ? 'MySQL / MariaDB' : 'PostgreSQL')}</span></li>
        <li><span class="grow">Host</span><span class="meta mono">${esc(dbInfo.host || 'localhost')}:${esc(dbInfo.port || '')}</span></li>
        <li><span class="grow">Database</span><span class="meta mono">${esc(dbInfo.database || '')}${dbInfo.user ? ' · ' + esc(dbInfo.user) : ''}</span></li>
      </ul>
      <p class="faint" style="font-size:.78rem;margin-top:10px">This is set by <code>DATABASE_URL</code> in <code>apps/api/.env</code> (e.g. <code>mysql://user:pass@localhost:3306/db</code> or <code>postgres://…</code>) — the engine is auto-detected from the URL. If it's unset, the app falls back to the bundled docker Postgres and logs that clearly. Changing the database needs a restart.</p>
    </div></section>`;

  // Notifications is rendered async (it needs its own endpoint), so the section
  // starts as a mount point and fills in below.
  const secNotifications = '<div id="notifyMount">' + loading('Loading notification settings…') + '</div>';

  const bodies = { platforms: secPlatforms, profiles: secProfiles, stylings: secStylings, notifications: secNotifications, ai: secAi, system: secSystem };
  view().innerHTML = head('Settings', 'Everything about how Praxis connects, behaves and looks.') + `
    <div class="set-layout">
      <nav class="set-rail">${SET_SECTIONS.map((s) => `<a href="#/settings/${s.k}" class="${s.k === sec ? 'on' : ''}">${icon(s.icon, 16)} ${esc(s.label)}</a>`).join('')}</nav>
      <div class="set-body">
        <div class="set-sec-head"><h2>${esc(meta.label)}</h2><p>${esc(meta.blurb)}</p></div>
        ${bodies[sec]}
      </div>
    </div>`;

  if (sec === 'notifications') renderNotifications();

  // ── Stylings bindings ──
  const chooser = (id, apply) => {
    const box = $(id); if (!box) return;
    box.querySelectorAll('.choice-opt').forEach((o) => o.onclick = () => {
      box.querySelectorAll('.choice-opt').forEach((x) => x.classList.toggle('on', x === o));
      apply(o.dataset.v);
    });
  };
  chooser('chNav', (v) => { localStorage.setItem('praxis_nav_mode', v); applyPrefs(); toast(`Navigation moved to the ${v === 'top' ? 'top bar' : 'side rail'}`, 'ok'); });
  chooser('chTheme', (v) => { localStorage.setItem('praxis_theme', v); document.documentElement.setAttribute('data-theme', v); toast('Theme updated', 'ok'); });
  chooser('chWidth', (v) => { localStorage.setItem('praxis_width', v); applyPrefs(); toast('Content width updated', 'ok'); });
  chooser('chLang', (v) => { localStorage.setItem('praxis_code_lang', v); toast(`Articles will open in ${v}`, 'ok'); });
  chooser('chIvTarget', (v) => { localStorage.setItem('praxis_iv_target', v); toast(v === 'company' ? 'Interviews will target a company' : 'Interviews will draw from your platforms', 'ok'); });
  // Problem sources: a mode toggle, with per-platform weights revealed only
  // when the user opts into setting their own priorities.
  chooser('chSugMode', async (v) => {
    localStorage.setItem('praxis_suggest_mode', v);
    const w = $('sugWeights'); if (w) w.hidden = v !== 'weighted';
    const r = await put('/api/settings', { suggestMode: v });
    if (r && r.error) return toast(r.error, 'err');
    toast(v === 'equal' ? 'Every connected platform now contributes equally' : 'Using your platform priorities', 'ok');
  });
  view().querySelectorAll('.wt-range').forEach((el) => {
    const paint = () => {
      const lab = view().querySelector(`.wt-val[data-for="${el.dataset.p}"]`);
      if (lab) lab.textContent = Number(el.value) === 0 ? 'off' : '\u00d7' + el.value;
    };
    el.oninput = paint;
    el.onchange = async () => {
      const w = suggestWeights();
      w[el.dataset.p] = Number(el.value);
      localStorage.setItem('praxis_suggest_weights', JSON.stringify(w));
      paint();
      const r = await put('/api/settings', { suggestWeights: w });
      if (r && r.error) toast(r.error, 'err');
    };
  });
  if ($('prefIde')) $('prefIde').onchange = (e) => {
    if (e.target.checked) localStorage.setItem('praxis_ide_editor', '1'); else localStorage.removeItem('praxis_ide_editor');
    toast('Preference saved', 'ok');
  };
  if ($('prefAutoSave')) $('prefAutoSave').onchange = () => { if ($('prefAutoSave').checked) localStorage.setItem('praxis_autosave_hints', '1'); else localStorage.removeItem('praxis_autosave_hints'); toast('Preference saved', 'ok'); };
  if ($('prefLabsStreak')) $('prefLabsStreak').onchange = () => { if ($('prefLabsStreak').checked) localStorage.setItem('praxis_labs_in_streak', '1'); else localStorage.removeItem('praxis_labs_in_streak'); toast('Preference saved — reflected on the dashboard', 'ok'); };
  if ($('prefTagCrosscheck')) $('prefTagCrosscheck').onchange = async (e) => {
    const on = e.target.checked; e.target.disabled = true;
    const r = await put('/api/settings', { llmTagCrosscheck: on });
    e.target.disabled = false;
    if (r.error) { e.target.checked = !on; return toast(r.error, 'err'); }
    toast(on ? 'Tag cross-check on — reconciling tags in the background…' : 'Tag cross-check off', 'ok');
  };
  const featToggle = (id, key, label) => { const el = $(id); if (!el) return; el.onchange = async (e) => { const on = e.target.checked; e.target.disabled = true; const r = await put('/api/settings', { [key]: on }); e.target.disabled = false; if (r.error) { e.target.checked = !on; return toast(r.error, 'err'); } toast(`${label} ${on ? 'enabled' : 'disabled'}`, 'ok'); }; };
  featToggle('prefAskLibrary', 'aiAskLibrary', 'Ask the Library');
  featToggle('prefExplainBack', 'aiExplainBack', 'Explain-Back');
  // Model configuration: show the endpoint field only for endpoint-based
  // providers, and save provider/model/endpoint (applied live by the backend).
  if ($('aiProv')) $('aiProv').onchange = () => {
    const p = $('aiProv').value;
    const w = $('aiEndpointWrap'); if (w) w.style.display = ['ollama', 'openai-compatible'].includes(p) ? '' : 'none';
  };
  if ($('aiSave')) $('aiSave').onclick = async (e) => {
    e.target.disabled = true; const old = e.target.textContent; e.target.innerHTML = '<span class="spinner"></span>';
    const r = await put('/api/settings', {
      aiProvider: $('aiProv').value,
      aiModel: ($('aiModel').value || '').trim(),
      aiEndpoint: ($('aiEndpoint') ? $('aiEndpoint').value : '').trim(),
    });
    e.target.disabled = false; e.target.textContent = old;
    if (r.error) return toast(r.error, 'err');
    toast('Model configuration saved', 'ok');
    vSettings('ai'); // re-read /api/ai/status so "Running now" reflects the change
  };
  const pinfo = plat.info || {};
  const syncForm = () => {
    if (!$('np')) return;
    const meta = pinfo[$('np').value] || { cookie: 'no', handleLabel: 'Handle' };
    $('nhLabel').textContent = meta.handleLabel || 'Handle';
    $('nh').placeholder = (meta.handleLabel || 'username').toLowerCase();
    const hint = $('handleHint'); if (meta.handleHint) { hint.textContent = meta.handleHint; hint.style.display = ''; } else hint.style.display = 'none';
    const need = meta.cookie && meta.cookie !== 'no';
    const login = meta.auth === 'login';
    const fields = meta.cookieFields || null; // e.g. CF: [cf_clearance, JSESSIONID]
    $('cookieWrap').style.display = need ? '' : 'none';
    $('npass').style.display = need && login ? '' : 'none';
    $('ntok2').style.display = $('ntok2Label').style.display = (need && fields && fields.length > 1) ? '' : 'none';
    if (need) {
      if (login) { $('cookieLabel').textContent = `${meta.label || 'Account'} email (optional login)`; $('ntok').placeholder = 'email you log in with'; }
      else if (fields) { $('cookieLabel').textContent = fields[0].label; $('ntok').placeholder = fields[0].placeholder || fields[0].key; if (fields[1]) { $('ntok2Label').textContent = fields[1].label; $('ntok2').placeholder = fields[1].placeholder || fields[1].key; } }
      else { $('cookieLabel').textContent = `Session cookie / token (${meta.cookie})`; $('ntok').placeholder = 'paste session cookie'; }
      $('cookieHelp').textContent = meta.cookieHelp || '';
    }
  };
  if ($('np')) $('np').onchange = syncForm;
  syncForm();
  view().querySelectorAll('.addCookie').forEach((b) => b.onclick = () => {
    $('np').value = b.dataset.p; $('nh').value = b.dataset.h; syncForm();
    const w = $('cookieWrap'); if (w) { w.style.display = ''; }
    $('ntok')?.focus();
    $('ntok')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast(pinfo[b.dataset.p]?.auth === 'login' ? 'Enter your email + password, then Connect' : 'Paste your session cookie, then Connect to import source code', 'ok');
  });
  if ($('addPlat')) $('addPlat').onclick = async () => {
    const platform = $('np').value, handle = $('nh').value.trim();
    const meta = pinfo[platform] || {};
    if (!handle) return toast('Enter a handle', 'err');
    let token = '';
    if ($('cookieWrap').style.display !== 'none') {
      if (meta.auth === 'login') {
        const email = $('ntok').value.trim(), pass = $('npass').value;
        if (email && pass) token = JSON.stringify({ u: email, p: pass });
        else if (email || pass) return toast('Enter both email and password (or leave both blank).', 'err');
      } else if (meta.cookieFields) {
        // Named cookie boxes (e.g. CF cf_clearance + JSESSIONID) → a cookie string + this browser's
        // exact User-Agent (cf_clearance is bound to it), stored as JSON {cookie, ua}.
        const vals = [$('ntok').value.trim(), $('ntok2').value.trim()];
        const parts = meta.cookieFields.map((f, i) => vals[i] ? `${f.key}=${vals[i].replace(/^[^=]*=/, '')}` : '').filter(Boolean);
        if (parts.length) token = JSON.stringify({ cookie: parts.join('; '), ua: navigator.userAgent });
      } else token = $('ntok').value.trim();
    }
    const btn = $('addPlat'), old = btn.textContent; btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
    const r = await post('/api/platforms', { platform, handle, token: token || undefined, authTier: token ? 3 : 1 });
    btn.disabled = false; btn.textContent = old;
    if (r.error) return toast(r.error, 'err'); // e.g. GeeksforGeeks login failed
    toast('Connected — syncing in background…', 'ok');
    // No client-side `max`: the server uses SYNC_COUNT, and the background deep backfill pulls the
    // rest. A hardcoded number here silently overrode the operator's own configured limit — which
    // is how a first sync stopped at 300 rows on an account with far more history.
    await post('/api/sync', {}); vSettings(sec);
  };
  if ($('syncAll')) $('syncAll').onclick = async (e) => { e.target.disabled = true; e.target.innerHTML = '<span class="spinner"></span>'; refreshPlatProgress(); await post('/api/sync', {}); toast('Synced', 'ok'); vSettings(sec); };
  if ($('fetchCode')) $('fetchCode').onclick = async (e) => { e.target.disabled = true; await post('/api/platforms/code-backfill', {}); e.target.disabled = false; toast('Fetching source code in the background…', 'ok'); setTimeout(refreshPlatProgress, 700); };
  refreshPlatProgress(); // reflect any job already running in the background
  view().querySelectorAll('.disc').forEach((b) => b.onclick = async () => { await del('/api/platforms/' + b.dataset.p); toast('Disconnected'); vSettings(sec); });
  if ($('newProf')) $('newProf').onclick = async () => { const name = prompt('New profile name:'); if (!name) return; const r = await post('/api/users', { displayName: name }); if (r.id) { setActiveUser(r.id); renderUserPick(); vSettings(sec); toast('Profile created', 'ok'); } };
  view().querySelectorAll('.swU').forEach((b) => b.onclick = () => { setActiveUser(b.dataset.id); renderUserPick(); toast('Switched'); vSettings(sec); });
  view().querySelectorAll('.delU').forEach((b) => b.onclick = async () => { if (!confirm('Delete this profile and all its data?')) return; await del('/api/users/' + b.dataset.id); if (Number(activeUser()) === Number(b.dataset.id)) setActiveUser(''); renderUserPick(); vSettings(sec); toast('Deleted', 'ok'); });
}

// ── Settings → Notifications ────────────────────────────────────────────────
// Contest reminders were fully built server-side but had no way in: nothing
// could set a chat id, so nothing was ever delivered. This is that way in —
// and because "paste your Telegram chat id" is a genuinely obscure instruction,
// the panel teaches the setup rather than assuming it.
const CHANNEL_INFO = {
  telegram: { icon: 'interview', label: 'Telegram',
    what: 'A message from a bot, in the app you already have open.',
    good: 'Fastest to notice. Best if you keep Telegram on your phone.' },
  push: { icon: 'phone', label: 'Mobile push',
    what: 'A push notification to the Praxis mobile app.',
    good: 'Works without any chat app. Needs the mobile app installed and opened once.' },
  email: { icon: 'resources', label: 'Email',
    what: 'A plain email to the address you set here.',
    good: 'Reliable and archivable, but easy to miss in a busy inbox.' },
  console: { icon: 'terminal', label: 'Server log',
    what: 'Written to the server log only — nothing reaches you.',
    good: 'The always-available fallback so a reminder is never silently dropped.' },
};
const LEAD_CHOICES = [
  [10, '10 min'], [30, '30 min'], [60, '1 hour'], [180, '3 hours'], [1440, '1 day'],
];

async function renderNotifications() {
  const mount = $('notifyMount'); if (!mount) return;
  const d = await api('/api/notify/settings');
  if (d.error) { mount.innerHTML = `<div class="empty">${esc(d.error)}</div>`; return; }
  const st = d.settings || {}, pv = d.providers || {};
  const on = new Set(st.channels || []);
  const leads = new Set(st.leadMinutes || []);

  // Availability is per channel and each unavailable one says WHY, so a dead
  // toggle is never offered without explanation.
  const avail = (k) => k === 'console' ? { ok: true }
    : k === 'telegram' ? (pv.telegram?.configured
        ? (pv.telegram.error ? { ok: false, why: pv.telegram.error } : { ok: true })
        : { ok: false, why: 'No bot token on this server — an admin sets TELEGRAM_BOT_TOKEN.' })
    : k === 'email' ? (pv.email?.configured ? { ok: true } : { ok: false, why: 'No mail server configured — an admin sets SMTP_URL.' })
    : (pv.push?.configured ? { ok: true } : { ok: false, why: 'No push transport enabled on this server.' });

  const chRow = (k) => {
    const i = CHANNEL_INFO[k], a = avail(k);
    return `<div class="nf-ch${a.ok ? '' : ' off'}${on.has(k) ? ' on' : ''}" data-ch="${k}">
      <span class="nf-ic">${icon(i.icon, 17)}</span>
      <span class="nf-txt"><b>${esc(i.label)}</b><span>${esc(i.what)}</span>
        <span class="nf-good">${esc(i.good)}</span>
        ${a.ok ? '' : `<span class="nf-why">${icon('warn', 12)} ${esc(a.why)}</span>`}</span>
      <label class="switch" title="${a.ok ? 'Toggle' : 'Unavailable'}">
        <input type="checkbox" data-chk="${k}"${on.has(k) ? ' checked' : ''}${a.ok ? '' : ' disabled'}>
        <span class="track"></span><span class="thumb"></span></label>
    </div>`;
  };

  mount.innerHTML = `
    <section class="card mb"><div class="card-body">
      <div class="nf-intro">
        <div class="nf-intro-ic">${icon('contests', 22)}</div>
        <div><b>What this does</b>
          <p class="dim">Praxis watches the contest calendars of every platform you have connected. When one you could enter is about to start, it tells you — so a round does not go by because you were heads-down in an editor. You choose the channel and how far ahead.</p></div>
      </div>
    </div></section>

    <section class="card mb"><div class="card-head"><h2>Channels</h2><span class="hint">where a reminder reaches you</span></div>
      <div class="card-body"><div class="nf-chs">${Object.keys(CHANNEL_INFO).map(chRow).join('')}</div></div></section>

    <section class="card mb" id="nfTgCard"><div class="card-head"><h2>${icon('interview', 16)} Telegram setup</h2>
      <span class="hint">${pv.telegram?.botUsername ? '@' + esc(pv.telegram.botUsername) : 'three steps'}</span></div>
      <div class="card-body">
        ${pv.telegram?.configured ? `
          <ol class="nf-steps">
            <li><b>Open Telegram</b> and search for ${pv.telegram.botUsername ? `<code>@${esc(pv.telegram.botUsername)}</code>` : 'your Praxis bot'}.</li>
            <li><b>Send it <code>/start</code></b>. That one message is what lets it reply to you — a bot cannot message you first.</li>
            <li><b>Press Find me</b> below and pick your name. That stores your chat id; you never have to look the number up.</li>
          </ol>
          <div class="row" style="margin-top:12px">
            <button class="btn ghost sm" id="nfDiscover">${icon('search', 14)} Find me</button>
            <input id="nfChat" placeholder="…or paste a chat id" value="${esc(st.telegramChatId || '')}" style="flex:1;min-width:170px;font-family:var(--mono)">
          </div>
          <div id="nfChats" style="margin-top:10px"></div>`
        : `<div class="banner warn" style="align-items:flex-start">${icon('warn', 15)}
            <span style="white-space:normal">This server has no Telegram bot configured, so Telegram reminders cannot be sent by anyone.
            Whoever runs the server creates a bot with <b>@BotFather</b>, then sets <code>TELEGRAM_BOT_TOKEN</code> and restarts.
            The token identifies the <em>bot</em> and is shared by everyone on this instance — it is not a per-person setting, which is why it lives in configuration rather than here.</span></div>`}
      </div></section>

    <section class="card mb"><div class="card-head"><h2>${icon('resources', 16)} Email</h2></div><div class="card-body">
      <div class="field"><label>Send reminders to</label>
        <input id="nfEmail" type="email" placeholder="you@example.com" value="${esc(st.email || '')}"></div>
      ${pv.email?.configured
        ? `<p class="faint" style="font-size:.78rem;margin-top:8px">Sent from <code>${esc(pv.email.from || '')}</code>.</p>`
        : `<p class="faint" style="font-size:.78rem;margin-top:8px">${icon('warn', 12)} No mail server is configured on this instance (<code>SMTP_URL</code>), so email will not send even with an address here.</p>`}
    </div></section>

    <section class="card mb"><div class="card-head"><h2>${icon('phone', 16)} Mobile devices</h2>
      <span class="hint">${pv.push?.devices || 0} registered</span></div><div class="card-body">
      <p class="dim" style="margin-top:0">Install the Praxis mobile app and open it once while signed in — it registers itself here. ${(pv.push?.transports || []).includes('fcm') ? 'Delivered through Firebase.' : 'Delivered through Expo push (no Firebase key configured, which is fine — it still works).'}</p>
      <div id="nfDevices">${loading('Checking devices…')}</div>
    </div></section>

    <section class="card mb"><div class="card-head"><h2>How far ahead</h2><span class="hint">you can pick several</span></div>
      <div class="card-body">
        <p class="dim" style="margin-top:0">A reminder is scheduled at each lead time you pick. Two is usually right: one the day before to clear your evening, one just before it starts.</p>
        <div class="pills" id="nfLeads">${LEAD_CHOICES.map(([m, l]) =>
          `<span class="chip click ${leads.has(m) ? 'on' : ''}" data-lead="${m}">${esc(l)} before</span>`).join('')}</div>
      </div></section>

    <section class="card"><div class="card-body">
      <div class="row"><button class="btn" id="nfSave">${icon('check', 15)} Save</button>
        <button class="btn ghost" id="nfTest">${icon('play', 14)} Send a test</button>
        <span class="faint" style="font-size:.78rem">A test goes out on every channel you have switched on, and reports each one separately.</span></div>
      <div id="nfTestOut" style="margin-top:12px"></div>
    </div></section>`;

  // ── behaviour ──
  const chosen = () => [...mount.querySelectorAll('[data-chk]:checked')].map((c) => c.dataset.chk);
  const chosenLeads = () => [...mount.querySelectorAll('#nfLeads .chip.on')].map((c) => Number(c.dataset.lead));
  mount.querySelectorAll('[data-chk]').forEach((c) => c.onchange = () => {
    c.closest('.nf-ch').classList.toggle('on', c.checked);
  });
  mount.querySelectorAll('#nfLeads .chip').forEach((c) => c.onclick = () => c.classList.toggle('on'));

  if ($('nfDiscover')) $('nfDiscover').onclick = async () => {
    const b = $('nfDiscover'); b.disabled = true; b.innerHTML = '<span class="spinner"></span> looking…';
    const r = await post('/api/notify/telegram/discover', {});
    b.disabled = false; b.innerHTML = icon('search', 14) + ' Find me';
    const out = $('nfChats');
    if (r.error) { out.innerHTML = `<div class="banner warn">${icon('warn', 14)} ${esc(r.error)}</div>`; return; }
    if (r.empty || !(r.chats || []).length) {
      out.innerHTML = `<div class="banner warn" style="white-space:normal">${icon('warn', 14)} ${esc(r.message || 'No messages yet — send /start to the bot first, then try again.')}</div>`;
      return;
    }
    out.innerHTML = `<ul class="list">${r.chats.map((c) => `<li><span class="chip">${esc(c.type || 'chat')}</span>
      <span class="grow"><b>${esc(c.name || c.username || c.id)}</b>${c.lastText ? `<div class="faint" style="font-size:.76rem">“${esc(String(c.lastText).slice(0, 60))}”</div>` : ''}</span>
      <button class="btn sm" data-pick="${esc(c.id)}">Use this</button></li>`).join('')}</ul>`;
    out.querySelectorAll('[data-pick]').forEach((btn) => btn.onclick = () => {
      $('nfChat').value = btn.dataset.pick;
      out.innerHTML = `<div class="banner ok">${icon('check', 14)} Linked — press Save to keep it.</div>`;
    });
  };

  const loadDevices = async () => {
    const el = $('nfDevices'); if (!el) return;
    const r = await api('/api/notify/devices');
    const list = (r && r.devices) || [];
    el.innerHTML = list.length
      ? `<ul class="list">${list.map((v) => `<li><span class="chip">${esc(v.platform || '?')}</span>
          <span class="grow"><b>${esc(v.label || 'Device')}</b><div class="faint mono" style="font-size:.72rem">${esc(v.token)}${v.disabled ? ' · disabled' : ''}</div>
          ${v.lastError ? `<div class="faint" style="font-size:.74rem;color:var(--warn)">${esc(v.lastError)}</div>` : ''}</span>
          <button class="btn danger sm" data-dev="${v.id}">Remove</button></li>`).join('')}</ul>`
      : '<div class="empty">No devices yet — open the mobile app while signed in.</div>';
    el.querySelectorAll('[data-dev]').forEach((b) => b.onclick = async () => {
      await del('/api/notify/devices/' + b.dataset.dev); toast('Device removed', 'ok'); loadDevices();
    });
  };
  loadDevices();

  $('nfSave').onclick = async () => {
    const b = $('nfSave'); b.disabled = true;
    const body = { channels: chosen(), leadMinutes: chosenLeads() };
    if ($('nfChat')) body.telegramChatId = $('nfChat').value.trim();
    if ($('nfEmail')) body.email = $('nfEmail').value.trim();
    const r = await put('/api/notify/settings', body);
    b.disabled = false;
    if (r.error) return toast(r.error, 'err');
    toast('Notification settings saved', 'ok');
  };

  $('nfTest').onclick = async () => {
    const b = $('nfTest'); b.disabled = true; b.innerHTML = '<span class="spinner"></span> sending…';
    const r = await post('/api/notify/test', { channels: chosen() });
    b.disabled = false; b.innerHTML = icon('play', 14) + ' Send a test';
    const out = $('nfTestOut');
    if (r.error) { out.innerHTML = `<div class="banner warn">${esc(r.error)}</div>`; return; }
    // Per-channel, with the reason — the whole point of a test is learning
    // WHICH channel failed and why, not a single ambiguous "sent".
    out.innerHTML = `<ul class="list">${(r.results || []).map((x) => `<li>
      <span class="vd ${x.ok ? 'vd-ok' : 'vd-bad'}">${x.ok ? 'sent' : 'failed'}</span>
      <span class="grow"><b>${esc(CHANNEL_INFO[x.channel]?.label || x.channel)}</b>
        ${x.error ? `<div class="faint" style="font-size:.76rem;white-space:normal">${esc(x.error)}</div>` : ''}</span></li>`).join('')}</ul>`;
  };
}

// ── Coverage + Daily Plan ──
// Small stacked bar + key for a coverage summary {strong,learning,weak,untouched,total}.
function covBar(s) {
  const seg = (n, cls, label) => n ? `<span class="cov-seg ${cls}" style="flex:${n}" title="${n} ${label}"></span>` : '';
  return `<div class="cov-track">${seg(s.strong, 'st', 'strong')}${seg(s.learning, 'le', 'learning')}${seg(s.weak, 'wk', 'weak')}${seg(s.untouched, 'un', 'untouched')}</div>
    <div class="cov-key"><span><i class="st"></i>${s.strong || 0} strong</span><span><i class="le"></i>${s.learning || 0} learning</span><span><i class="wk"></i>${s.weak || 0} weak</span><span><i class="un"></i>${s.untouched || 0} untouched</span></div>`;
}
async function vCoverage() {
  view().innerHTML = loading('Mapping your topic coverage…');
  const [c, tr] = await Promise.all([api('/api/coverage'), api('/api/coverage/transfer')]);
  if (c.error) { view().innerHTML = head('Topic Coverage', '') + `<div class="empty">${esc(c.error)}</div>`; return; }
  const s = c.summary;
  const transfers = (tr && tr.transfers) || [];
  const transferCard = transfers.length ? `<section class="card mb"><div class="card-head"><h2>${icon('network', 16)} Cross-platform practice</h2><span class="hint">transfer a pattern you know to another platform</span></div>
    <div class="card-body"><div class="xfer">${transfers.map((t) => `
      <div class="xfer-row">
        <span class="chip xf-tag">${esc(humanize(t.tag))}</span>
        <span class="xf-side"><span class="xf-lab">you solved</span>${platBadge(t.from.platform)} ${probLink(t.from)}</span>
        <span class="xf-arrow">${icon('arrowRight', 15)}</span>
        <span class="xf-side"><span class="xf-lab">now try</span>${platBadge(t.to.platform)} ${probLink(t.to)}</span>
        <span class="xf-diff">${t.to.rating ? t.to.rating : t.to.difficulty ? esc(humanize(t.to.difficulty)) : ''}</span>
      </div>`).join('')}</div></div></section>` : '';
  view().innerHTML = head('Topic Coverage', 'Every core DSA/CP topic — what you\'ve genuinely solved vs. never touched. Gaps feed your daily plan &amp; suggestions.') + `
    <section class="stats mb">
      <div class="stat g"><div class="v">${s.percent}%</div><div class="l">Curriculum covered</div><div class="sub">${s.strong + s.learning}/${s.total} topics</div></div>
      <div class="stat"><div class="v">${s.strong}</div><div class="l">Strong</div></div>
      <div class="stat w"><div class="v">${s.weak}</div><div class="l">Weak spots</div></div>
      <div class="stat c"><div class="v">${s.untouched}</div><div class="l">Untouched</div></div>
    </section>
    <section class="card mb"><div class="card-body"><div class="cov-mini">${covBar(s)}</div></div></section>
    ${transferCard}
    ${(c.groups || []).map((g) => `<div class="sec-head" style="--dcol:var(--accent)"><span class="di">${icon('layers', 15)}</span> ${esc(g.group)}<span class="ln"></span><span class="ct">${g.topics.filter((t) => t.status !== 'untouched').length}/${g.topics.length}</span></div>
      <div class="cov-grid mb">${g.topics.map((t) => `<button type="button" class="cov-cell ${t.status}" data-topic="${esc(t.slug)}" data-label="${esc(t.label)}" title="${esc(humanize(t.status))} · ${t.solved} solved — click for problems on this topic"><span class="ct-dot"></span><span class="ct-label">${esc(t.label)}</span>${t.solved ? `<span class="ct-n mono">${t.solved}</span>` : ''}</button>`).join('')}</div>`).join('')}
    <p class="faint" style="font-size:.76rem;margin-top:8px">Coverage is computed from the topic tags of problems you've solved — richest for Codeforces (which tags every problem). LeetCode/AtCoder don't expose tags on submissions, so a LeetCode-heavy history can under-report until the AI Mentor enriches those problems.</p>
    <div id="covDrill"></div>`;
  animateStats();
  // A coverage map you can only look at is a poster. Clicking a topic opens
  // what to actually do about it — the lesson that teaches it and problems to
  // attempt — without leaving the page.
  view().querySelectorAll('.cov-cell').forEach((cell) => cell.onclick = async () => {
    const slug = cell.dataset.topic, label = cell.dataset.label;
    view().querySelectorAll('.cov-cell').forEach((x) => x.classList.toggle('open', x === cell));
    const mount = $('covDrill');
    mount.innerHTML = `<section class="card mb" id="covCard"><div class="card-head"><h2>${icon('target', 16)} ${esc(label)}</h2><span class="hint">what to do about it</span></div><div class="card-body">${loading('finding problems and lessons…')}</div></section>`;
    mount.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const [sugg, tracksList] = await Promise.all([suggestionsAcrossPlatforms(12), allTracks()]);
    const body = $('covCard') && $('covCard').querySelector('.card-body'); if (!body) return;
    const words = String(label).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
    const hits = (sugg.picks || []).filter((p) =>
      (p.tags || []).some((tg) => String(tg).toLowerCase().includes(slug) || slug.includes(String(tg).toLowerCase()))
      || words.some((w) => String(p.name || '').toLowerCase().includes(w)));
    const picks = (hits.length ? hits : (sugg.picks || [])).slice(0, 6);
    const track = tracksList.find((t) => t.domain === 'dsa') || tracksList[0];
    body.innerHTML = `
      ${track ? `<a class="fstep" href="#/learn/${esc(track.slug)}" style="margin-bottom:12px">
        <span class="fs-n">${icon('book', 13)}</span><span class="fs-b"><b>Read the theory</b><span>${esc(track.title)}</span></span>${icon('arrowRight', 15)}</a>` : ''}
      ${picks.length ? `<div class="sec-head" style="margin:6px 2px 8px"><span class="di">${icon('code', 14)}</span> Problems to attempt<span class="ln"></span><span class="ct">across ${sugg.used.length} platform${sugg.used.length > 1 ? 's' : ''}</span></div>
        <ul class="list">${picks.map((p) => `<li><span class="diff dim">${p.rating != null ? p.rating : esc(humanize(p.difficulty || ''))}</span>${platBadge(p.platform)}<span class="grow">${probLink(p)}</span><a class="hintlink" href="#/mentor/${esc(p.platform)}/${encodeURIComponent(p.id || '')}">${icon('bulb', 13)} hint</a></li>`).join('')}</ul>`
        : '<div class="empty">No matching problems right now — connect a platform or sync.</div>'}
      ${sugg.failed.length ? `<div class="prog-note">${icon('warn', 12)} Could not reach ${esc(sugg.failed.join(', '))} just now, so nothing from ${sugg.failed.length > 1 ? 'those sites' : 'that site'} is listed.</div>` : ''}
      <div class="row" style="margin-top:14px"><a class="btn ghost sm" href="#/practice?domain=dsa">${icon('practice', 14)} Drill this in a practice set</a></div>`;
  });
}

// ── Roadmap (month → week → day hierarchy, all visible) ──
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function monthLabel(period) { const [y, m] = String(period).split('-').map(Number); return `${MONTH_NAMES[(m || 1) - 1]} ${y}`; }
// Which ISO week a date belongs to, so a calendar day can be tied to its plan.
function isoWeekOf(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  const day = (d.getUTCDay() + 6) % 7;               // Mon = 0
  d.setUTCDate(d.getUTCDate() - day + 3);            // nearest Thursday
  const year = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((d - jan4) / 864e5 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}
// A strip of the last N days, each showing what actually happened. This is what
// makes the roadmap a record rather than a forecast — you can open any past day.
async function renderDayStrip(mountId, days = 21) {
  const mount = $(mountId); if (!mount) return;
  const today = new Date().toISOString().slice(0, 10);
  const dates = []; for (let i = days - 1; i >= 0; i--) dates.push(shiftDate(today, -i));
  const results = await Promise.all(dates.map((d) => api('/api/roadmap/day/' + d)));
  mount.innerHTML = dates.map((d, i) => {
    const t = (results[i] && results[i].totals) || {};
    const solved = t.solved || 0;
    // Absolute intensity (same scale as the activity heatmap) — a relative scale
    // would paint a one-solve day the same green as a ten-solve day.
    const lvl = heatLevel(solved);
    const wd = new Date(d + 'T00:00:00Z').toLocaleDateString(undefined, { weekday: 'narrow' });
    return `<a class="day-cell l${lvl}${d === today ? ' today' : ''}" href="#/plan/${d}"
      title="${d} — ${solved} solved, ${t.submissions || 0} submissions${t.lessons ? `, ${t.lessons} lessons` : ''}">
      <span class="dc-d">${wd}</span><span class="dc-n">${solved || ''}</span></a>`;
  }).join('');
}
async function vRoadmap(period) {
  view().innerHTML = loading('Building your roadmap…');
  const [r, pm, hist] = await Promise.all([
    api('/api/roadmap' + (period ? '?period=' + encodeURIComponent(period) : '')),
    api('/api/roadmap/postmortem'),
    api('/api/roadmap/history'),
  ]);
  if (r.error) { view().innerHTML = head('Roadmap', '') + `<div class="empty">${esc(r.error)}</div>`; return; }
  if (r.exists === false) {
    view().innerHTML = head('Roadmap', '') + `<div class="empty">No plan was recorded for ${esc(period || 'that period')}.</div>
      <div class="row" style="justify-content:center"><a class="btn ghost" href="#/roadmap">Back to the current month</a></div>`;
    return;
  }
  const m = r.month, g = m.goal || {};
  const isArchive = !!period && period !== (hist.currentMonth || '');
  const nowWeek = hist.currentWeek || r.activeWeekKey;
  // A week is past/current/upcoming — a plan you can't tell the state of is just a poster.
  const weekCard = (w) => {
    const active = w.period === r.activeWeekKey;
    const state = w.period < nowWeek ? 'past' : active ? 'active' : 'ahead';
    return `
    <div class="week-card ${state}">
      <div class="week-head"><span class="mono faint">${esc(w.period)}</span>
        <span class="badge ${state === 'past' ? '' : state === 'active' ? 'easy' : 'medium'}">${state === 'past' ? 'done' : state === 'active' ? 'this week' : 'ahead'}</span></div>
      <h3>${esc(w.theme)}</h3>
      <div class="pills" style="margin:7px 0">${(w.topics || []).map((t) => `<span class="chip">${esc(t.label)}</span>`).join('') || '<span class="faint mono" style="font-size:.74rem">consolidation</span>'}</div>
      <div class="week-foot"><span class="mono faint" style="font-size:.72rem">target ${w.targetSolves} solves</span>
        ${active ? '<a class="btn ghost sm" href="#/plan">Today\'s track</a>' : `<a class="wk-open" href="#/roadmap/week/${esc(w.period)}?period=${esc(m.period)}">review ${icon('arrowRight', 12)}</a>`}</div>
      ${active && (r.activeWeek.contests || []).length ? `<div class="faint" style="font-size:.75rem;margin-top:7px">${icon('contests', 12)} ${r.activeWeek.contests.map((c) => esc(c.name)).join(', ')}</div>` : ''}
    </div>`;
  };
  view().innerHTML = head(isArchive ? monthLabel(m.period) : 'Roadmap',
    isArchive ? 'An archived plan — shown exactly as it was written at the time.'
      : 'Your month → week → day plan. The weekly theme drives today\'s track; every past day stays open so you can see what actually happened.',
    `${(hist.months || []).length > 1 || isArchive ? `<select id="rmPeriod" style="width:auto">${(hist.months || []).map((mo) => `<option value="${esc(mo.period)}"${mo.period === m.period ? ' selected' : ''}>${esc(monthLabel(mo.period))}</option>`).join('')}</select>` : ''}
     ${isArchive ? '<a class="btn ghost sm" href="#/roadmap">Current month</a>' : `<button class="btn ghost sm" id="rmRegen">${icon('refresh', 14)} Regenerate</button>`}`) +
    roadmapTabs('dsa') + `
    <section class="card mb focus-card"><div class="card-body focus-body">
      <div class="focus-glyph">${icon('roadmap', 24)}</div>
      <div class="focus-txt"><div class="kicker">${esc(monthLabel(m.period))} · monthly goal</div>
        <h2>Coverage ${g.fromCoverage ?? 0}% → ${g.targetCoverage ?? 0}%</h2>
        <p class="dim">${esc(g.note || '')}${g.targetSolves ? ` Target: ~${g.targetSolves} solves this month.` : ''}</p>
        ${m.coachNote ? `<p style="margin-top:8px;color:var(--violet)">“${esc(m.coachNote)}”</p>` : ''}</div>
    </div></section>
    <div class="mb"><div class="cov-mini">${covBar(m.coverage || {})}</div></div>
    ${!isArchive ? `<section class="card mb"><div class="card-head"><h2>${icon('calendar', 16)} The last three weeks</h2><span class="hint">click any day to see what you actually did</span></div>
      <div class="card-body"><div class="day-strip" id="dayStrip">${loading('reading your history…')}</div></div></section>` : ''}
    <h2 style="margin:20px 2px 4px;font-size:1.08rem">Week by week <span class="faint mono" style="font-size:.78rem;font-weight:400">${(m.weeks || []).length} weeks · today derives from the active one</span></h2>
    <div class="weeks-grid mb">${(m.weeks || []).map(weekCard).join('')}</div>
    ${pm && pm.hasContest ? (() => { const st = pm.stats || {}; const tc = { up: 'var(--good)', down: 'var(--crit)', flat: 'var(--dim)' }[st.trend] || 'var(--dim)'; const ta = { up: '↗ improving', down: '↘ sliding', flat: '→ steady' }[st.trend] || ''; return `<section class="card"><div class="card-head"><h2>↩ Contest post-mortem</h2><span class="row"><span class="badge" style="color:${tc};border-color:color-mix(in srgb,${tc} 45%,transparent)">${ta}</span><span class="hint">${esc(pm.summary || '')}</span></span></div><div class="card-body">
      <section class="stats mb">
        <div class="stat"><div class="v">${st.currentRating ?? '—'}</div><div class="l">Rating</div><div class="sub">${st.netChange != null ? (st.netChange >= 0 ? '+' : '') + st.netChange + ' over ' + st.count : ''}</div></div>
        <div class="stat g"><div class="v">${st.gains ?? 0}</div><div class="l">Rounds up</div></div>
        <div class="stat w"><div class="v">${st.drops ?? 0}</div><div class="l">Rounds down</div></div>
        <div class="stat c"><div class="v">${st.avgDelta >= 0 ? '+' : ''}${st.avgDelta ?? 0}</div><div class="l">Avg delta</div><div class="sub">volatility ${st.volatility ?? 0}</div></div>
      </section>
      ${pm.note ? `<p style="color:var(--violet);margin:0 0 10px">“${esc(pm.note)}”</p>` : ''}
      <ul class="list">${(pm.list || []).map((c) => `<li>${platBadge(c.platform)}<span class="grow">${esc(c.name)}${pm.best && c.name === pm.best.name ? ' <span class="badge easy">best</span>' : ''}${pm.worst && c.name === pm.worst.name && pm.worst.delta < 0 ? ' <span class="badge hard">worst</span>' : ''}</span>${c.delta != null ? `<span class="mono" style="color:${c.delta >= 0 ? 'var(--good)' : 'var(--crit)'}">${c.delta >= 0 ? '+' : ''}${c.delta}</span>` : ''}<span class="meta">${c.rating ?? ''} · ${relPast(c.at)}</span></li>`).join('')}</ul>
      ${(pm.suggest || []).length ? `<div class="pills" style="margin-top:12px"><span class="faint mono" style="font-size:.74rem;align-self:center">next focus:</span>${pm.suggest.map((s) => `<span class="chip">${esc(s.label)}${s.status === 'untouched' ? ' ·new' : ''}</span>`).join('')}</div>` : ''}
    </div></section>`; })() : ''}`;
  if ($('rmRegen')) $('rmRegen').onclick = async () => { $('rmRegen').disabled = true; $('rmRegen').innerHTML = '<span class="spinner"></span>'; await post('/api/roadmap/regenerate'); toast('Roadmap regenerated', 'ok'); vRoadmap(); };
  if ($('rmPeriod')) $('rmPeriod').onchange = () => { location.hash = '#/roadmap/' + $('rmPeriod').value; };
  if ($('dayStrip')) renderDayStrip('dayStrip', 21);
}

// A past week, reviewed: the plan that was set, next to what actually landed.
async function vRoadmapWeek(weekKey, fromMonth) {
  view().innerHTML = loading('Loading that week…');
  // Ask for the month that owns this week — /api/roadmap with no period always returns the
  // current one, so reviewing an archived week found nothing. A week spans at most two months
  // and the server files it under EVERY month it touches (weeksOfMonth walks each day), so the
  // month of its Monday alone is not enough: the first week of a month usually starts in the
  // previous one, which often has no plan at all. Try both, nearest-owner first.
  //
  // `fromMonth` (?period= on the link) is tried FIRST when present, because buildMonth re-slices
  // the topic pool per month: a week that straddles M-1/M is filed under both with a different
  // theme and target in each. Resolving by date alone could therefore open the same week card the
  // user clicked and show them a different plan than the one on it.
  const weekMonday = (() => {
    const [y, wn] = String(weekKey).split('-W').map(Number);
    if (!y || !wn) return null;
    const jan4 = new Date(Date.UTC(y, 0, 4));
    const d = new Date(jan4); d.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (wn - 1) * 7);
    return d;
  })();
  const mkOf = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const candidates = [];
  if (fromMonth && /^\d{4}-\d{2}$/.test(fromMonth)) candidates.push(fromMonth);
  if (weekMonday) {
    const sun = new Date(weekMonday); sun.setUTCDate(weekMonday.getUTCDate() + 6);
    for (const mk of [mkOf(weekMonday), mkOf(sun)]) if (!candidates.includes(mk)) candidates.push(mk);
  }
  let r = null, wk = null;
  for (const mk of candidates.length ? candidates : ['']) {
    const got = await api('/api/roadmap' + (mk ? '?period=' + encodeURIComponent(mk) : ''));
    const found = ((got.month || {}).weeks || []).find((w) => w.period === weekKey);
    if (found) { r = got; wk = found; break; }
    if (!r) r = got;
  }
  if (!wk) { view().innerHTML = head('Week', '') + `<div class="empty">No plan recorded for ${esc(weekKey)}.</div>`; return; }
  // ISO week → its seven dates, so we can ask what happened on each.
  const [y, wnum] = weekKey.split('-W').map(Number);
  const jan4 = new Date(Date.UTC(y, 0, 4));
  const mon = new Date(jan4); mon.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (wnum - 1) * 7);
  const dates = Array.from({ length: 7 }, (_, i) => shiftDate(mon.toISOString().slice(0, 10), i));
  const days = await Promise.all(dates.map((d) => api('/api/roadmap/day/' + d)));
  const totSolved = days.reduce((s, d) => s + ((d.totals || {}).solved || 0), 0);
  const totSubs = days.reduce((s, d) => s + ((d.totals || {}).submissions || 0), 0);
  const pct = wk.targetSolves ? Math.min(100, Math.round(totSolved / wk.targetSolves * 100)) : 0;
  view().innerHTML = subbar({ back: '#/roadmap', backLabel: 'Roadmap', title: `${weekKey} · ${wk.theme}` }) +
    head(esc(wk.theme), `Week ${esc(weekKey)} — the plan, and what actually landed.`) + `
    <section class="stats mb">
      <div class="stat g"><div class="v">${totSolved}</div><div class="l">Solved</div><div class="sub">target ${wk.targetSolves}</div></div>
      <div class="stat"><div class="v">${totSubs}</div><div class="l">Submissions</div></div>
      <div class="stat c"><div class="v">${days.filter((d) => !d.isEmpty).length}</div><div class="l">Active days</div><div class="sub">of 7</div></div>
      <div class="stat w"><div class="v">${pct}%</div><div class="l">Of target</div></div>
    </section>
    <section class="card mb"><div class="card-head"><h2>Planned focus</h2></div><div class="card-body">
      <div class="pills">${(wk.topics || []).map((t) => `<span class="chip">${esc(t.label)}</span>`).join('') || '<span class="faint">Consolidation week — no new topics.</span>'}</div></div></section>
    <section class="card"><div class="card-head"><h2>Day by day</h2><span class="hint">what you actually did</span></div>
      <div class="card-body" style="padding:6px 18px"><ul class="list">${dates.map((d, i) => {
        const t = days[i].totals || {};
        const empty = days[i].isEmpty;
        return `<li style="align-items:flex-start">
          <span class="mono faint" style="min-width:92px">${shortDate(d)}</span>
          <span class="grow" style="white-space:normal">${empty ? '<span class="faint">Nothing recorded.</span>'
            : `<b>${t.solved || 0} solved</b> · ${t.submissions || 0} submissions${t.lessons ? ` · ${t.lessons} lessons` : ''}${t.labs ? ` · ${t.labs} labs` : ''}
               ${(days[i].topics || []).length ? `<div class="pills" style="margin-top:5px">${days[i].topics.slice(0, 6).map((tp) => `<span class="chip">${esc(humanize(tp.label || tp))}</span>`).join('')}</div>` : ''}`}</span>
          <a class="btn ghost sm" href="#/plan/${d}">open</a></li>`;
      }).join('')}</ul></div></section>`;
  bindSubbar();
}

// ── Skill roadmaps: every domain, month → week → day ─────────────────────────
// The DSA tab is the coverage-driven plan above; these are curriculum-driven
// roadmaps for every other skill (OS, DBMS, networks, security, languages, …).
// One hub, one drill-down per domain — the same three-level shape, no clutter.
const roadmapTabs = (active) => `<div class="rm-tabs">
  <a href="#/roadmap" class="${active === 'dsa' ? 'on' : ''}">DSA & CP</a>
  <a href="#/roadmap/skills" class="${active === 'skills' ? 'on' : ''}">All skills</a></div>`;

function bindSkillFocus(rerender) {
  view().querySelectorAll('[data-focus]').forEach((b) => b.onclick = async (e) => {
    e.preventDefault(); e.stopPropagation();
    const on = !b.classList.contains('on');
    b.disabled = true;
    const r = await post('/api/skillmap/' + encodeURIComponent(b.dataset.focus) + '/focus', { focused: on });
    if (r.error) { b.disabled = false; toast(r.error, 'err'); return; }
    toast(on ? 'On your daily plan — lessons will appear each day' : 'Removed from your daily plan', 'ok');
    rerender();
  });
}

function skillCardHtml(d) {
  const m = dmeta(d.domain);
  const next = (d.next || [])[0];
  const t = d.tracks || [];
  return `<a class="sk-card${d.focused ? ' focused' : ''}" style="--dcol:${m.color}" href="#/roadmap/skill/${esc(d.domain)}">
    <div class="sk-head"><span class="di">${icon(m.icon, 18)}</span><b>${esc(m.label)}</b>
      <button class="sk-star${d.focused ? ' on' : ''}" data-focus="${esc(d.domain)}" title="${d.focused ? 'On your daily plan — click to remove' : 'Focus this skill: its next lessons join your daily plan'}">${icon('target', 15)}</button></div>
    <div class="pbar"><i style="width:${d.lessons.percent}%"></i></div>
    <div class="sk-meta mono">${d.lessons.done}/${d.lessons.total} lessons · ${d.lessons.percent}% · ${t.length} track${t.length === 1 ? '' : 's'}</div>
    <div class="pills sk-pills">
      ${d.quizzes && d.quizzes.total ? `<span class="chip">${d.quizzes.taken}/${d.quizzes.total} quizzes</span>` : ''}
      ${d.practice && d.practice.questions ? `<span class="chip">${d.practice.questions} practice Qs</span>` : ''}
      ${d.exercises && d.exercises.total ? `<span class="chip">${d.exercises.passed}/${d.exercises.total} judged</span>` : ''}
      ${d.labs ? `<span class="chip">${d.labs.solved}/${d.labs.total} labs</span>` : ''}
    </div>
    <div class="sk-next faint">${next ? `next: ${esc(next.title)}` : 'curriculum complete ✓'}</div>
    <div class="week-foot"><span class="mono faint" style="font-size:.72rem">${d.focused ? `pace ${d.pace}/day${d.projected ? ' · done ' + esc(d.projected.date) : ''}` : ''}</span>
      <span class="wk-open">roadmap ${icon('arrowRight', 12)}</span></div>
  </a>`;
}

async function vSkillHub() {
  view().innerHTML = loading('Mapping every skill…');
  const r = await api('/api/skillmap');
  if (r.error) { view().innerHTML = head('Skill Roadmaps', '') + `<div class="empty">${esc(r.error)}</div>`; return; }
  const doms = r.domains || [];
  const focused = doms.filter((d) => d.focused), rest = doms.filter((d) => !d.focused);
  const tot = r.totals || { lessons: { done: 0, total: 0 } };
  view().innerHTML = head('Skill Roadmaps',
    'Every domain, the same month → week → day treatment the DSA plan gets. Focus a skill and its next lessons ride along on your daily plan.',
    `<span class="chip">${tot.lessons.done}/${tot.lessons.total} lessons platform-wide</span>`) +
    roadmapTabs('skills') + `
    ${focused.length ? `<h2 class="sk-sec">Active roadmaps <span>feeding your daily plan</span></h2>
       <div class="sk-grid mb">${focused.map(skillCardHtml).join('')}</div>` : `
       <section class="card mb"><div class="card-body" style="display:flex;gap:12px;align-items:center">
         <span style="color:var(--accent);display:flex">${icon('target', 22)}</span>
         <p class="dim" style="margin:0">No skill is focused yet. Hit the ${icon('target', 12)} on any card and that skill's next lessons appear on your <a href="#/plan">daily plan</a> at your chosen pace — the roadmap then tracks a projected finish date.</p>
       </div></section>`}
    <h2 class="sk-sec">All domains <span>${rest.length} more</span></h2>
    <div class="sk-grid">${rest.map(skillCardHtml).join('')}</div>`;
  bindSkillFocus(() => vSkillHub());
}

// One domain in full: where you are, this week's slice, monthly milestones, the
// stage-by-stage curriculum, and every practical surface the domain has.
async function vSkillRoadmap(domain) {
  view().innerHTML = loading('Charting the roadmap…');
  const r = await api('/api/skillmap/' + encodeURIComponent(domain || ''));
  if (r.error) {
    view().innerHTML = head('Skill Roadmap', '') + `<div class="empty">${esc(r.error)}</div>
      <div class="row" style="justify-content:center"><a class="btn ghost" href="#/roadmap/skills">All skills</a></div>`;
    return;
  }
  const m = dmeta(r.domain);
  const pos = r.position;
  const stages = r.stages || [];
  const firstOpen = pos ? pos.stage : null;
  const prac = r.practical || {};
  const langsChips = (prac.exercises || []).map((x) => `<a class="chip" href="#/code" title="Judged ${esc(x.language)} exercises in the Code Lab">${esc(x.language)} ${x.passed}/${x.total}</a>`).join('');
  const paceSel = `<select id="skPace" style="width:auto" title="Lessons per day this roadmap plans for">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}"${n === r.pace ? ' selected' : ''}>${n}/day</option>`).join('')}</select>`;

  // 28-day activity strip (lessons completed per day in THIS domain).
  const days = Array.from({ length: 28 }, (_, i) => shiftDate(new Date().toISOString().slice(0, 10), i - 27));
  const maxAct = Math.max(1, ...days.map((d) => (r.activity || {})[d] || 0));
  const actStrip = days.map((d) => {
    const n = (r.activity || {})[d] || 0;
    return `<i title="${esc(shortDate(d))}: ${n} lesson${n === 1 ? '' : 's'}" style="height:${n ? Math.max(18, Math.round(n / maxAct * 100)) : 6}%;${n ? 'background:var(--dcol)' : ''}"></i>`;
  }).join('');

  const stageHtml = (st, i) => `
    <details class="stage" style="--dcol:${m.color}"${st.slug === firstOpen ? ' open' : ''}>
      <summary><span class="st-n mono">${String(i + 1).padStart(2, '0')}</span><span class="st-t">${esc(st.title)}</span>
        <div class="pbar"><i style="width:${st.percent}%"></i></div>
        <span class="st-c mono">${st.done}/${st.total}</span></summary>
      <div class="st-body">
        ${st.summary ? `<p class="faint" style="font-size:.8rem;margin:9px 0 3px">${esc(st.summary)}</p>` : ''}
        <ul class="list">${(st.lessons || []).map((l) => `<li>
          <span class="${l.completed ? 'sk-done' : 'sk-todo'}">${icon(l.completed ? 'check' : 'dot', 14)}</span>
          <span class="grow"><a href="#/lesson/${l.id}">${esc(l.title)}</a></span>
          ${l.completed && l.completedAt ? `<span class="meta">${esc(relPast(l.completedAt))}</span>` : ''}</li>`).join('')}</ul>
        ${(st.quizzes || []).length ? `<div class="pills" style="margin:8px 0 4px">${st.quizzes.map((q) => `<a class="chip" href="#/learn/${esc(st.slug)}" title="Open the track to take this quiz">${icon('practice', 11)} ${esc(q.title)}${q.best != null ? ` · best ${q.best}%` : ''}</a>`).join('')}</div>` : ''}
      </div>
    </details>`;

  view().innerHTML = subbar({ back: '#/roadmap/skills', backLabel: 'All skills', title: m.label }) +
    head(m.label, `The full ${esc(m.label)} path — ${stages.length} stage${stages.length === 1 ? '' : 's'}, ${r.lessons.total} lessons, with the practical work attached to each.`,
      `<button class="sk-star lg${r.focused ? ' on' : ''}" data-focus="${esc(r.domain)}" style="--dcol:${m.color}" title="${r.focused ? 'On your daily plan — click to remove' : 'Focus: put this roadmap on your daily plan'}">${icon('target', 15)} ${r.focused ? 'Focused' : 'Focus'}</button>
       ${r.focused ? paceSel : ''}`) + `
    <section class="card mb focus-card" style="--dcol:${m.color}"><div class="card-body focus-body">
      <div class="focus-glyph" style="color:${m.color}">${icon(m.icon, 24)}</div>
      <div class="focus-txt">
        <div class="kicker">you are here</div>
        <h2>${r.lessons.percent}% — ${r.lessons.done} of ${r.lessons.total} lessons</h2>
        ${pos ? `<p class="dim">Up next: <a href="#/lesson/${pos.lesson.id}"><b>${esc(pos.lesson.title)}</b></a> in ${esc(pos.stageTitle)} (stage ${pos.stageIndex + 1} of ${stages.length}).</p>` : '<p class="dim">Every lesson in this domain is complete — keep it warm with the quizzes and practice below.</p>'}
        ${r.projected ? `<p class="faint" style="font-size:.8rem;margin-top:6px">At ${r.pace} lesson${r.pace === 1 ? '' : 's'}/day you finish the whole path in ~${r.projected.days} days (${esc(r.projected.date)}).</p>` : ''}
      </div>
      ${pos ? `<a class="btn" href="#/lesson/${pos.lesson.id}">Continue ${icon('arrowRight', 14)}</a>` : ''}
    </div></section>

    <div class="sk-cols mb">
      <section class="card"><div class="card-head"><h2>${icon('calendar', 16)} This week</h2><span class="hint">next ${r.week.target} at your pace</span></div>
        <div class="card-body" style="padding:6px 18px">${(r.week.upcoming || []).length ? `<ul class="list">${r.week.upcoming.slice(0, 7).map((u) => `<li>
          <span class="grow"><a href="#/lesson/${u.id}">${esc(u.title)}</a></span><span class="meta">${esc(u.track)}</span></li>`).join('')}</ul>
          ${r.week.upcoming.length > 7 ? `<p class="faint" style="font-size:.75rem;margin:6px 2px">+ ${r.week.upcoming.length - 7} more to stay on pace this week.</p>` : ''}` : '<div class="empty">Nothing left — the path is complete.</div>'}</div></section>
      <section class="card"><div class="card-head"><h2>${icon('flag', 16)} This month</h2><span class="hint">milestones at ${r.pace}/day</span></div>
        <div class="card-body" style="padding:6px 18px">${(r.month.milestones || []).length ? `<ul class="list">${r.month.milestones.map((ms) => `<li>
          <span class="grow">finish <b>${esc(ms.track)}</b></span><span class="meta">${ms.remaining} left · by ${esc(ms.finishBy)}</span></li>`).join('')}</ul>` : '<div class="empty">No milestones — everything is done.</div>'}
        <div class="sk-act" style="--dcol:${m.color};margin:10px 2px 6px">${actStrip}</div>
        <p class="faint" style="font-size:.72rem;margin:0 2px 6px">lessons completed · last 28 days</p></div></section>
    </div>

    <h2 class="sk-sec">Stage by stage <span>${stages.length} stages — open one to see its lessons</span></h2>
    ${stages.map(stageHtml).join('')}

    <h2 class="sk-sec">Practice it for real <span>the hands-on layer</span></h2>
    <div class="sk-cols mb">
      <section class="card"><div class="card-head"><h2>${icon('practice', 16)} Drills & quizzes</h2></div>
        <div class="card-body">
          ${(prac.practiceBanks || []).length ? `<p class="dim" style="margin-top:0">Timed MCQ sets: ${prac.practiceBanks.map((b) => `${b.count} ${esc(humanize(b.difficulty))}`).join(' · ')}.</p>
            <a class="btn ghost" href="#/practice?domain=${esc(r.domain)}">Start a practice set ${icon('arrowRight', 14)}</a>` : '<p class="dim" style="margin-top:0">No question bank for this domain yet — generate one in the AI Studio.</p>'}
          ${(prac.quizzes || []).length ? `<p class="faint" style="font-size:.78rem;margin:12px 0 0">${prac.quizzes.filter((q) => q.attempts > 0).length}/${prac.quizzes.length} track quizzes attempted.</p>` : ''}
        </div></section>
      <section class="card"><div class="card-head"><h2>${icon('code', 16)} Build & break</h2></div>
        <div class="card-body">
          ${langsChips ? `<p class="dim" style="margin-top:0">Judged coding exercises for this domain:</p><div class="pills">${langsChips}</div>` : ''}
          ${(prac.labs || []).length ? `<p class="dim" style="margin-top:${langsChips ? '12px' : '0'}">Hands-on labs: ${prac.labs.map((l) => `${esc(humanize(l.category))} ${l.solved}/${l.total}`).join(' · ')}.</p><a class="btn ghost" href="#/cyber">Open the Cyber Range ${icon('arrowRight', 14)}</a>` : ''}
          ${!langsChips && !(prac.labs || []).length ? '<p class="dim" style="margin-top:0">This domain is theory-first — its practical work lives in the quizzes and practice sets.</p>' : ''}
        </div></section>
    </div>`;
  bindSubbar();
  bindSkillFocus(() => vSkillRoadmap(domain));
  if ($('skPace')) $('skPace').onchange = async () => {
    const r2 = await post('/api/skillmap/' + encodeURIComponent(domain) + '/focus', { focused: true, pace: Number($('skPace').value) });
    if (r2.error) { toast(r2.error, 'err'); return; }
    toast('Pace updated', 'ok'); vSkillRoadmap(domain);
  };
}

// A plan checkbox. Ticks live on the server keyed by a stable, content-derived
// item key, so they survive a device change and no longer break when the list
// reorders. An item the tracker can *see* you completed shows as auto-done.
function planChk(item) {
  const on = !!item.done, auto = !!item.autoDone;
  return `<span class="pchk${on ? ' on' : ''}${auto ? ' auto' : ''}" data-chk="${esc(item.key)}" role="checkbox"
    aria-checked="${on}" tabindex="0" title="${auto ? 'Marked automatically — we saw you solve this' : 'Mark done'}">${on ? icon('check', 13) : ''}</span>`;
}
const shortDate = (iso) => new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const shiftDate = (iso, days) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

async function vPlan(dateArg) {
  view().innerHTML = loading('Building your plan…');
  const p = await api('/api/plan' + (dateArg ? '?date=' + encodeURIComponent(dateArg) : ''));
  if (p.error) { view().innerHTML = head('Daily Plan', '') + `<div class="empty">${esc(p.error)}</div>`; return; }
  const D = p.date, past = p.isToday === false;
  // A past day with no slate on record was never planned — say that, rather than dressing
  // today's live suggestions up as that day's history. Anything derived from TODAY's state
  // (focus, decay, drill) is meaningless for such a day and is left out entirely.
  const unrecorded = past && p.recorded === false;
  const solve = p.solve || [], revise = p.revise || [], read = p.read || [];
  const todayIso = new Date().toISOString().slice(0, 10);

  // The focus topic is only useful if it tells you what to DO with it. Chain it:
  // read the concept → solve a concrete problem → and only then unlock a hint.
  const firstSolve = solve[0];
  const focusChain = p.focus ? `
    <div class="focus-steps">
      <a class="fstep" href="#/learn/${esc((p.learnTrack || {}).slug || 'dsa-foundations')}">
        <span class="fs-n">1</span><span class="fs-b"><b>Learn it</b><span>${esc(p.focus.label)} in ${esc((p.learnTrack || {}).title || 'the DSA track')}</span></span>${icon('arrowRight', 15)}</a>
      ${firstSolve ? `<a class="fstep" href="${esc(firstSolve.url)}" target="_blank" rel="noopener">
        <span class="fs-n">2</span><span class="fs-b"><b>Solve it yourself</b><span>${esc(firstSolve.name)}</span></span>${icon('external', 15)}</a>` : ''}
      ${firstSolve ? `<a class="fstep muted" href="#/mentor/${esc(firstSolve.platform)}/${encodeURIComponent(firstSolve.id)}">
        <span class="fs-n">3</span><span class="fs-b"><b>Stuck? Then take a hint</b><span>Graded nudges — only after a real attempt</span></span>${icon('bulb', 15)}</a>` : ''}
    </div>` : '';

  // "You haven't touched X in a while and it's slipping" — the signal the plan
  // was missing. Sourced from real per-topic recency, not a guess.
  // The server pads this list with still-fresh topics when nothing is actually
  // decaying — showing those under "Slipping away" contradicts their own badge.
  const decaying = (p.decay || []).filter((d) => d.verdict !== 'fresh');
  const decayCard = decaying.length ? `
    <section class="card decay-card"><div class="card-head"><h2>${icon('trending', 16)} Slipping away</h2><span class="hint">topics going cold</span></div>
      <div class="card-body"><ul class="list">${decaying.map((d) => `<li>
        <span class="badge ${d.verdict === 'stale' ? 'hard' : 'medium'}">${esc(d.verdict)}</span>
        <span class="grow" style="white-space:normal"><b>${esc(d.label)}</b><div class="faint" style="font-size:.79rem">${esc(d.why)}</div></span>
        <a class="btn ghost sm" href="#/practice?domain=dsa">Revise now</a></li>`).join('')}</ul></div></section>` : '';

  // Unfinished business — problems you attempted but never solved. These are your
  // clearest weaknesses; solving one after a struggle promotes it to a revision.
  const unfinished = p.unfinished || [];
  const unfinishedCard = unfinished.length ? `
    <section class="card unfinished-card"><div class="card-head"><h2>${icon('flag', 16)} Unfinished business</h2><span class="hint">attempted, never solved</span></div>
      <div class="card-body" style="padding:6px 18px"><ul class="list">${unfinished.map((u) => `<li>
        <span class="badge medium">${u.attempts}× tried</span>
        <span class="grow">${u.url ? `<a href="${esc(u.url)}" target="_blank" rel="noopener">${esc(u.name)}</a>` : esc(u.name)}</span>
        ${u.rating ? `<span class="diff dim">${u.rating}</span>` : ''}${platBadge(u.platform)}
        <a class="hintlink" href="#/mentor/${esc(u.platform)}/${encodeURIComponent(u.id)}" title="Get a hint to finally crack this">${icon('bulb', 13)} hint</a></li>`).join('')}</ul>
        <p class="faint" style="font-size:.76rem;margin:8px 2px 0">Finish one of these and — because you fought for it — it goes straight into your revision ladder.</p></div></section>` : '';

  // Skill-roadmap lessons riding along on the day. `done` is server-observed truth (the
  // lesson page's "mark complete"), so these render as records, not tickable boxes.
  const skillItems = (p.skills && p.skills.items) || [];
  const skillFocused = (p.skills && p.skills.focused) || [];
  const skillsCard = (skillItems.length || (!past && skillFocused.length)) ? `
      <section class="card"><div class="card-head"><h2>${icon('learn', 16)} Skill track</h2><a class="hint" href="#/roadmap/skills">${past ? 'lessons that day' : 'from your skill roadmaps'} ${icon('arrowRight', 12)}</a></div>
        <div class="card-body" style="padding:6px 18px"><ul class="list">${skillItems.map((s) => {
          const dm = dmeta(s.domain);
          return `<li><span class="${s.done ? 'sk-done' : 'sk-todo'}" title="${s.done ? 'Completed — recorded from the lesson page' : 'Open the lesson and mark it complete there'}">${icon(s.done ? 'check' : 'dot', 14)}</span>
            <span class="grow"><a href="#/lesson/${s.id}">${esc(s.title)}</a></span>
            <span class="chip" style="font-size:.66rem;color:${dm.color}">${esc(domLabel(s.domain))}</span></li>`;
        }).join('') || '<div class="empty">All caught up — nothing queued from your focused skills today.</div>'}</ul></div></section>` : '';

  // A past day with no slate on record was never planned — say that, rather than dressing
  // today's suggestions up as that day's history.
  view().innerHTML = head(past ? shortDate(D) : 'Today',
    unrecorded ? `No plan was recorded on ${esc(D)} — you did not open Praxis that day.`
      : past ? `What you actually did on ${esc(D)}.` : `Your plan for ${esc(shortDate(D))} — one focused rep across solve · revise · read · drill.`,
    `<a class="btn ghost sm" href="#/plan/${shiftDate(D, -1)}" title="Previous day">${icon('arrowLeft', 14)}</a>
     ${past ? `<a class="btn ghost sm" href="#/plan">Today</a><a class="btn ghost sm" href="#/plan/${shiftDate(D, 1)}" title="Next day">${icon('arrowRight', 14)}</a>` : ''}
     <span class="chip">${icon('flame', 13)} ${p.streak} day streak</span>
     <span class="chip">${p.coverage ? p.coverage.percent + '% covered' : ''}</span>`) + `
    ${p.focus && !unrecorded ? `<section class="card mb focus-card"><div class="card-body">
        <div class="focus-body">
          <div class="focus-glyph">${icon('target', 24)}</div>
          <div class="focus-txt"><div class="kicker">Today's focus${p.focus.untouched ? ' · <span style="color:var(--warn)">new topic</span>' : ''}${p.focus.derivedFromWeek ? ' · <a href="#/roadmap" style="color:var(--violet)">from this week\'s plan</a>' : ''}</div>
            <h2>${esc(p.focus.label)}</h2><p class="dim">${esc(p.focus.why)}</p>
            ${(p.focus.also || []).length ? `<div class="pills" style="margin-top:9px">${p.focus.also.map((a) => `<span class="chip">${esc(a.label)}${a.untouched ? ' · new' : ''}</span>`).join('')}</div>` : ''}</div>
        </div>${focusChain}</div></section>` : ''}
    ${unrecorded ? '' : `<div class="plan-prog mb"><div class="plan-prog-bar"><i id="planBar"></i></div><span class="mono faint" id="planProg"></span></div>`}
    ${!unrecorded && (decayCard || unfinishedCard) ? `<div class="weakness-grid mb">${decayCard}${unfinishedCard}</div>` : ''}
    ${unrecorded ? `<div class="empty" style="padding:38px 20px">Nothing was planned for this day. Days are recorded when you open the plan — your solves, revisions and ticks from that day are still counted everywhere else.</div>${skillItems.length ? `<div class="plan-grid" style="margin-top:14px">${skillsCard}</div>` : ''}` : `<div class="plan-grid">
      <section class="card"><div class="card-head"><h2>${icon('code', 16)} Solve</h2><span class="hint">${solve.length} at your level</span></div>
        <div class="card-body" style="padding:6px 18px"><ul class="list">${solve.map((s) => `<li>${planChk(s)}<span class="diff dim">${s.rating || s.difficulty || ''}</span><span class="grow"><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a></span>${platBadge(s.platform)}<a class="hintlink" href="#/mentor/${esc(s.platform)}/${encodeURIComponent(s.id)}" title="Get a hint for this exact problem">${icon('bulb', 13)} hint</a></li>`).join('') || '<div class="empty">Connect a platform for picks.</div>'}</ul></div></section>

      <section class="card"><div class="card-head"><h2>${icon('refresh', 16)} Revise</h2><span class="hint">${revise.length ? 'due for review' : 'spaced repetition'}</span></div>
        <div class="card-body" style="padding:6px 18px">${revise.length ? `<ul class="list">${revise.map((r) => `<li style="align-items:flex-start">${planChk(r)}
          <span class="grow" style="white-space:normal">${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name || r.itemId)}</a>` : esc(r.name || r.itemId)}
            ${r.why ? `<div class="faint" style="font-size:.78rem;margin-top:2px">${esc(r.why)}</div>` : ''}</span>
          ${platBadge(r.platform)}</li>`).join('')}</ul>` : '<div class="empty">Nothing due — recent solves look earned.</div>'}</div></section>

      <section class="card"><div class="card-head"><h2>${icon('book', 16)} Read</h2><span class="hint">${p.focus ? 'for ' + esc(p.focus.label) : 'today'}</span></div>
        <div class="card-body" style="padding:6px 18px"><ul class="list">${read.map((r) => `<li style="align-items:flex-start">${planChk(r)}
          <span class="grow" style="white-space:normal">${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a>` : `<a href="#/resources">${esc(r.title)}</a>`}
            <div class="faint" style="font-size:.76rem;margin-top:2px"><span class="chip" style="font-size:.66rem">${esc(humanize(r.kind))}</span> ${esc(r.topic || '')}</div></span></li>`).join('') || '<div class="empty">No reading matched.</div>'}
          ${p.learnTrack ? `<li style="align-items:flex-start"><span class="pchk" style="visibility:hidden"></span><span class="grow" style="white-space:normal"><a href="#/learn/${esc(p.learnTrack.slug)}">${esc(p.learnTrack.title)}</a><div class="faint" style="font-size:.76rem;margin-top:2px"><span class="chip" style="font-size:.66rem">Track</span> full course</div></span></li>` : ''}</ul></div></section>

      <section class="card"><div class="card-head"><h2>${icon('practice', 16)} Drill</h2><span class="hint">keep fundamentals sharp</span></div>
        <div class="card-body"><p class="dim" style="margin-top:0;display:flex;gap:9px;align-items:flex-start">${planChk(p.drill)}<span>${p.drill.count} ${esc(humanize(p.drill.difficulty))} ${esc(domLabel(p.drill.domain))} questions — a quick timed set.</span></p>
          <a class="btn ghost" href="#/practice?domain=${esc(p.drill.domain)}&difficulty=${esc(p.drill.difficulty)}&n=${p.drill.count}">Start the drill ${icon('arrowRight', 14)}</a></div></section>
      ${skillsCard}
    </div>`}
    <section class="card" style="margin-top:16px"><div class="card-head"><h2>Coverage</h2><a href="#/coverage">full topic map ${icon('arrowRight', 13)}</a></div><div class="card-body"><div class="cov-mini">${covBar(p.coverage || {})}</div></div></section>`;

  // Progress is server truth: a tick POSTs, and auto-done items already count.
  // The drill belongs in here too — it is the fourth part of the rep the header promises,
  // and the server counts it in progress.total.
  const items = [...solve, ...revise, ...read, ...(p.drill && p.drill.key ? [p.drill] : [])];
  const state = new Map(items.map((x) => [x.key, !!x.done]));
  const updateProg = () => {
    const done = [...state.values()].filter(Boolean).length;
    const pct = state.size ? Math.round(done / state.size * 100) : 0;
    if ($('planBar')) $('planBar').style.width = pct + '%';
    if ($('planProg')) $('planProg').textContent = `${done}/${state.size} done${past ? '' : ' today'}`;
  };
  const toggle = async (el) => {
    const key = el.dataset.chk; if (!key) return;
    const on = !state.get(key);
    state.set(key, on);
    el.classList.toggle('on', on); el.innerHTML = on ? icon('check', 13) : '';
    el.setAttribute('aria-checked', on);
    updateProg();
    const r = await post('/api/plan/progress', { date: D, itemKey: key, done: on });
    if (r.error) { state.set(key, !on); el.classList.toggle('on', !on); el.innerHTML = !on ? icon('check', 13) : ''; updateProg(); toast(r.error, 'err'); return; }
    if (on && [...state.values()].every(Boolean) && D === todayIso) toast('Daily plan complete — nice work!', 'ok');
  };
  view().querySelectorAll('.pchk[data-chk]').forEach((el) => {
    el.onclick = () => toggle(el);
    el.onkeydown = (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(el); } };
  });
  updateProg();
}

// ── Interview mode ──
// _iv = { mode:'code'|'whiteboard', problem?, exercise?, msgs, seconds, done, hints, lastSubmit, lang,
//         level?, company?, iv:{ phase, turnsInPhase, probed:[{topic,settled}], turns } }
// `iv` is the server's phase + probed-topic ledger. It round-trips on every turn and is re-validated
// server-side, which is what stops the interviewer re-asking a settled question or restarting the
// round after a refresh. Labels only ever come from the server; these two maps exist just so the
// chip renders correctly on a resume, before the first turn comes back.
let _iv = null;
const IV_PHASE_LABEL = { clarify: 'Clarify', approach: 'Approach', complexity: 'Complexity', code: 'Code', dryrun: 'Dry run', wrapup: 'Wrap-up' };
const IV_PHASE_N = { clarify: 1, approach: 2, complexity: 3, code: 4, dryrun: 5, wrapup: 6 };
const IV_LANGS = ['python', 'cpp', 'java', 'javascript', 'go', 'c'];
const ivBubble = (m) => m.role === 'user'
  ? `<div class="bubble me"><div class="who">You</div>${esc(m.content)}</div>`
  : `<div class="bubble ai"><div class="who">Interviewer</div>${md(m.content)}</div>`;
function drawIvChat(thinking) { const c = $('ivChat'); if (!c || !_iv) return; c.innerHTML = _iv.msgs.map(ivBubble).join('') + (thinking ? '<div class="bubble ai"><span class="spinner"></span> thinking…</div>' : ''); c.scrollTop = c.scrollHeight; }
function renderInterview() {
  const code = _iv.mode === 'code';
  const obj = code ? _iv.exercise : _iv.problem;
  const title = obj.title || obj.name || 'Problem';
  // The statement the server resolved for this round. A real interview hands you the question in
  // the room; this used to be a title plus an "Open problem ↗" link, so reading the problem meant
  // leaving full-screen — which the proctor then counted against the candidate.
  const ivStatement = !code ? String((_iv.problem && _iv.problem.statement) || '').trim() : '';
  const meta = code
    ? `${diffBadge(_iv.exercise.difficulty || 'medium')}<span class="chip">${_iv.exercise.num_tests} hidden tests</span><span class="chip">stdin → stdout</span>`
    : `${_iv.problem.difficulty ? diffBadge(_iv.problem.difficulty) : ''}${(_iv.problem.tags || []).map((t) => `<span class="chip">${esc(t)}</span>`).join('')}`
      // The link stays only when the statement could NOT be loaded — then it is the sole way to read
      // the problem, and the warning tells the candidate what leaving costs them.
      + (!ivStatement && _iv.problem.url
        ? `<a class="btn ghost sm" href="${esc(_iv.problem.url)}" target="_blank" rel="noopener">Open problem ↗</a>`
        : '');
  // Provenance strip: level, whether this really is a rewritten variant, and where it came from.
  // A level-5 interview that silently fell back to the textbook problem must SAY so — the whole
  // point of the level is what you are being tested on.
  const prov = [];
  if (_iv.level) prov.push(`<span class="chip">L${_iv.level}</span>`);
  if (_iv.company) prov.push(`<span class="chip">${esc(_iv.company)}${_iv.companySource === 'generated' ? ' · written in their style' : ' · tagged'}</span>`);
  if (_iv.twisted) prov.push(`<span class="chip good">rewritten variant${_iv.basedOn ? ` of ${esc(_iv.basedOn)}` : ''}</span>`);
  else if (_iv.twistNote) prov.push(`<span class="chip warn">original problem</span>`);
  const provHtml = prov.length
    ? `<div class="iv-prov">${prov.join('')}${_iv.twistNote ? `<span class="iv-prov-note">${esc(_iv.twistNote)}</span>` : ''}</div>`
    : '';
  // The candidate's side of the room: the problem, then somewhere to work.
  const pad = code
    ? `<div class="iv-problem">${provHtml}<article class="reader statement">${md(_iv.exercise.prompt || '')}</article>${(_iv.exercise.samples || []).length ? samplesHtml(_iv.exercise.samples) : ''}</div>
       <section class="ide iv-ide">
         <div class="ide-tabbar"><span class="ide-dots"><i></i><i></i><i></i></span><span class="ide-tab active"><span class="fdot">●</span> <span id="ivFile">solution.${ext(_iv.lang)}</span></span><span class="ide-spacer"></span><select id="ivLang">${IV_LANGS.map((l) => `<option${l === _iv.lang ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
         <div class="ide-body"><textarea id="ivCode" class="editor" rows="14" spellcheck="false">${esc(_iv.exercise.starter || SNIP[_iv.lang] || '')}</textarea></div>
         <details class="ide-stdin"><summary>custom stdin · for Run</summary><textarea id="ivIn" rows="2" spellcheck="false"></textarea></details>
         <div class="ide-toolbar"><button class="btn ghost sm" id="ivRun">${icon('play', 14)} Run</button><button class="btn sm" id="ivSubmit">${icon('flag', 14)} Submit</button><span class="grow"></span><span class="ide-status" id="ivStatus">${_iv.exercise.num_tests} hidden tests</span></div>
         <div class="ide-term"><div class="ide-term-head"><span class="tdot" id="ivDot"></span> <span id="ivTermLabel">Console</span></div><div id="ivTestRes"></div><div class="term-out" id="ivOut">Run a sample, or Submit to the judge.</div></div>
       </section>`
    : `<div class="iv-problem">${provHtml}<h3 style="margin-bottom:10px">${esc(title)}</h3>${meta ? `<div class="pills">${meta}</div>` : ''}
         ${ivStatement
           ? `<article class="reader statement">${md(ivStatement)}</article>`
           : `<p class="dim" style="margin-top:12px">The statement could not be loaded into the room. Open it from the link above — note that leaving full-screen is recorded on your scorecard.</p>`}</div>
       <section class="iv-board">
         <div class="iv-board-head"><span class="mono">Whiteboard — notes &amp; pseudocode, nothing runs</span><select id="ivLang" style="width:auto">${IV_LANGS.map((l) => `<option${l === _iv.lang ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
         <textarea id="ivCode" class="editor" rows="16" spellcheck="false" placeholder="Sketch your approach here — the interviewer can see this, and it counts toward your evaluation."></textarea>
       </section>`;

  // An interview is a *room*, not another dashboard page: its own chrome, its
  // own accent, the interviewer pinned beside your work rather than above it.
  $('ivMount').innerHTML = `
    <div class="iv-room">
      <header class="iv-bar">
        <span class="iv-live"><i></i>${code ? 'Coding round' : 'Whiteboard round'}</span>
        <span class="iv-title">${esc(title)}</span>
        ${code ? `<span class="chip">${diffBadge(_iv.exercise.difficulty || 'medium')}</span>` : ''}
        <span class="grow"></span>
        <span id="focusMeter" class="focus-meter">${icon('check', 13)} focused</span>
        <span id="ivClock" class="iv-clock">${icon('clock', 14)} ${fmtClock(_iv.seconds)}</span>
        <button class="btn ghost sm" id="ivAbandon">End</button>
        <button class="btn sm" id="ivEval">${icon('check', 14)} Finish &amp; evaluate</button>
      </header>
      <div class="iv-body">
        <aside class="iv-panel">
          <div class="iv-panel-h">${icon('interview', 16)} Interviewer<span class="grow"></span><span id="ivPhase" class="chip">${_iv.iv && _iv.iv.phase ? `Phase ${IV_PHASE_N[_iv.iv.phase] || 1}/6 · ${IV_PHASE_LABEL[_iv.iv.phase] || 'Clarify'}` : 'Phase 1/6 · Clarify'}</span><span class="faint mono" style="font-size:.68rem">hints used: <b id="ivHintN">${_iv.hints || 0}</b></span></div>
          <div class="chat iv-chat" id="ivChat">${_iv.msgs.map(ivBubble).join('')}</div>
          <div class="iv-compose">
            <textarea id="ivMsg" rows="2" placeholder="Think out loud — explain your approach, ask a clarifying question…"></textarea>
            <div class="row" style="margin-top:8px"><button class="btn sm" id="ivSend">Reply</button><button class="btn ghost sm" id="ivHint">${icon('bulb', 14)} Ask for a hint</button></div>
          </div>
        </aside>
        <main class="iv-work">${pad}</main>
      </div>
    </div>
    <div id="ivResult"></div>`;
  enhanceEditor($('ivCode'), _iv.lang, { gutter: true });
  bindIdeToggles();
  $('ivLang').onchange = () => { _iv.lang = $('ivLang').value; if (code && $('ivFile')) $('ivFile').textContent = 'solution.' + ext(_iv.lang); if (code && !$('ivCode').value.trim()) $('ivCode').value = SNIP[_iv.lang] || ''; enhanceEditor($('ivCode'), _iv.lang, { gutter: true }); };
  const ivCode = () => ($('ivCode') ? $('ivCode').value : undefined);
  if (code) {
    $('ivRun').onclick = () => { $('ivTestRes').innerHTML = ''; $('ivTermLabel').textContent = 'Output'; runInto($('ivOut'), $('ivStatus'), $('ivDot'), { language: _iv.lang, code: $('ivCode').value, stdin: $('ivIn').value }, 'ran'); };
    $('ivSubmit').onclick = async () => {
      $('ivTermLabel').textContent = 'Judge'; $('ivTestRes').innerHTML = ''; $('ivOut').innerHTML = '<span class="spinner"></span> judging…'; setStatus($('ivStatus'), '<span class="spinner"></span> judging', 'run'); $('ivDot').classList.add('live');
      const r = await post(`/api/code/exercises/${_iv.exercise.slug}/submit`, { language: _iv.lang, code: $('ivCode').value });
      $('ivDot').classList.remove('live');
      if (r.error) { $('ivOut').textContent = r.error; setStatus($('ivStatus'), 'error', 'bad'); return; }
      _iv.lastSubmit = { passed: r.passed, total: r.total };
      $('ivTestRes').innerHTML = testBar(r.results);
      $('ivOut').textContent = r.ok ? `✓ All ${r.total} tests passed.` : `${r.passed}/${r.total} tests passed.`;
      setStatus($('ivStatus'), `${r.passed}/${r.total} passed`, r.ok ? 'ok' : 'bad');
    };
  }
  const send = async (wantHint) => {
    const box = $('ivMsg'), text = (box.value || '').trim(); if (!text && !wantHint) return;
    if (wantHint) _iv.hints = (_iv.hints || 0) + 1;
    // The hint request goes into the transcript too. It used to be guarded by `if (text)`, so asking
    // for a hint with an empty box left no trace: the transcript ended up with two adjacent
    // interviewer turns, and from the next turn on the model saw itself volunteering an approach
    // nobody had asked for — directly against its own standing order not to hint unprompted.
    _iv.msgs.push({ role: 'user', content: text || '(asks for a hint)' });
    box.value = '';
    drawIvChat(true);
    const r = await post('/api/interview/turn', {
      problem: obj, transcript: _iv.msgs, message: text || '(asks for a hint)',
      wantHint: !!wantHint, code: ivCode(),
      // The phase + probed-topic ledger round-trips exactly like the transcript. The server
      // re-validates it and will not let it rewind the round.
      state: _iv.iv || null, mode: _iv.mode, level: _iv.level || null,
      company: _iv.company || '', hintCount: _iv.hints || 0,
    });
    // The server always answers with SOMETHING (interviewerSay falls back to a canned line),
    // so a missing `text` means the request itself failed. Pushing "…" for that turned a
    // network error into dialogue the interviewer never said — and that placeholder was then
    // posted to /evaluate and graded. Roll the turn back instead so the user can just resend.
    if (r.error || !r.text) {
      _iv.msgs.pop();
      if (text) box.value = text;
      if (wantHint) _iv.hints = Math.max(0, (_iv.hints || 1) - 1);
      drawIvChat();
      toast(r.error || 'The interviewer did not respond — send that again.', 'err');
      return;
    }
    _iv.msgs.push({ role: 'assistant', content: r.text }); drawIvChat();
    if (r.state) _iv.iv = r.state;
    if ($('ivHintN')) $('ivHintN').textContent = _iv.hints || 0;
    if ($('ivPhase') && r.phaseLabel) $('ivPhase').textContent = `Phase ${r.phaseIndex}/${r.phaseCount || 6} · ${r.phaseLabel}`;
    if (r.done) toast('The interviewer has wrapped up — hit Finish & evaluate.', 'ok');
    persistInterview();
  };
  $('ivSend').onclick = () => send(false);
  $('ivHint').onclick = () => send(true);
  // Enter sends, Shift+Enter breaks the line — it's a thinking-out-loud box.
  $('ivMsg').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('ivSend').click(); } };
  if ($('ivAbandon')) $('ivAbandon').onclick = () => confirmAbandonInterview();
  $('ivEval').onclick = async () => {
    _iv.done = true; clearSession(); if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
    const integrity = focusIntegrity();
    endFocus(); // leave proctored mode before showing the scorecard
    view().className = 'page'; // restore normal page width for the report
    $('ivResult').innerHTML = loading('analyzing your interview…');
    $('ivResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
    const r = await post('/api/interview/evaluate', { problem: obj, transcript: _iv.msgs, code: ivCode(), hintCount: _iv.hints || 0, submit: _iv.lastSubmit || null, integrity, state: _iv.iv || null });
    if (r.error) { $('ivResult').innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
    const bar = (label, v) => `<div class="score-row"><span class="s-lab">${label}</span><span class="s-track"><i style="width:${(v || 0) * 10}%;background:${(v || 0) >= 7 ? 'linear-gradient(90deg,var(--good),var(--cyan))' : (v || 0) >= 4 ? 'var(--warn)' : 'var(--crit)'}"></i></span><span class="s-num mono">${v}/10</span></div>`;
    const vcol = { strong: 'var(--good)', mixed: 'var(--warn)', weak: 'var(--crit)' }[r.verdict] || 'var(--dim)';
    const lst = (items, cls, icon) => (items && items.length) ? `<ul class="list" style="margin-top:4px">${items.map((x) => `<li style="padding:5px 4px"><span style="color:${cls}">${icon}</span><span class="grow" style="white-space:normal">${esc(x)}</span></li>`).join('')}</ul>` : '';
    $('ivResult').innerHTML = `<section class="card"><div class="card-head"><h2>Scorecard <span class="badge" style="color:${vcol};border-color:color-mix(in srgb,${vcol} 45%,transparent)">${esc(r.verdict || '')}</span></h2><span class="chip">${esc(r.provider && r.provider !== 'heuristic' ? 'evaluated by ' + r.provider : 'offline heuristic')} · ${fmtClock(_iv.seconds)}${_iv.lastSubmit ? ' · judge ' + _iv.lastSubmit.passed + '/' + _iv.lastSubmit.total : ''}</span></div><div class="card-body">
      ${r.provider === 'heuristic' ? `<div class="banner warn" style="margin-bottom:12px">${icon('bulb', 14)} <span style="white-space:normal">This was scored by the <b>offline heuristic</b> — it reads your transcript for complexity/edge-case/data-structure discussion and penalises low effort (so an empty attempt scores ~2). Connect a real model (<code>AI_PROVIDER=ollama</code> or <code>anthropic</code>) for a nuanced, AI-written evaluation.</span></div>` : ''}
      <div class="score-grid">${bar('Correctness', r.correctness)}${bar('Approach', r.approach)}${bar('Communication', r.communication)}${bar('Overall', r.overall)}</div>
      ${(integrity.away || integrity.exits || _iv.hints) ? `<div class="iv-integrity">${icon('flag', 13)} <b>Session integrity:</b> ${[integrity.away ? `left the tab ${integrity.away}×` : '', integrity.exits ? `exited full-screen ${integrity.exits}×` : '', _iv.hints ? `${_iv.hints} hint${_iv.hints > 1 ? 's' : ''} taken` : ''].filter(Boolean).join(' · ')}. Real interviewers weigh this.</div>` : ''}
      <p style="margin:12px 0 0;color:var(--text)">${esc(r.feedback || '')}</p>
      ${(r.mistakes && r.mistakes.length) ? `<div style="margin-top:10px"><div class="mono faint" style="font-size:.72rem;letter-spacing:.08em">WHAT TO FIX</div>${lst(r.mistakes, 'var(--crit)', icon('x', 13))}</div>` : ''}
      ${(r.strengths && r.strengths.length) ? `<div style="margin-top:6px"><div class="mono faint" style="font-size:.72rem;letter-spacing:.08em">STRENGTHS</div>${lst(r.strengths, 'var(--good)', icon('check', 13))}</div>` : ''}
      <button class="btn ghost sm" id="ivAgain" style="margin-top:12px">${icon('refresh', 14)} New interview</button>
    </div></section>`;
    $('ivAgain').onclick = () => { _iv = null; vInterview(); };
  };
}
// The pre-flight briefing. A real interview/contest never drops you straight in
// — you read the rules and commit. That commitment is what makes it feel real.
async function vInterview() {
  _iv = null;
  view().innerHTML = head('Interview mode', 'A mock technical interview — proctored, timed, and evaluated honestly. No participation trophies.') + `
    <section class="brief-card card" id="ivBrief">
      <div class="brief-head"><span class="brief-glyph">${icon('interview', 26)}</span>
        <div><span class="kicker">Mock interview</span><h2>Before you begin</h2></div></div>
      <div class="brief-grid">
        <div class="field" id="ivTargetField"><label>Draw problems from</label>
          <select id="ivPlat"><option value="random">Random — any of my platforms</option><option>codeforces</option><option>leetcode</option><option>atcoder</option><option>gfg</option></select>
          <select id="ivCompany" hidden><option value="">loading companies…</option></select>
          <div class="hint-line" id="ivTargetHint"></div>
        </div>
        <div class="field"><label>Format</label><select id="ivPad"><option value="auto">Auto — interviewer decides</option><option value="code">Coding round (run + judge)</option><option value="whiteboard">Whiteboard (explain, no run)</option></select></div>
      </div>
      <div class="field iv-level">
        <label>Interview level <b id="ivLvlName">L3 · Moderate</b></label>
        <input type="range" id="ivLvl" min="1" max="5" step="1" value="3">
        <div class="lvl-scale"><span>L1</span><span>L2</span><span>L3</span><span>L4</span><span>L5</span></div>
        <div class="hint-line" id="ivLvlHint"></div>
      </div>
      <ul class="brief-rules">
        <li>${icon('cyber', 15)} <span><b>Focus mode.</b> The interview takes over your screen in full-screen. The sidebar and everything else are hidden — like a real remote interview.</span></li>
        <li>${icon('flag', 15)} <span><b>Leaving is recorded.</b> Switching tabs or exiting full-screen is logged and shown on your scorecard. Interviewers notice when you look things up.</span></li>
        <li>${icon('bulb', 15)} <span><b>Hints cost you.</b> Ask for one only when genuinely stuck — every hint is counted and weighed in the score.</span></li>
        <li>${icon('target', 15)} <span><b>The scorecard is blunt.</b> It rates correctness, approach and communication out of 10, and names exactly what you got wrong. It will not flatter you.</span></li>
      </ul>
      <label class="brief-ack"><input type="checkbox" id="ivAck"> I'm ready to be evaluated honestly — start the interview in full-screen.</label>
      <div class="brief-actions"><button class="btn" id="ivStart" disabled>${icon('play', 15)} Begin interview</button></div>
    </section>
    <div id="ivMount"></div>`;
  $('ivPad').value = localStorage.getItem('praxis_iv_pad') || 'auto';
  $('ivPad').onchange = () => localStorage.setItem('praxis_iv_pad', $('ivPad').value);
  $('ivAck').onchange = () => { $('ivStart').disabled = !$('ivAck').checked; };

  // ── Level ──
  // What each level MEANS, so the choice is informed rather than a number. Mirrors LEVELS in
  // apps/api/src/ai/levels.ts — keep the two in step.
  const LVL = [
    ['L1 · Warm-up', 'A clean, well-known problem asked exactly as written. Good for a first run.'],
    ['L2 · Screening', 'Phone-screen calibre, lightly reworded so a memorised answer does not just fall out.'],
    ['L3 · Standard', 'A solid medium with one constraint changed — the textbook approach needs adapting.'],
    ['L4 · Senior', 'Hard, low-acceptance problems, reframed enough that the naive algorithm breaks.'],
    ['L5 · Staff', 'The hardest, least-solved problems, restructured — plus a follow-up extension mid-round.'],
  ];
  const drawLvl = () => {
    const v = Number($('ivLvl').value);
    $('ivLvlName').textContent = LVL[v - 1][0];
    $('ivLvlHint').textContent = LVL[v - 1][1];
    localStorage.setItem('praxis_iv_level', String(v));
  };
  $('ivLvl').value = localStorage.getItem('praxis_iv_level') || '3';
  $('ivLvl').oninput = drawLvl;
  drawLvl();

  // ── Target: platforms or companies ──
  // Which one is shown is a Settings preference, so the brief stays a two-line form instead of
  // growing a mode switch the user has to re-make before every single interview.
  const byCompany = () => localStorage.getItem('praxis_iv_target') === 'company';
  const applyTarget = () => {
    const co = byCompany();
    $('ivPlat').hidden = co; $('ivCompany').hidden = !co;
    $('ivTargetField').querySelector('label').textContent = co ? 'Interviewing at' : 'Draw problems from';
    $('ivTargetHint').textContent = co
      ? 'Problems this company is actually tagged with. Switch back to platforms in Settings → Interview.'
      : 'Switch to company-targeted interviews in Settings → Interview.';
  };
  applyTarget();
  if (byCompany()) {
    // Load the roster lazily — it is a network call, and it is pointless in platform mode.
    api('/api/interview/companies').then((r) => {
      const list = (r && r.companies) || [];
      if (!list.length) { $('ivCompany').innerHTML = '<option value="">no companies available</option>'; return; }
      const saved = localStorage.getItem('praxis_iv_company') || 'Amazon';
      // Label each option with what it will actually yield. 509 companies are selectable and 444
      // have tagged problems, so without this the user picks one of the other 65 and only finds out
      // mid-round that the problem was written rather than drawn.
      const cov = {};
      for (const c of (r.coverage || [])) cov[c.name] = c;
      const label = (c) => {
        const k = cov[c];
        if (!k) return c;
        const n = k.tagged != null ? k.tagged : k.gfgTotal;
        // "asked recently" is the part a candidate actually cares about, so it goes in the label
        // rather than being left to a tooltip nobody opens.
        const fresh = k.recent > 0 ? `, ${k.recent} asked in the last 3 months` : '';
        if (k.source === 'tagged') return `${c} — ${n} tagged problems${fresh}`;
        if (k.source === 'thin') return `${c} — ${n} tagged${fresh}, then generated`;
        return `${c} — generated in house style`;
      };
      // Real tagged problems first, and among those the ones asked recently — that is the better
      // interview, and burying it alphabetically among the generated-only companies hides it.
      const rank = (c) => (cov[c] && cov[c].source === 'tagged' ? 0 : cov[c] && cov[c].source === 'thin' ? 1 : 2);
      const fresh = (c) => (cov[c] && cov[c].recent > 0 ? 0 : 1);
      const sorted = list.slice().sort((a, b) => rank(a) - rank(b) || fresh(a) - fresh(b) || a.localeCompare(b));
      $('ivCompany').innerHTML = sorted
        .map((c) => `<option value="${esc(c)}"${c === saved ? ' selected' : ''}>${esc(label(c))}</option>`)
        .join('');
      $('ivCompany').onchange = () => localStorage.setItem('praxis_iv_company', $('ivCompany').value);
    }).catch(() => { $('ivCompany').innerHTML = '<option value="">could not load companies</option>'; });
  }

  $('ivStart').onclick = async () => {
    if (!$('ivAck').checked) return;
    $('ivStart').disabled = true; $('ivStart').innerHTML = '<span class="spinner"></span> setting up…';
    const co = byCompany() ? $('ivCompany').value : '';
    const r = await post('/api/interview/start', {
      platform: co ? '' : $('ivPlat').value,
      company: co,
      mode: $('ivPad').value,
      level: Number($('ivLvl').value),
    });
    if (r.error) { $('ivStart').disabled = false; $('ivStart').innerHTML = icon('play', 15) + ' Begin interview'; return toast(r.error, 'err'); }
    if ($('ivBrief')) $('ivBrief').remove();
    // Enter proctored focus mode; leaving prompts an abandon confirmation.
    beginFocus({ label: 'interview', onLeaveAttempt: () => confirmAbandonInterview() });
    const mode = r.mode === 'code' ? 'code' : 'whiteboard';
    _iv = { mode, problem: r.problem || null, exercise: r.exercise || null, msgs: [{ role: 'assistant', content: (r.opening && r.opening.text) || 'Let\'s begin.' }], seconds: 0, done: false, hints: 0, lastSubmit: null, lang: (r.exercise && r.exercise.language) || 'python', startedAt: Date.now(),
      // Provenance: what level was asked for, whether the problem really was rewritten, and where
      // it came from. Shown in the room so the candidate is never misled about what they are sitting.
      level: r.level || null, twisted: !!r.twisted, twistNote: r.twistNote || '', basedOn: r.basedOn || '',
      company: r.company || '', companySource: r.companySource || '',
      // The server hands back the opening phase state; every turn returns the next one.
      iv: r.state || null };
    renderInterview();
    persistInterview();
    startInterviewClock();
  };
}
// Wall-clock interview timer: seconds derive from startedAt, so a refresh never
// resets or pauses it. Persists once a second so a reload loses nothing.
function startInterviewClock() {
  if (pageTimer) clearInterval(pageTimer);
  pageTimer = setInterval(() => {
    if (!_iv || _iv.done) return;
    _iv.seconds = Math.round((Date.now() - _iv.startedAt) / 1000);
    const t = $('ivClock'); if (t) t.innerHTML = icon('clock', 14) + ' ' + fmtClock(_iv.seconds);
    persistInterview();
  }, 1000);
}
function confirmAbandonInterview() {
  openModal({
    title: 'Abandon the interview?', body: '<p class="dim">Your session ends without a scorecard. Nothing is saved.</p>',
    actions: [{ label: 'Keep going', ghost: true, onClick: () => { try { document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }); } catch { /* ignore */ } } },
      { label: 'Abandon', danger: true, onClick: () => { clearSession(); if (pageTimer) { clearInterval(pageTimer); pageTimer = null; } _iv = null; endFocus(); vInterview(); } }],
  });
}
// Rebuild a live timed test from persisted state after a refresh.
function resumeTest(data) {
  view().innerHTML = '<div id="testHost"></div>';
  const limit = data.limitSec || 0;
  runTest(data.cfg, data.paper, limit, $('testHost'),
    { answers: data.answers || {}, marked: data.marked || [], visited: data.visited || [0], cur: data.cur || 0, startedAt: data.startedAt });
}
// Resume gate: on load, if a live session was interrupted (refresh/crash), block
// the app with a "resume" prompt — it can't be escaped by reloading. The button
// click is the user gesture that re-enters full-screen.
function resumeActiveSession() {
  const s = loadSession(); if (!s) return false;
  const g = document.createElement('div'); g.id = 'focusGuard'; g.className = 'focus-guard';
  // An untimed practice paper is NOT a proctored session: there is no clock to keep
  // running and nothing to escape by reloading, so saying "the clock kept going"
  // was simply false. Only a timed paper (or an interview) has a wall clock.
  const timed = s.kind === 'interview' || !!(s.data && s.data.limitSec);
  const label = s.kind === 'interview' ? 'interview' : timed ? 'timed test' : 'practice paper';
  g.innerHTML = `<div class="fg-box">
    <div class="fg-icon">${icon(timed ? 'clock' : 'list', 30)}</div>
    <h2>You have a ${esc(label)} in progress</h2>
    <p>${timed
      ? `Your ${esc(label)} is still running — the clock kept going. Resume to continue where you left off, or discard it.`
      : 'Your answers were saved. Pick up where you left off, or discard the paper and start fresh.'}</p>
    <div class="fg-actions"><button class="btn" id="fgResumeSession">${icon('play', 15)} Resume ${esc(label)}</button>
      <button class="btn ghost" id="fgDiscardSession">Discard</button></div>
  </div>`;
  document.body.appendChild(g);
  $('fgResumeSession').onclick = () => { g.remove(); if (s.kind === 'interview') resumeInterview(s.data); else resumeTest(s.data); };
  $('fgDiscardSession').onclick = () => { clearSession(); g.remove(); };
  return true;
}
// Rebuild a live interview from persisted state after a refresh — same focus
// mode, same transcript, the clock continued across the reload.
function resumeInterview(data) {
  _iv = { mode: data.mode, problem: data.problem || null, exercise: data.exercise || null, msgs: data.msgs || [],
    seconds: Math.round((Date.now() - data.startedAt) / 1000), done: false, hints: data.hints || 0,
    lastSubmit: data.lastSubmit || null, lang: data.lang || 'python', startedAt: data.startedAt, code: data.code,
    level: data.level || null, twisted: !!data.twisted, twistNote: data.twistNote || '', basedOn: data.basedOn || '',
    company: data.company || '', companySource: data.companySource || '',
    // A resume with no stored ledger is not a restart: the server derives a phase floor from the
    // transcript, so a round that visibly happened cannot be rewound to "clarify".
    iv: data.iv || null };
  // Render the room directly over the current view — don't touch the hash (that
  // would fire the router and clobber this with a fresh briefing screen). Focus
  // mode hides the chrome, so the underlying route is irrelevant.
  view().className = 'page w-full';
  view().innerHTML = head('Interview mode', 'A mock technical interview — proctored, timed, and evaluated honestly.') + '<div id="ivMount"></div>';
  beginFocus({ label: 'interview', onLeaveAttempt: () => confirmAbandonInterview() });
  renderInterview();
  if (_iv.code && $('ivCode')) { $('ivCode').value = _iv.code; refreshEditor($('ivCode')); }
  startInterviewClock();
}

// ── sync ──
async function doSync() {
  const b = $('syncBtn'); b.disabled = true; const old = b.textContent; b.innerHTML = '<span class="spinner"></span>';
  // See the note on the connect path: the server's SYNC_COUNT decides how deep a quick sync goes,
  // and the background backfill converges the rest. Hardcoding 500 here capped every manual "Sync"
  // at 500 submissions per platform no matter what SYNC_COUNT was set to.
  const r = await post('/api/sync', {});
  b.disabled = false; b.textContent = old;
  toast('Synced: ' + (r.summaries || []).map((s) => `${s.platform} ${s.submissions}`).join(', '), 'ok');
  router();
}

// ── router ──
const CRUMB = { dashboard: 'Dashboard', roadmap: 'Roadmap', plan: 'Daily Plan', activity: 'Activity', contests: 'Contests', learn: 'Learn', coverage: 'Coverage', code: 'Code Lab', practice: 'Practice', resources: 'Resources', chat: 'Chat', mentor: 'AI Mentor', interview: 'Interview', generate: 'AI Studio', cyber: 'Cyber Range', settings: 'Settings', lesson: 'Lesson' };
// Per-route width mode. Workspace routes (an IDE, a lab, a live test) claim the
// whole shell so collapsing the sidebar actually buys usable pixels; reading
// routes stay narrow because prose has an optimal measure. Everything else is
// fluid up to the ultrawide ceiling.
// [indexWidth, detailWidth]; '' = fluid, 'w-full' = edge-to-edge, 'w-read' = prose measure.
const ROUTE_WIDTH = {
  code: ['', 'w-full'], cyber: ['', 'w-read'], lesson: ['w-read', 'w-read'],
  interview: ['w-full', 'w-full'], settings: ['w-read', 'w-read'], learn: ['', 'w-read'],
  // Chat is a workspace: the rail plus a tall transcript wants the pixels a collapsed sidebar frees.
  chat: ['w-full', 'w-full'],
};
let pageTimer = null;
function router() {
  // Bump FIRST: everything below belongs to the new navigation, and any api() still in
  // flight for the previous one is stale from this line onwards. See api().
  _nav++;
  if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
  if (_focus) endFocus(); // navigating away always leaves proctored focus mode
  // An untimed practice paper is abandoned by walking away from it — there is no
  // clock and no proctoring, so it must not survive as a "session in progress"
  // that blocks the next app load. A timed paper is deliberately NOT dropped here:
  // being unable to escape it by navigating or reloading is the whole point.
  if (_test && !_test.submitted && !_test.limitSec) { _test = null; clearSession(); }
  rpStart();
  // Split off any ?query before routing, so a deep-link like
  // #/practice?domain=dsa&n=8 routes to `practice` and the params reach the view.
  const raw = (location.hash || '#/dashboard').slice(2);
  const qi = raw.indexOf('?');
  const path = qi >= 0 ? raw.slice(0, qi) : raw;
  const routeQuery = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
  const parts = path.split('/'); const v = parts[0] || 'dashboard';
  markActiveNav();
  $('crumbs').innerHTML = `<span class="mono faint">~/</span><b>${(CRUMB[v] || 'Dashboard').toLowerCase()}</b>`;
  // Detail routes (a specific exercise/lab) get the workspace treatment; the
  // index route for the same section stays a normal fluid browse page.
  const wm = ROUTE_WIDTH[v] || ['', ''];
  const wide = parts[1] ? wm[1] : wm[0];
  view().className = 'page' + (wide ? ' ' + wide : '');
  $('sidebar').classList.remove('open');
  const routes = {
    dashboard: vDashboard,
    roadmap: () => (parts[1] === 'week' ? vRoadmapWeek(parts[2], routeQuery.get('period'))
      : parts[1] === 'skills' ? vSkillHub()
      : parts[1] === 'skill' ? vSkillRoadmap(parts[2])
      : vRoadmap(parts[1])),
    plan: () => vPlan(parts[1]), coverage: vCoverage, activity: vActivity, contests: () => (!parts[1] ? vContests()
      : parts[1] === 'analysis' ? vContestAnalysis()
      : vContestDetail(parts[1], decodeURIComponent(parts.slice(2).join('/')))), mentor: () => vMentor(parts[1], parts.slice(2).join('/')), interview: vInterview, practice: () => vPractice(routeQuery), resources: vResources, generate: vGenerate, settings: () => vSettings(parts[1]),
    learn: () => parts[1] ? vTrack(parts[1]) : vLearn(), lesson: () => vLesson(parts[1]),
    code: () => parts[1] ? vExercise(parts[1]) : vCode(), cyber: () => parts[1] ? vLab(parts[1]) : vCyber(),
    chat: () => vChat(parts[1]),
  };
  window.scrollTo(0, 0);
  (routes[v] || vDashboard)();
}
// ── Route progress bar (neon nprogress-style sweep on navigation) ──
const rpbar = document.createElement('div'); rpbar.id = 'rpbar'; document.body.appendChild(rpbar);
let rpTimer = null;
function rpStart() { clearTimeout(rpTimer); rpbar.classList.add('go'); rpbar.style.width = '0'; requestAnimationFrame(() => { rpbar.style.width = '78%'; }); }
function rpDone() { rpbar.style.width = '100%'; clearTimeout(rpTimer); rpTimer = setTimeout(() => { rpbar.classList.remove('go'); rpbar.style.width = '0'; }, 280); }
try { new MutationObserver(() => rpDone()).observe(view(), { childList: true }); } catch (e) { /* no-op */ }
window.addEventListener('hashchange', router);
renderNav();
$('menuToggle').innerHTML = icon('menu');
$('themeBtn').innerHTML = icon('theme');
$('syncBtn').innerHTML = icon('sync', 15) + '<span>Sync</span>';
$('themeBtn').onclick = () => { localStorage.setItem('praxis_theme', themePref() === 'dark' ? 'light' : 'dark'); applyPrefs(); };
$('syncBtn').onclick = doSync;
const closeDrawer = () => $('sidebar').classList.remove('open');
$('menuToggle').onclick = () => $('sidebar').classList.toggle('open');
if ($('scrim')) $('scrim').onclick = closeDrawer;
// Desktop: collapse the sidebar to an icon-only rail (persisted). Mobile keeps the drawer.
const NAV_KEY = 'praxis_nav_collapsed';
const applyNav = (collapsed) => {
  $('shell').classList.toggle('nav-collapsed', collapsed);
  const b = $('navCollapse'); if (b) { b.innerHTML = icon(collapsed ? 'chevronRight' : 'chevronLeft'); b.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar'; }
  // A second expand/collapse control that lives IN the rail, so you can always
  // expand the sidebar even when the topbar chevron is out of view.
  const rt = $('railToggle'); if (rt) { rt.innerHTML = icon(collapsed ? 'chevronRight' : 'chevronLeft', 16) + (collapsed ? '' : '<span>Collapse</span>'); rt.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar'; }
};
const toggleNav = () => { const c = !$('shell').classList.contains('nav-collapsed'); localStorage.setItem(NAV_KEY, c ? '1' : '0'); applyNav(c); };
applyNav(localStorage.getItem(NAV_KEY) === '1');
$('navCollapse').onclick = toggleNav;
if ($('railToggle')) $('railToggle').onclick = toggleNav;
applyPrefs();
// Boot-time chrome, not a view: it is issued before the first router() call, so without the
// opt-out the very next line would age it out and the version line would never fill in.
api('/api/health', { keepAcrossNav: true }).then((h) => { const v = $('verline'); if (v) v.textContent = `${h.profile || 'local'} · v0.3`; });
renderUserPick();
// replaceState, NOT location.hash: assigning the hash queues a hashchange, so a bare-URL
// first visit ran router() twice — once here and once from the queued event — firing every
// dashboard fetch twice against each other. replaceState makes the URL bookmarkable without
// announcing a navigation that never happened.
if (!location.hash) history.replaceState(null, '', '#/dashboard');
router();
// If a live interview/test was interrupted (e.g. a refresh), offer to resume it
// on top of whatever route loaded — you can't shed a session by reloading.
resumeActiveSession();
