'use strict';
// ── helpers ────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const view = () => $('view');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const activeUser = () => localStorage.getItem('praxis_user') || '';
// Cyber labs are kept OUT of the main (DSA/CP) streak & heatmap unless the user opts in.
const labsInStreak = () => localStorage.getItem('praxis_labs_in_streak') === '1';
function setActiveUser(id) { if (id) localStorage.setItem('praxis_user', String(id)); else localStorage.removeItem('praxis_user'); }
async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers);
  if (activeUser()) headers['X-Praxis-User'] = activeUser();
  if (opts.body) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(path, { ...opts, headers });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON (HTML error page, empty, timeout) */ }
    // Never swallow failures into {}: surface a real error string so callers' `r.error`
    // is meaningful (empty toasts / "undefined" messages came from returning {} here).
    if (!res.ok) return body && typeof body === 'object'
      ? { error: body.error || body.message || `${res.status} ${res.statusText}`, ...body }
      : { error: `${res.status} ${res.statusText || 'request failed'}` };
    return body ?? {};
  } catch (e) {
    return { error: 'Network error — could not reach the server.' + (e && e.message ? ` (${e.message})` : '') };
  }
}
const post = (p, b) => api(p, { method: 'POST', body: JSON.stringify(b || {}) });
const put = (p, b) => api(p, { method: 'PUT', body: JSON.stringify(b || {}) });
const del = (p) => api(p, { method: 'DELETE' });

let toastT;
function toast(msg, kind) {
  const t = $('toast'); t.innerHTML = (kind === 'ok' ? '✓ ' : kind === 'err' ? '✕ ' : '') + esc(msg);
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
  dsa: { icon: '⧉', color: '#37d693', label: 'DSA & Algorithms', short: 'DSA' },
  os: { icon: '❖', color: '#42b6ff', label: 'Operating Systems', short: 'OS' },
  dbms: { icon: '⛁', color: '#a98bff', label: 'Databases', short: 'DBMS' },
  cn: { icon: '⇄', color: '#f0b429', label: 'Computer Networks', short: 'Networks' },
  oop: { icon: '◈', color: '#f2545b', label: 'OOP & Design', short: 'OOP' },
  lang: { icon: '‹›', color: '#18b0b8', label: 'Languages', short: 'Languages' },
  cyber: { icon: '⌘', color: '#ff5f7e', label: 'Security', short: 'Security' },
  systemdesign: { icon: '▤', color: '#f59e2f', label: 'System Design', short: 'System Design' },
  'system-design': { icon: '▤', color: '#f59e2f', label: 'System Design', short: 'System Design' },
  webdev: { icon: '⬡', color: '#f472b6', label: 'Web Development', short: 'Web Dev' },
  devops: { icon: '⟳', color: '#38bdf8', label: 'DevOps & Cloud', short: 'DevOps' },
  aiml: { icon: '⊛', color: '#facc15', label: 'AI & Machine Learning', short: 'AI/ML' },
};
const dmeta = (d) => DOMAIN_META[d] || { icon: '▹', color: 'var(--accent)', label: humanize(d) };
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
function secHead(domain, count) { const m = dmeta(domain); return `<div class="sec-head" style="--dcol:${m.color}"><span class="di">${m.icon}</span> ${esc(m.label)}<span class="ln"></span>${count != null ? `<span class="ct">${count}</span>` : ''}</div>`; }
// CTF category identity for the Cyber Range (glyph + accent per challenge class).
const CYBER_CAT_META = {
  web: { icon: '◈', color: '#42b6ff', label: 'Web exploitation' },
  crypto: { icon: '⚿', color: '#a98bff', label: 'Cryptography' },
  forensics: { icon: '⚲', color: '#f0b429', label: 'Forensics' },
  reversing: { icon: '↺', color: '#f2545b', label: 'Reverse engineering' },
  mobile: { icon: '▤', color: '#3ddc84', label: 'Mobile / Android' },
  pwn: { icon: '⚡', color: '#ff5f7e', label: 'Binary / logic exploitation' },
  network: { icon: '⇄', color: '#18b0b8', label: 'Network / protocols' },
  recon: { icon: '⌖', color: '#56cfe1', label: 'Recon & enumeration' },
  osint: { icon: '⊙', color: '#37d693', label: 'OSINT / recon' },
  stego: { icon: '▦', color: '#b15cf0', label: 'Steganography' },
  cloud: { icon: '☁', color: '#3b82f6', label: 'Cloud misconfig' },
  webdev: { icon: '⬡', color: '#f472b6', label: 'Web dev' },
  devops: { icon: '⟳', color: '#38bdf8', label: 'DevOps' },
  ml: { icon: '⊛', color: '#facc15', label: 'Machine learning' },
  misc: { icon: '▹', color: '#9aa4b2', label: 'Misc' },
};
const cmeta = (c) => CYBER_CAT_META[c] || { icon: '▹', color: 'var(--accent)', label: c };
function secHeadC(cat, count) { const m = cmeta(cat); return `<div class="sec-head" style="--dcol:${m.color}"><span class="di">${m.icon}</span> ${esc(m.label)}<span class="ln"></span>${count != null ? `<span class="ct">${count} lab${count > 1 ? 's' : ''}</span>` : ''}</div>`; }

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

// ── markdown ─────────────────────────────────────────────────────────────
function md(src) {
  const lines = String(src || '').split('\n'); let html = '', inCode = false, list = null;
  const inl = (t) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const line of lines) {
    if (line.trim().startsWith('```')) { if (inCode) { html += '</code></pre>'; inCode = false; } else { closeList(); html += '<pre><code>'; inCode = true; } continue; }
    if (inCode) { html += esc(line) + '\n'; continue; }
    if (/^### /.test(line)) { closeList(); html += `<h3>${inl(line.slice(4))}</h3>`; }
    else if (/^## /.test(line)) { closeList(); html += `<h2>${inl(line.slice(3))}</h2>`; }
    else if (/^# /.test(line)) { closeList(); html += `<h1>${inl(line.slice(2))}</h1>`; }
    else if (/^\s*[-*] /.test(line)) { if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; } html += `<li>${inl(line.replace(/^\s*[-*] /, ''))}</li>`; }
    else if (/^\s*\d+\. /.test(line)) { if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; } html += `<li>${inl(line.replace(/^\s*\d+\. /, ''))}</li>`; }
    else if (line.trim() === '') closeList();
    else { closeList(); html += `<p>${inl(line)}</p>`; }
  }
  closeList(); if (inCode) html += '</code></pre>'; return html;
}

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
      <div class="reader-bar"><span class="mono faint">Article ${i + 1} / ${list.length}</span><span class="grow"></span><button class="icon-btn" id="rdrClose" aria-label="Close">✕</button></div>
      <div class="reader-scroll"><article class="reader wide"><h1 class="reader-h1">${esc(it.title)}</h1>${(it.topic || it.domain) ? `<div class="mono faint" style="font-size:.74rem;margin:0 0 14px">${esc(it.domain || '')}${it.topic ? ' · ' + esc(it.topic) : ''}</div>` : ''}${md(it.body || '')}</article></div>
      <div class="reader-nav"><button class="btn ghost" id="rdrPrev"${i <= 0 ? ' disabled' : ''}>← Prev</button><span class="grow"></span><span class="mono faint" style="font-size:.72rem">Esc to close · ← → to page</span><span class="grow"></span><button class="btn" id="rdrNext"${i >= list.length - 1 ? ' disabled' : ''}>Next →</button></div>
    </div>`;
    o.querySelector('.reader-scroll').scrollTop = 0;
    $('rdrClose').onclick = close; $('rdrPrev').onclick = () => go(-1); $('rdrNext').onclick = () => go(1);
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
  const d = await api('/api/users');
  const users = d.users || []; const curId = Number(activeUser()) || d.demoUserId;
  const cur = users.find((u) => u.id === curId) || users[0] || { displayName: 'Me', id: d.demoUserId };
  const initials = (cur.displayName || 'U').slice(0, 2).toUpperCase();
  el.innerHTML = `<button class="userpick-btn" id="upBtn"><span class="av">${esc(initials)}</span><span>${esc(cur.displayName)}</span><span class="dim">▾</span></button>`;
  $('upBtn').onclick = (e) => {
    e.stopPropagation();
    if (el.querySelector('.menu')) { el.querySelector('.menu').remove(); return; }
    const m = document.createElement('div'); m.className = 'menu';
    m.innerHTML = users.map((u) => `<div class="mi ${u.id === cur.id ? 'act' : ''}" data-sw="${u.id}"><span class="av" style="width:20px;height:20px;font-size:.62rem">${esc((u.displayName || 'U').slice(0, 2).toUpperCase())}</span><span>${esc(u.displayName)}</span><span class="dim" style="margin-left:auto;font-family:var(--mono);font-size:.7rem">${u.submissions} subs</span>${!u.isDemo ? `<span class="del" data-del="${u.id}" title="Delete profile">🗑</span>` : ''}</div>`).join('')
      + `<div class="sep"></div><div class="mi" id="newUser"><span>＋</span> New profile…</div>`;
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
      <div class="focus-glyph">◎</div>
      <div class="focus-txt"><div class="kicker">Plan your day</div><h2>Start today's plan</h2>
        <p class="dim">A focused daily track — problems to solve, revisions due, and reading tuned to your weak &amp; untouched topics.</p></div>
      <a class="btn" href="#/plan">◎ Start daily plan</a></div></section>
    <section class="stats mb">
      <div class="stat g"><div class="v">${ov.solvedCount ?? 0}</div><div class="l">Solved</div><div class="sub">${ov.acceptanceRate ?? 0}% acceptance</div></div>
      <div class="stat"><div class="v">${ov.totalSubmissions ?? 0}</div><div class="l">Submissions</div></div>
      <div class="stat w"><div class="v">${ov.currentStreak ?? 0}</div><div class="l">Streak</div><div class="sub">longest ${ov.longestStreak ?? 0}d</div></div>
      <div class="stat c"><div class="v">${ov.activeDays ?? 0}</div><div class="l">Active days</div></div>
    </section>
    <section class="card mb"><div class="card-head"><h2>Activity</h2><span class="row"><select id="hmRange" style="width:auto"></select><span class="pills"><span class="pill hmv" data-v="cal" title="Calendar view">▦</span><span class="pill hmv" data-v="months" title="Month-by-month">▤</span></span></span></div>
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
    <div class="pills mb" id="actSrc">${sources.map((s) => `<span class="chip click ${s.k === _actSrc ? 'on' : ''}" data-k="${esc(s.k)}">${s.k === 'all' ? '◍ ' : (s.k === 'lab' ? platBadge('lab') + ' ' : platBadge(s.k) + ' ')}${esc(s.label)}</span>`).join('')}</div>
    <section class="stats mb" id="actStats"></section>
    <section class="card mb"><div class="card-head"><h2 id="actTitle">Activity</h2><span class="pills"><span class="pill hmv" data-v="cal" title="Calendar view">▦</span><span class="pill hmv" data-v="months" title="Month-by-month">▤</span></span></div>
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
    <section class="card mb coach-card"><div class="card-head"><h2>◷ Contest coach</h2><span class="hint">${rec.count} in last ${rec.days}d · ${rec.total} all-time</span></div>
      <div class="card-body">
        <p class="dim" style="margin-top:0">${esc(coach.encouragement || '')}</p>
        <div class="coach-grid">
          ${coach.next ? `<div class="coach-slot"><div class="kicker">Next contest</div><div class="coach-main">${platBadge(coach.next.platform)} <span class="grow">${coach.next.url ? `<a href="${esc(coach.next.url)}" target="_blank" rel="noopener">${esc(coach.next.name)}</a>` : esc(coach.next.name)}</span></div><div class="mono faint" style="font-size:.74rem;margin-top:4px">${new Date(coach.next.startsAt).toLocaleString()} · <span style="color:var(--accent)">${relFuture(coach.next.startsInMs)}</span></div></div>` : ''}
          ${coach.virtual ? `<div class="coach-slot"><div class="kicker">Virtual round · timed practice</div><div class="coach-main">${platBadge(coach.virtual.platform)} <span class="grow"><a href="${esc(coach.virtual.url)}" target="_blank" rel="noopener">${esc(coach.virtual.name)}</a></span></div><div class="faint" style="font-size:.74rem;margin-top:4px">${esc(coach.virtual.why)}</div></div>` : ''}
        </div>
        ${(rec.list || []).length ? `<details style="margin-top:12px"><summary class="dim" style="cursor:pointer;font-size:.8rem">Recent participation (${rec.list.length})</summary><ul class="list" style="margin-top:6px">${rec.list.map((r) => `<li>${platBadge(r.platform)}<span class="grow">${esc(r.name)}</span>${r.delta != null ? `<span class="mono" style="color:${r.delta >= 0 ? 'var(--good)' : 'var(--crit)'}">${r.delta >= 0 ? '+' : ''}${r.delta}</span>` : ''}<span class="meta">${relPast(r.at)}</span></li>`).join('')}</ul></details>` : ''}
      </div></section>`;
  view().innerHTML = head('Contests', 'Every upcoming contest across platforms, soonest first — plus a coach that keeps your timed practice going.') + coachCard + `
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
  if ($('saveHint')) { $('saveHint').textContent = '💾 Save to history'; $('saveHint').disabled = false; }
  drawConvo();
  const card = $('chatCard'); if (card) window.scrollTo({ top: card.offsetTop - 70, behavior: 'smooth' });
  const fq = $('fuQ'); if (fq) fq.focus();
}
function mentorHistoryRows(items) {
  if (!items.length) return '<div class="empty">Nothing saved yet — chat with the mentor above and press "💾 Save to history" to keep it.</div>';
  return items.map((h) => `
    <div class="mh-item">
      <div class="row-link mh-row"><span class="badge medium">L${h.level}${h.revealed ? ' 🔓' : ''}</span>${platBadge(h.platform)}<span class="grow">${h.url ? `<a href="${esc(h.url)}" target="_blank" rel="noopener">${esc(mentorName(h))}</a>` : esc(mentorName(h))}</span><span class="meta">${esc(h.provider || '')} · ${relPast(h.at)}</span><button class="btn ghost sm" data-cont="${h.id}" title="Reload this chat and keep asking">↩ Continue</button><span class="del" data-delh="${h.id}" title="Delete this chat">🗑</span></div>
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
function suggBodyHtml(sugg) {
  const chips = (sugg.weaknesses || []).slice(0, 5).map((w) => `<span class="chip" title="${esc(w.why)}" style="color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent)">${esc(humanize(w.label))}</span>`).join('');
  const rows = (sugg.suggestions || []).map((s) => `<li><span class="diff dim">${s.rating != null ? s.rating : esc(humanize(s.difficulty || ''))}</span><span class="grow"><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a></span><span class="meta">${esc((s.tags || []).slice(0, 2).map(humanize).join(', '))}</span></li>`).join('');
  return `<p class="dim" style="font-size:.83rem;margin:0 0 6px">${esc(sugg.reason || '')}</p>
    ${chips ? `<div class="pills" style="margin:0 0 8px">${chips}</div>` : ''}
    <ul class="list">${rows || `<div class="empty">${esc(sugg.note || 'No suggestions right now.')}</div>`}</ul>
    ${sugg.methodology ? `<p class="faint" style="font-size:.72rem;margin:8px 0 0">ⓘ ${esc(sugg.methodology)}</p>` : ''}`;
}
async function loadSuggestions(p) {
  const el = $('suggBody'); if (!el) return;
  el.innerHTML = loading('Finding problems…');
  const sugg = await api('/api/mentor/suggestions?platform=' + encodeURIComponent(p));
  if ($('suggPlat')) $('suggPlat').innerHTML = platBadge(p);
  const el2 = $('suggBody'); if (el2) el2.innerHTML = suggBodyHtml(sugg);
}
async function vMentor(presetPlatform, presetProblem) {
  view().innerHTML = loading('Loading mentor…');
  const [profile, sugg, revs, ai, hist] = await Promise.all([api('/api/mentor/profile'), api('/api/mentor/suggestions?platform=codeforces'), api('/api/mentor/revisions'), api('/api/ai/status'), api('/api/mentor/history?limit=30')]);
  view().innerHTML = head('AI Mentor', `Personalized to how you think — hints, not spoilers.`, `<span class="chip">${esc(ai.provider)}${ai.provider === 'heuristic' ? ' · offline' : ' · ' + esc(ai.model || '')}</span>`) + `
    <section class="card mb"><div class="card-head"><h2>Learner profile</h2><span class="hint">${profile.dueRevisions || 0} revisions due</span></div>
      <div class="card-body"><p class="dim" style="color:var(--text)">${esc(profile.summary || 'Sync your platforms to build your profile.')}</p>
      <div class="pills" style="margin-top:10px">${(profile.strong || []).map((s) => `<span class="chip" style="color:var(--good);border-color:color-mix(in srgb,var(--good) 40%,transparent)">${esc(humanize(s.topic))}</span>`).join('')}</div></div></section>
    <section class="card mb" id="chatCard"><div class="card-head"><h2>Ask the mentor</h2><span class="hint">hints, not spoilers — follow up anytime</span></div><div class="card-body">
      <div class="row" style="align-items:flex-end">
        <div class="field"><label>Platform</label><select id="hp"><option>codeforces</option><option>atcoder</option><option>leetcode</option><option>gfg</option><option value="custom">✍ custom question</option></select></div>
        <div class="field" style="flex:1;min-width:160px" id="pidWrap"><label>Problem ID</label><input id="hpid" placeholder="e.g. 1934A · two-sum · 239 · a URL"></div>
        <div class="field"><label>Hint level</label><div class="pills" id="lv">${[0, 1, 2, 3, 4, 5].map((l) => `<span class="pill ${l === 0 ? 'on' : ''}" data-l="${l}">L${l}${l === 5 ? ' 🔓' : ''}</span>`).join('')}</div></div>
        <button class="btn" id="getHint">Get L0 hint</button></div>
      <div class="field" id="customWrap" style="display:none;margin-top:10px"><label>Your question</label><textarea id="customQ" class="editor" rows="4" placeholder="Paste the full problem / question text here — the mentor hints from exactly what you paste."></textarea></div>
      <details style="margin-top:10px"><summary class="dim" style="cursor:pointer;font-size:.8rem">＋ Attach your code (optional — enables L4 bug-spotting)</summary><textarea id="hcode" class="editor" rows="4" placeholder="paste your attempt" style="margin-top:8px"></textarea></details>
      <div class="chat" id="chat"><div class="bubble ai"><div class="who">Mentor</div>Pick a problem — or paste a custom question — and a hint level. I work out the full solution privately, then hint only as much as your level allows. Follow-ups <b>clarify at that same level</b> — raise the level to go deeper. You can also continue any saved chat below.</div></div>
      <div id="hintActions" style="margin-top:10px;display:none">
        <div class="row"><input id="fuQ" placeholder="Ask a clarification — stays at this level; raise the level to go deeper…" style="flex:1"><button class="btn sm" id="fuBtn">Ask</button></div>
        <div style="margin-top:6px"><button class="btn ghost sm" id="saveHint">💾 Save to history</button><span class="faint" style="font-size:.74rem;margin-left:8px" id="saveNote"></span></div>
      </div></div></section>
    <div class="grid g2 mb">
      <section class="card"><div class="card-head"><h2>Suggested problems</h2><span class="chip" id="suggPlat">${platBadge('codeforces')}</span></div><div class="card-body" id="suggBody">${suggBodyHtml(sugg)}</div></section>
      <section class="card"><div class="card-head"><h2>Revisions</h2><span class="hint">reveals · assisted solves · beyond-level ACs</span></div><div class="card-body" id="revBody">${(revs.revisions || []).length ? (revs.revisions).map((r) => `<div class="row-link">${r.platform ? platBadge(r.platform) : ''}<span class="badge medium">${esc(r.reason)}</span><span class="grow">${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name || r.itemId)} ↗</a>` : esc(r.name || r.itemId)}</span>${r.rating ? `<span class="diff dim">${r.rating}</span>` : ''}<span class="row" style="margin-left:auto"><button class="btn ghost sm rev" data-id="${esc(r.itemId)}" data-q="2">Again</button><button class="btn sm rev" data-id="${esc(r.itemId)}" data-q="5">Got it</button></span></div>`).join('') : '<div class="empty">Nothing due — your recent solves look genuinely earned. 👍</div>'}</div></section>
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
    const pinfo = r.problem && r.problem.name ? `${r.problem.name}${r.problem.tags && r.problem.tags.length ? ` [${r.problem.tags.slice(0, 4).join(', ')}]` : ''}` : '';
    convo = { platform: custom ? 'custom' : $('hp').value, problemId: (r.problem && r.problem.id) || pid,
      customText: custom ? cq : undefined, eventId: r.eventId, code: $('hcode').value || undefined, level: r.level,
      msgs: [{ role: 'assistant', head: `L${r.level}`, meta: `${r.provider}${pinfo ? ' · ' + pinfo : ''}`, content: r.hint }] };
    $('saveHint').textContent = '💾 Save to history'; $('saveHint').disabled = false;
    drawConvo();
    if (r.revealed) toast('Solution revealed — added to revisions.');
    if (autoSaveOn()) saveConvo(true);
  };
  $('fuBtn').onclick = async () => {
    const q = $('fuQ').value.trim(); if (!q || !convo) return;
    $('fuQ').value = ''; convo.msgs.push({ role: 'user', content: q }); drawConvo(true);
    const r = await post('/api/mentor/followup', { platform: convo.platform, problemId: convo.problemId, custom: convo.customText, question: q, level: convo.level,
      transcript: convo.msgs.slice(0, -1).map((m) => ({ role: m.role, content: m.content })) });
    convo.msgs.push({ role: 'assistant', content: r.answer || 'No answer — is the AI provider running?' });
    $('saveHint').textContent = '💾 Save to history'; $('saveHint').disabled = false;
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

// ── Learn ──
async function vLearn() {
  view().innerHTML = loading();
  const [tr, prog] = await Promise.all([api('/api/learn/tracks'), api('/api/learn/progress')]);
  const pByDom = {}; (prog.progress || []).forEach((p) => pByDom[p.domain] = p);
  const byDomain = {}; (tr.tracks || []).forEach((t) => (byDomain[t.domain] ??= []).push(t));
  view().innerHTML = head('Learn by doing', 'Practical tracks — understand it, then prove it in code.') +
    Object.entries(byDomain).map(([dom, tracks]) => { const m = dmeta(dom); return secHead(dom, tracks.length + ' track' + (tracks.length > 1 ? 's' : '')) + `<div class="tiles mb">${tracks.map((t) => { const pg = pByDom[t.domain] || { done: 0, total: t.lessons }; const pct = pg.total ? Math.round(pg.done / pg.total * 100) : 0; return `<div class="tile-card" data-slug="${esc(t.slug)}" style="--dcol:${m.color}"><span class="k"><span class="di">${m.icon}</span> ${esc(dmeta(dom).label)}</span><h3>${esc(t.title)}</h3><p>${esc(t.summary || '')}</p><div class="foot"><span class="mono faint" style="font-size:.72rem">${t.lessons} lessons</span>${pct > 0 ? `<span class="badge easy" style="margin-left:auto">${pct}%</span>` : '<span class="badge" style="margin-left:auto">start</span>'}</div><div class="pbar"><i style="width:${pct}%"></i></div></div>`; }).join('')}</div>`; }).join('');
  view().querySelectorAll('.tile-card').forEach((c) => c.onclick = () => location.hash = `#/learn/${c.dataset.slug}`);
}
async function vTrack(slug) {
  view().innerHTML = loading();
  const t = await api('/api/learn/tracks/' + slug);
  if (!t || t.error) { view().innerHTML = '<div class="empty">Track not found.</div>'; return; }
  const quizByLesson = {}; (t.quizzes || []).forEach((q) => { if (q.lesson_id) quizByLesson[q.lesson_id] = q; });
  view().innerHTML = `<span class="back" onclick="location.hash='#/learn'">← Learn</span>` + head(esc(t.title), esc(t.summary || '')) + `
    <section class="card"><div class="card-body" style="padding:6px 18px">${t.lessons.map((l) => `<div class="row-link" data-lesson="${l.id}"><span style="color:${l.completed ? 'var(--good)' : 'var(--faint)'}">${l.completed ? '✓' : '○'}</span><span class="grow">${esc(l.title)}</span><span class="meta">${esc(l.kind)}${quizByLesson[l.id] ? ' · quiz' : ''} · code</span></div>`).join('')}</div></section>
    ${(t.quizzes || []).filter((q) => !q.lesson_id).map((q) => `<button class="btn ghost quizbtn" data-q="${q.id}" style="margin-top:14px">Take quiz: ${esc(q.title)}</button>`).join(' ')}`;
  view().querySelectorAll('[data-lesson]').forEach((a) => a.onclick = () => location.hash = `#/lesson/${a.dataset.lesson}`);
  view().querySelectorAll('.quizbtn').forEach((b) => b.onclick = () => renderQuiz(b.dataset.q));
}
async function vLesson(id) {
  view().innerHTML = loading('Loading lesson…');
  const l = await api('/api/learn/lessons/' + id);
  if (!l || l.error) { view().innerHTML = '<div class="empty">Lesson not found.</div>'; return; }
  view().innerHTML = `<span class="back" onclick="history.back()">← Back</span>
    <article class="card pad reader wide mb">${md(l.body)}</article>
    <div class="row mb"><button class="btn" id="done">✓ Mark complete</button><button class="btn ghost" id="quizBtn">Take the quiz</button></div>
    <section class="card mb" id="practiceCard"><div class="card-head"><h2>◆ Practice this in code</h2><span class="hint">learn by doing</span></div><div class="card-body" id="practiceBody">${loading('Finding an exercise…')}</div></section>
    <section class="card mb" id="explainCard"><div class="card-head"><h2>✎ Explain it back</h2><span class="hint">Feynman check — prove you get it</span></div><div class="card-body">
      <p class="dim" style="margin-top:0">Explain this lesson's core idea in your own words. You'll be graded on what you nailed, your gaps, and any misconceptions — the fastest way to find out if you really understood it.</p>
      <textarea id="ebText" rows="4" placeholder="In my own words, this lesson is about…"></textarea>
      <div class="row" style="margin-top:10px"><button class="btn" id="ebBtn">Grade my explanation</button></div>
      <div id="ebOut" style="margin-top:12px"></div>
    </div></section>
    <div id="quizMount"></div>`;
  $('done').onclick = async () => { await post(`/api/learn/lessons/${id}/complete`); toast('Lesson complete!', 'ok'); };
  $('ebBtn').onclick = async () => {
    const text = $('ebText').value.trim(); if (text.length < 20) return toast('Write a couple of sentences first.', 'err');
    $('ebBtn').disabled = true; $('ebOut').innerHTML = '<span class="spinner"></span> grading…';
    const r = await post('/api/mentor/explain', { lessonId: Number(id), text });
    $('ebBtn').disabled = false;
    if (r.error) { $('ebOut').innerHTML = `<div class="banner warn">${esc(r.error)}</div>`; return; }
    const list = (a, label) => (a && a.length) ? `<div class="sec-head" style="margin:12px 2px 6px">${label}</div><ul class="list">${a.map((x) => `<li><span class="grow" style="white-space:normal">${esc(x)}</span></li>`).join('')}</ul>` : '';
    const sc = r.score ?? 0, col = sc >= 75 ? 'var(--good)' : sc >= 45 ? 'var(--warn)' : 'var(--crit)';
    $('ebOut').innerHTML = `<div class="banner ${sc >= 60 ? 'ok' : 'warn'}"><b style="font-size:1.25rem;color:${col}">${sc}/100</b><span class="grow" style="white-space:normal">${sc >= 75 ? 'Strong understanding.' : sc >= 45 ? 'Getting there — close the gaps below.' : 'Key ideas are missing — re-read and try again.'}</span></div>${list(r.strengths, '✓ You nailed')}${list(r.gaps, '△ Gaps')}${list(r.misconceptions, '✗ Misconceptions')}${r.followupQuestion ? `<div class="explain" style="margin-top:12px"><b>Follow-up:</b> ${esc(r.followupQuestion)}</div>` : ''}`;
  };
  // load matched exercise
  const ex = await api(`/api/learn/lessons/${id}/exercise`);
  const pb = $('practiceBody');
  if (ex && ex.exercise) {
    pb.innerHTML = `<p class="dim" style="margin-top:0">Reinforce this concept by solving a related <b>${esc(ex.language)}</b> problem:</p>
      <div class="row-link" onclick="location.hash='#/code/${esc(ex.exercise.slug)}'">${diffBadge(ex.exercise.difficulty)}<span class="grow">${esc(ex.exercise.title)}</span><span class="meta">solve →</span></div>
      <button class="btn ghost sm" id="genEx" style="margin-top:12px">✦ Generate a fresh problem for this lesson</button>`;
  } else {
    pb.innerHTML = `<p class="dim">No pre-made exercise matched. Generate one for this concept:</p><button class="btn" id="genEx">✦ Generate a coding problem</button>`;
  }
  const genBtn = $('genEx');
  if (genBtn) genBtn.onclick = async () => { genBtn.disabled = true; genBtn.innerHTML = '<span class="spinner"></span> generating…'; const r = await post(`/api/learn/lessons/${id}/exercise/generate`, {}); if (r.error) { toast(r.error, 'err'); genBtn.disabled = false; return; } toast('Generating in AI Studio — check back shortly'); pollJobToExercise(r.jobId, pb); };
  // quiz
  const tracks = await api('/api/learn/tracks/' + await slugForTrack(l.track_id));
  const quiz = (tracks.quizzes || []).find((q) => q.lesson_id === l.id);
  if (quiz) $('quizBtn').onclick = () => renderQuiz(quiz.id, 'quizMount'); else $('quizBtn').style.display = 'none';
}
async function pollJobToExercise(jobId, mount) {
  for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 3000)); const j = await api('/api/generate/jobs/' + jobId); if (['done', 'error', 'rejected'].includes(j.status)) { if (j.status === 'done' && j.result) { const slug = (typeof j.result === 'string' ? JSON.parse(j.result) : j.result).slug; mount.innerHTML = `<div class="banner ok">✓ Generated! <a href="#/code/${esc(slug)}">Open the exercise →</a></div>`; } else mount.innerHTML = `<div class="banner warn">Generation ${j.status}. Try again.</div>`; return; } }
}
const _slugCache = {};
async function slugForTrack(tid) { if (_slugCache[tid]) return _slugCache[tid]; const tr = await api('/api/learn/tracks'); for (const t of tr.tracks) { const d = await api('/api/learn/tracks/' + t.slug); if (d.id === tid) { _slugCache[tid] = t.slug; return t.slug; } } return tr.tracks[0]?.slug; }
async function renderQuiz(quizId, mountId) {
  const mount = mountId ? $(mountId) : view();
  const q = await api('/api/learn/quizzes/' + quizId); const ans = {};
  mount.innerHTML = `<section class="card pad" style="margin-top:14px"><h2 style="margin-bottom:6px">${esc(q.title)}</h2><div id="qb">${q.questions.map((x) => `<div class="q" data-i="${x.i}"><div class="prompt"><b>Q${x.i + 1}.</b> ${esc(x.prompt)}</div>${x.options.map((o, oi) => `<label class="opt" data-i="${x.i}" data-o="${oi}">${esc(o)}</label>`).join('')}</div>`).join('')}</div><button class="btn" id="subQ" style="margin-top:12px">Submit</button><div id="qres"></div></section>`;
  mount.querySelectorAll('.opt').forEach((o) => o.onclick = () => { ans[o.dataset.i] = +o.dataset.o; mount.querySelectorAll(`.opt[data-i="${o.dataset.i}"]`).forEach((x) => x.classList.toggle('sel', x === o)); });
  $('subQ').onclick = async () => { const arr = q.questions.map((x) => ans[x.i] ?? -1); const res = await post(`/api/learn/quizzes/${quizId}/submit`, { answers: arr }); res.review.forEach((r) => { mount.querySelectorAll(`.opt[data-i="${r.i}"]`).forEach((o) => { const oi = +o.dataset.o; if (oi === r.answer) o.classList.add('correct'); if (oi === r.chosen && !r.correct) o.classList.add('wrong'); }); const qd = mount.querySelector(`.q[data-i="${r.i}"]`); if (r.explain) qd.insertAdjacentHTML('beforeend', `<div class="explain">${esc(r.explain)}</div>`); }); $('qres').innerHTML = `<p class="mono" style="margin-top:12px">Score: <b style="color:${res.score >= 60 ? 'var(--good)' : 'var(--warn)'}">${res.score}%</b> (${res.correct}/${res.total})</p>`; toast(`Scored ${res.score}%`, 'ok'); };
}

// ── Code editor enhancements (Tab-to-indent + optional IDE syntax highlighting) ──
const IDE_ON = () => localStorage.getItem('praxis_ide_editor') === '1';
const HASH_COMMENT_LANGS = /^(python|bash|ruby|yaml|sh|perl|r)$/i;
const CODE_KW = /^(?:if|elif|else|for|while|do|switch|case|default|break|continue|return|def|function|func|class|struct|enum|interface|public|private|protected|static|final|void|int|long|short|float|double|char|bool|boolean|string|str|var|let|const|auto|new|delete|try|catch|except|finally|throw|throws|raise|import|from|package|namespace|using|include|print|println|printf|cout|cin|endl|std|None|nil|null|nullptr|true|false|True|False|and|or|not|in|is|lambda|yield|async|await|map|range|self|this|typedef|template|typename|virtual|override|with|as|pass|global)$/;
function highlightCode(src, lang) {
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
const SNIP = { python: 'n = int(input())\nprint(sum(range(1, n + 1)))', javascript: 'const n=+require("fs").readFileSync(0,"utf8").trim();\nconsole.log(n*n)', cpp: '#include<bits/stdc++.h>\nusing namespace std;\nint main(){int n;cin>>n;cout<<n*n<<"\\n";}', c: '#include<stdio.h>\nint main(){int n;scanf("%d",&n);printf("%d\\n",n*n);}', java: 'import java.util.*;\npublic class Main{public static void main(String[] a){Scanner s=new Scanner(System.in);System.out.println(s.nextInt());}}', go: 'package main\nimport "fmt"\nfunc main(){var n int;fmt.Scan(&n);fmt.Println(n)}', bash: 'read n\necho $((n*n))' };
const EXT = { python: 'py', javascript: 'js', typescript: 'ts', cpp: 'cpp', c: 'c', java: 'java', go: 'go', bash: 'sh', ruby: 'rb', rust: 'rs', php: 'php', csharp: 'cs', kotlin: 'kt' };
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
      <div class="ide-toolbar"><button class="btn sm" id="plRun">▶ Run</button><button class="btn ghost sm" id="plReset">↺ Reset</button>
        <span class="grow"></span><span class="ide-status ok" id="plStatus">ready · python</span></div>
      <div class="ide-term"><div class="ide-term-head"><span class="tdot" id="plDot"></span> Output</div><div class="term-out" id="plOut">▶ Run your code to see output here.</div></div>
    </section>
    <section class="card" id="exCard"><div class="card-head"><h2>Exercises <span class="hint" id="exCount">${(ex.exercises || []).length} available</span></h2></div>
      <div class="card-body" style="padding:10px 18px 16px">
        <div class="ex-toolbar">
          <input id="exSearch" placeholder="🔎 Search exercises — title, language…">
          <div class="segbar" id="exDiff"><span class="seg on" data-d="">All</span><span class="seg" data-d="easy">Beginner</span><span class="seg" data-d="medium">Intermediate</span><span class="seg" data-d="hard">Advanced</span></div>
          <select id="exLang" style="width:auto"><option value="">All languages</option>${L.map((l) => `<option>${l}</option>`).join('')}</select>
        </div>
        <div id="exList"></div>
      </div></section>`;
  enhanceEditor($('plCode'), $('plLang').value, { gutter: true });
  bindIdeToggles();
  const setLang = (l) => { $('plFile').textContent = 'scratch.' + ext(l); setStatus($('plStatus'), 'ready · ' + l, 'ok'); };
  setLang($('plLang').value);
  $('plLang').onchange = () => { const l = $('plLang').value; $('plCode').value = SNIP[l] ?? ''; enhanceEditor($('plCode'), l, { gutter: true }); setLang(l); };
  $('plReset').onclick = () => { $('plCode').value = SNIP[$('plLang').value] ?? ''; enhanceEditor($('plCode'), $('plLang').value, { gutter: true }); $('plOut').textContent = '▶ Run your code to see output here.'; setStatus($('plStatus'), 'reset · ' + $('plLang').value, 'ok'); };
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
    const lang = $('exLang').value;
    const items = allEx.filter((e) =>
      (!lang || e.language === lang) &&
      (!activeTier || tierOf(e.difficulty) === activeTier) &&
      (!q || `${e.title} ${e.language} ${e.difficulty}`.toLowerCase().includes(q)));
    $('exCount').textContent = `${items.length} exercise${items.length === 1 ? '' : 's'}`;
    // Ordered render plan: a group header, then its rows, per difficulty tier.
    const plan = [];
    for (const t of TIER_ORDER) {
      const g = items.filter((e) => tierOf(e.difficulty) === t).sort((a, b) => a.title.localeCompare(b.title));
      if (!g.length) continue;
      plan.push({ head: TIER_LABEL[t], col: TIER_COL[t], count: g.length });
      g.forEach((e) => plan.push({ ex: e }));
    }
    if (exIO) { exIO.disconnect(); exIO = null; }
    listEl.innerHTML = '';
    if (!plan.length) { listEl.innerHTML = `<div class="empty">No exercises match${q ? ' your search' : ''}.</div>`; return; }
    const nodeHtml = (n) => n.head
      ? `<div class="ex-group-head" style="--dcol:${n.col}">${esc(n.head)}<span class="ct">${n.count}</span></div>`
      : `<div class="row-link" data-ex="${esc(n.ex.slug)}">${platBadge(n.ex.language)}${diffBadge(n.ex.difficulty)}<span class="grow">${esc(n.ex.title)}</span>${n.ex.source === 'generated' ? '<span class="badge ai">AI</span>' : ''}<span class="meta">solve →</span></div>`;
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
  $('exLang').onchange = renderExercises;
  $('exDiff').querySelectorAll('.seg').forEach((s) => s.onclick = () => { activeTier = s.dataset.d; $('exDiff').querySelectorAll('.seg').forEach((x) => x.classList.toggle('on', x === s)); renderExercises(); });
}
const testBar = (results) => `<div class="testbar">${(results || []).map((x, i) => `<span class="tcell ${x.pass ? 'pass' : x.timedOut ? 'time' : 'fail'}" title="Test ${i + 1}: ${x.pass ? 'passed' : x.timedOut ? 'timed out' : 'failed'}">${x.pass ? '✓' : x.timedOut ? '⏱' : '✕'}</span>`).join('')}</div>`;
const DIFF_CLS = { beginner: 'easy', easy: 'easy', intermediate: 'medium', medium: 'medium', advanced: 'hard', hard: 'hard' };
const diffBadge = (d) => `<span class="badge ${DIFF_CLS[String(d).toLowerCase()] || ''}">${esc(humanize(d))}</span>`;
const fmtClock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
// Worked examples (Input → Output) like a LeetCode/GFG problem statement.
function samplesHtml(samples) {
  if (!(samples || []).length) return '';
  return `<div class="samples">${samples.map((s, i) => `<div class="sample"><div class="sample-h">Example ${i + 1}</div>
    <div class="io"><span class="io-lab">Input</span><pre>${esc(s.input || '(no input)')}</pre></div>
    <div class="io"><span class="io-lab">Output</span><pre>${esc(s.output)}</pre></div></div>`).join('')}</div>`;
}
async function vExercise(slug) {
  view().innerHTML = loading();
  const [e, langs] = await Promise.all([api('/api/code/exercises/' + slug), api('/api/code/languages')]);
  if (!e || e.error) { view().innerHTML = '<div class="empty">Exercise not found.</div>'; return; }
  // The judge compares stdin→stdout, so ANY supported language may be used to solve.
  const L = langs.languages || [e.language];
  const starterFor = (lang) => (lang === e.language && e.starter) ? e.starter : (SNIP[lang] ?? '');
  view().innerHTML = `<span class="back" onclick="location.hash='#/code'">← Code Lab</span>`
    + `<div class="prob-head"><h1>${esc(e.title)}</h1><div class="prob-meta">${diffBadge(e.difficulty)}<span class="chip">${platBadge(e.language)} ${esc(e.language)}</span><span class="chip">${e.num_tests} hidden tests</span><span class="chip">stdin → stdout</span></div></div>
    <div class="ide-split">
      <div class="prob-pane">
        <article class="card pad reader wide statement">${md(e.prompt)}</article>
        ${(e.samples || []).length ? `<section class="card mt"><div class="card-head"><h2>◧ Examples</h2><span class="hint">worked samples</span></div><div class="card-body">${samplesHtml(e.samples)}</div></section>` : ''}
        <section class="card mt"><div class="card-head"><h2>❂ Editorial</h2><span class="hint">gated — try it yourself first</span></div><div class="card-body">
          <button class="btn ghost sm" id="exGenEd">✦ Generate editorial</button>
          <div id="exEdOut" class="reader" style="margin-top:10px"></div>
          ${e.editorial ? `<details class="editorial" style="margin-top:10px"><summary>🔓 Reveal the reference solution (${esc(e.editorialLang || e.language)})</summary><p class="faint" style="font-size:.78rem;margin:8px 0">One correct approach — spoilers ahead. Yours can differ; the judge only checks output.</p><pre class="editorial-code"><code>${esc(e.editorial)}</code></pre></details>` : ''}
        </div></section>
      </div>
      <div><section class="ide">
        <div class="ide-tabbar"><span class="ide-dots"><i></i><i></i><i></i></span>
          <span class="ide-tab active"><span class="fdot">●</span> <span id="exFile">solution.${ext(e.language)}</span></span>
          <span class="ide-spacer"></span><span class="ide-timer" id="exTimer" title="Time on this problem">⏱ 0:00</span>${ideToggleHtml()}
          <select id="exLang">${L.map((l) => `<option${l === e.language ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="ide-body"><textarea id="exCode" class="editor" rows="18" spellcheck="false">${esc(starterFor(e.language))}</textarea></div>
        <details class="ide-stdin"><summary>custom stdin · for ▶ Run</summary><textarea id="exIn" rows="2" spellcheck="false" placeholder="fed to your program on ▶ Run (the judge uses hidden tests)"></textarea></details>
        <div class="ide-toolbar"><button class="btn ghost sm" id="exRun">▶ Run</button><button class="btn sm" id="exSub">⚑ Submit</button><button class="btn ghost sm" id="exReview">⚲ Review</button><button class="btn ghost sm" id="exReset">↺ Reset</button>
          <span class="grow"></span><span class="ide-status" id="exStatus">${e.num_tests} hidden tests</span></div>
        <div class="ide-term"><div class="ide-term-head"><span class="tdot" id="exDot"></span> <span id="exTermLabel">Console</span></div>
          <div id="exResult"></div><div class="term-out" id="exOut">▶ Run against your own stdin, or ⚑ Submit to the judge.</div></div>
      </section>
      <section class="card mt" id="exReviewCard" style="display:none"><div class="card-head"><h2>⚲ Code review</h2><span class="hint" id="exReviewProv"></span></div><div class="card-body reader" id="exReviewOut"></div></section>
      </div>
    </div>`;
  enhanceEditor($('exCode'), e.language, { gutter: true });
  bindIdeToggles();
  // Solve timer: counts up from when you open the problem; freezes when all tests pass.
  let exSeconds = 0, exTimerFrozen = false;
  if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
  pageTimer = setInterval(() => {
    if (exTimerFrozen) return;
    const t = $('exTimer'); if (!t) { clearInterval(pageTimer); pageTimer = null; return; }
    exSeconds++; t.textContent = '⏱ ' + fmtClock(exSeconds);
  }, 1000);
  // Switching language swaps in that language's starter snippet — unless you've written your own.
  let pristine = ($('exCode').value === starterFor(e.language));
  $('exCode').addEventListener('input', () => { pristine = false; });
  $('exLang').onchange = () => { const lang = $('exLang').value; if (pristine || !$('exCode').value.trim() || confirm('Replace your code with the ' + lang + ' starter?')) { $('exCode').value = starterFor(lang); pristine = true; } enhanceEditor($('exCode'), lang, { gutter: true }); $('exFile').textContent = 'solution.' + ext(lang); };
  $('exReset').onclick = () => { $('exCode').value = starterFor($('exLang').value); pristine = true; enhanceEditor($('exCode'), $('exLang').value, { gutter: true }); $('exResult').innerHTML = ''; $('exOut').textContent = 'Reset to starter.'; setStatus($('exStatus'), 'reset', 'ok'); };
  $('exGenEd').onclick = async () => { const b = $('exGenEd'); b.disabled = true; b.innerHTML = '<span class="spinner"></span> writing…'; $('exEdOut').innerHTML = ''; const r = await post(`/api/code/exercises/${slug}/editorial`, {}); b.disabled = false; b.innerHTML = '✦ Regenerate editorial'; if (r.error) { toast(r.error, 'err'); return; } $('exEdOut').innerHTML = md(r.editorial || '') + (r.provider === 'heuristic' ? '<p class="faint" style="font-size:.74rem">Template editorial — configure a local AI model for a tailored one.</p>' : ''); };
  $('exReview').onclick = async () => { const b = $('exReview'); b.disabled = true; b.innerHTML = '<span class="spinner"></span>'; $('exReviewCard').style.display = ''; $('exReviewOut').innerHTML = loading('reviewing your code…'); const r = await post('/api/code/review', { language: $('exLang').value, code: $('exCode').value, slug }); b.disabled = false; b.innerHTML = '⚲ Review'; if (r.error) { $('exReviewOut').innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; } $('exReviewProv').textContent = r.provider === 'ai' ? 'AI review' : 'heuristic checks'; $('exReviewOut').innerHTML = md(r.review || ''); };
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
async function vPractice() {
  view().innerHTML = loading();
  const c = await api('/api/practice/counts'); const counts = c.counts || [];
  const domains = [...new Set(counts.map((x) => x.domain))]; const total = counts.reduce((s, x) => s + x.count, 0);
  view().innerHTML = head('Practice', `Sharpen up with mixed questions at your level — ${total} in the bank.`) + `
    <section class="card mb"><div class="card-head"><h2>Start a set</h2></div><div class="card-body">
      <div class="row" style="align-items:flex-end">
        <div class="field"><label>Domain</label><select id="prDom"><option value="">All domains</option>${domains.map((d) => `<option value="${esc(d)}">${esc(dmeta(d).label)}</option>`).join('')}</select></div>
        <div class="field"><label>Difficulty</label><select id="prDiff"><option value="">All levels</option><option value="beginner">Beginner</option><option value="intermediate">Intermediate</option><option value="advanced">Advanced</option></select></div>
        <div class="field"><label>Questions</label><select id="prN"><option>5</option><option selected>10</option><option>15</option></select></div>
        <div class="field"><label>Mode</label><select id="prMode"><option value="open">Open (untimed)</option><option value="auto">Timed — auto</option><option value="custom">Timed — custom</option></select></div>
        <div class="field" id="prMinWrap" style="display:none"><label>Minutes</label><input id="prMin" type="number" min="1" max="180" value="15" style="width:90px"></div>
        <button class="btn" id="prStart">Start</button></div>
      <p class="faint" id="prModeHint" style="font-size:.76rem;margin:8px 0 0">Timed-auto assigns time by difficulty (60s/90s/120s per question). The test auto-submits when time runs out.</p>
      <div class="pills" style="margin-top:14px">${domains.map((d) => { const n = counts.filter((x) => x.domain === d).reduce((s, x) => s + x.count, 0); return `<span class="chip">${esc(domLabel(d))} · ${n}</span>`; }).join('')}</div></div></section>
    <div id="prMount"></div>`;
  $('prMode').onchange = () => { $('prMinWrap').style.display = $('prMode').value === 'custom' ? '' : 'none'; };
  $('prStart').onclick = async () => {
    const q = new URLSearchParams({ n: $('prN').value }); if ($('prDom').value) q.set('domain', $('prDom').value); if ($('prDiff').value) q.set('difficulty', $('prDiff').value);
    const r = await api('/api/practice?' + q); const qs = r.questions || [];
    const perQ = { beginner: 60, intermediate: 90, advanced: 120 };
    const mode = $('prMode').value;
    const totalSec = mode === 'custom' ? Math.max(60, (+$('prMin').value || 15) * 60)
      : mode === 'auto' ? qs.reduce((s, x) => s + (perQ[x.difficulty] || 75), 0) : 0;
    renderPractice(qs, { totalSec });
    if (totalSec) window.scrollTo(0, $('prMount').offsetTop - 60);
  };
}
function renderPractice(qs, opts = {}) {
  const m = $('prMount');
  if (!qs.length) { m.innerHTML = '<div class="empty">No questions match — try another filter or generate some in AI Studio.</div>'; return; }
  const ans = {};
  const totalSec = opts.totalSec || 0;
  let left = totalSec, timerH = null, done = false;
  const startAt = Date.now();
  const fmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  m.innerHTML = `<section class="card pad">
    <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px"><h2 style="margin:0">${qs.length} questions${totalSec ? ' · timed test' : ''}</h2>${totalSec ? `<span class="chip" id="prTimer" style="font-family:var(--mono)">⏱ ${fmt(left)}</span>` : ''}</div>
    <div>${qs.map((x, i) => `<div class="q" data-id="${x.id}"><div class="prompt"><b>Q${i + 1}.</b> <span class="chip">${esc(domLabel(x.domain))} · ${esc(humanize(x.difficulty))}</span> ${esc(x.prompt)}</div>${(x.options || []).map((o, oi) => `<label class="opt" data-id="${x.id}" data-o="${oi}">${esc(o)}</label>`).join('')}</div>`).join('')}</div>
    <button class="btn" id="prSub" style="margin-top:12px">Submit</button><div id="prRes"></div></section>`;
  m.querySelectorAll('.opt').forEach((o) => o.onclick = () => { if (done) return; ans[o.dataset.id] = +o.dataset.o; m.querySelectorAll(`.opt[data-id="${o.dataset.id}"]`).forEach((x) => x.classList.toggle('sel', x === o)); });
  const submit = async () => {
    if (done) return; done = true;
    if (timerH) { clearInterval(timerH); timerH = null; }
    const payload = qs.map((x) => ({ questionId: x.id, answer: ans[x.id] ?? -1 }));
    const res = await post('/api/practice/submit', { answers: payload });
    // Full learning review: every question gets its correct answer marked + explanation.
    res.review.forEach((r) => {
      m.querySelectorAll(`.opt[data-id="${r.questionId}"]`).forEach((o) => { const oi = +o.dataset.o; if (oi === r.answer) o.classList.add('correct'); if (oi === r.chosen && !r.correct) o.classList.add('wrong'); });
      const qd = m.querySelector(`.q[data-id="${r.questionId}"]`);
      if (qd && r.chosen === -1) qd.insertAdjacentHTML('beforeend', `<div class="explain" style="color:var(--warn)">Not answered — the correct option is highlighted.</div>`);
      if (qd && r.explain) qd.insertAdjacentHTML('beforeend', `<div class="explain">${esc(r.explain)}</div>`);
    });
    const usedSec = Math.round((Date.now() - startAt) / 1000);
    $('prRes').innerHTML = `<p class="mono" style="margin-top:12px">Score: <b style="color:${res.score >= 60 ? 'var(--good)' : 'var(--warn)'}">${res.score}%</b> (${res.correct}/${res.total}) · time ${fmt(usedSec)}${totalSec ? ' / ' + fmt(totalSec) : ''}</p><div id="prImprove"></div>`;
    toast(`Scored ${res.score}%`, 'ok');
    const wrongIds = new Set(res.review.filter((r) => !r.correct).map((r) => r.questionId));
    const wrongQs = qs.filter((x) => wrongIds.has(x.id));
    if (wrongQs.length) renderImprove(wrongQs);
  };
  $('prSub').onclick = submit;
  if (totalSec) {
    timerH = setInterval(() => {
      const t = $('prTimer'); if (!t) { clearInterval(timerH); return; }
      left--; t.textContent = `⏱ ${fmt(Math.max(0, left))}`;
      if (left <= Math.max(30, Math.round(totalSec * 0.1))) t.style.color = 'var(--crit)';
      if (left <= 0) { toast('Time is up — submitting your answers.'); submit(); }
    }, 1000);
  }
}
// After a test: recommend resources matched to the domains/topics the user got wrong.
async function renderImprove(wrongQs) {
  const mount = $('prImprove'); if (!mount) return;
  mount.innerHTML = '<div style="margin-top:12px"><span class="spinner"></span> finding resources for your weak spots…</div>';
  const byTopic = {}; wrongQs.forEach((q) => { const k = q.topic || q.domain; byTopic[k] = (byTopic[k] || 0) + 1; });
  const missed = Object.entries(byTopic).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} (${n})`).join(', ');
  const doms = [...new Set(wrongQs.map((q) => q.domain))].slice(0, 3);
  const topics = [...new Set(wrongQs.map((q) => String(q.topic || '').toLowerCase()).filter(Boolean))];
  const fetched = await Promise.all(doms.map((d) => api('/api/resources?domain=' + encodeURIComponent(d))));
  const all = fetched.flatMap((r) => r.resources || []);
  const topicHit = (x) => topics.some((t) => `${x.topic} ${x.title} ${x.note || ''}`.toLowerCase().includes(t));
  const picks = [...all.filter(topicHit), ...all.filter((x) => !topicHit(x))].slice(0, 6);
  const mt = $('prImprove'); if (!mt) return;
  mt.innerHTML = `<div style="margin-top:14px">
    <h3 style="font-size:.92rem;margin-bottom:2px">📚 To improve</h3>
    <p class="dim" style="font-size:.8rem;margin:0 0 8px">You missed: ${esc(missed)}. Work through these:</p>
    ${picks.length ? `<ul class="list">${picks.map((it) => `<li><span class="chip">${esc(it.kind)}</span><span class="grow">${it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener">${esc(it.title)}</a>` : `<a href="#/resources">${esc(it.title)}</a>`}${it.note ? `<div class="faint" style="font-size:.76rem;white-space:normal">${esc(it.note)}</div>` : ''}</span><span class="meta">${esc(it.topic || it.domain)}</span></li>`).join('')}</ul>` : `<p class="faint" style="font-size:.8rem">No matching resources yet — generate some in <a href="#/generate">AI Studio</a> (kind: web resources or text resource).</p>`}
  </div>`;
}

// ── Resources ──
async function vResources() {
  view().innerHTML = loading();
  const r = await api('/api/resources'); const domains = r.domains || []; const all = r.resources || [];
  let dom = '', q = '';
  view().innerHTML = head('Resources', 'Curated web references and AI-written notes for every topic.') + `
    <div class="row mb"><input id="resQ" placeholder="🔎 Search resources — title, topic, note…" style="flex:1;min-width:220px"></div>
    <div class="pills mb" id="rdoms"><span class="chip click on" data-d="">All</span>${domains.map((d) => `<span class="chip click" data-d="${esc(d.domain)}">${esc(domLabel(d.domain))} · ${d.count}</span>`).join('')}</div>
    <div id="resBody"></div>`;
  const resourceRow = (it) => {
    const isText = it.body && (it.kind === 'text' || !it.url);
    const title = isText
      ? `<a data-read="${it.id}" style="cursor:pointer">${esc(it.title)}</a>`
      : it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener">${esc(it.title)}</a>` : esc(it.title);
    return `<li style="flex-wrap:wrap"><span class="chip">${esc(humanize(it.kind))}</span><span class="grow">${title}${it.note ? `<div class="faint" style="font-size:.78rem;white-space:normal">${esc(it.note)}</div>` : ''}</span>${it.source === 'generated' ? '<span class="badge ai">AI</span>' : ''}<span class="meta">${isText ? 'read → · ' : ''}${esc(humanize(it.level))}</span></li>`;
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
  const [ai, jobs] = await Promise.all([api('/api/ai/status'), api('/api/generate/jobs')]);
  const off = ai.provider === 'heuristic';
  view().innerHTML = head('AI Studio', `Generate lessons, quizzes, practice, resources, exercises &amp; labs — locally with ${esc(ai.genModel || ai.provider)}.`, `<span class="chip">${esc(ai.provider)}</span>`) + `
    <section class="card mb"><div class="card-head"><h2>Ask the Library</h2><span class="hint">answers grounded in your own content, with citations</span></div><div class="card-body"><div class="row"><input id="ssQ" placeholder="ask a question — or search problems, lessons, labs, resources…" style="flex:1"><button class="btn" id="askBtn">✦ Ask</button><button class="btn ghost" id="ssBtn">Search</button></div><div id="ssOut" style="margin-top:10px"></div></div></section>
    <section class="card mb"><div class="card-head"><h2>Generate</h2></div><div class="card-body">
      <div class="row" style="align-items:flex-end">
        <div class="field"><label>Kind</label><select id="gKind">${Object.keys(GEN_FIELDS).map((k) => `<option value="${k}">${KIND_LABEL[k] || k}</option>`).join('')}</select></div>
        <div class="field" id="wDom"><label>Domain</label><select id="gDom"><option value="auto">✦ Auto-detect</option>${['dsa', 'os', 'dbms', 'cn', 'oop', 'lang', 'cyber', 'systemdesign', 'webdev', 'devops', 'aiml'].map((d) => `<option value="${d}">${esc(dmeta(d).label)}</option>`).join('')}</select></div>
        <div class="field" id="wLang" style="display:none"><label>Language</label><select id="gLang"><option>python</option><option>cpp</option><option>javascript</option><option>java</option><option>go</option><option>bash</option></select></div>
        <div class="field" id="wCat" style="display:none"><label>Category</label><select id="gCat"><option value="auto">✦ Auto-detect</option>${CYBER_CATEGORIES.map((c) => `<option value="${c[0]}">${c[1]}</option>`).join('')}</select></div>
        <div class="field" id="wMode" style="display:none"><label>Lab type</label><select id="gMode"><option value="guided">guided (walkthrough shown)</option><option value="practice">practice (solution gated)</option></select></div>
        <div class="field" style="flex:1;min-width:140px"><label>Topic</label><input id="gTopic" placeholder="e.g. dynamic programming"></div>
        <div class="field"><label>Difficulty</label><select id="gDiff">${['beginner', 'intermediate', 'advanced', 'easy', 'medium', 'hard'].map((d) => `<option value="${d}">${humanize(d)}</option>`).join('')}</select></div>
        <div class="field" id="wCount"><label>Count</label><select id="gCount"><option>4</option><option>5</option><option>6</option></select></div>
        <button class="btn" id="gBtn"${off ? ' disabled' : ''}>Generate</button></div>
      <p class="faint" style="font-size:.78rem;margin-top:8px">Jobs run locally on Ollama (one at a time). Labs are auto-exploited to validate before publishing — every category is delivered as an isolated, self-contained challenge.</p></div></section>
    <section class="card"><div class="card-head"><h2>Jobs</h2><button class="btn ghost sm" id="gRef">↻ Refresh</button></div><div class="card-body" style="padding:6px 18px"><div id="gJobs">${jobRows(jobs.jobs || [])}</div></div></section>`;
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
  const refresh = async () => { const j = await api('/api/generate/jobs'); if ($('gJobs')) { $('gJobs').innerHTML = jobRows(j.jobs || []); bindJobs(); } };
  bindJobs();
  $('gRef').onclick = refresh;
  $('ssBtn').onclick = async () => { const q = $('ssQ').value.trim(); if (!q) return; $('ssOut').innerHTML = '<span class="spinner"></span>'; const r = await api('/api/search?q=' + encodeURIComponent(q)); $('ssOut').innerHTML = (r.results || []).length ? `<ul class="list">${r.results.map((x) => `<li><span class="badge">${esc(x.sourceType)}</span><span class="grow">${esc(x.content || x.sourceId)}</span><span class="meta">${x.score}</span></li>`).join('')}</ul>` : '<div class="empty">No matches (embeddings may still be warming).</div>'; };
  $('askBtn').onclick = async () => {
    const q = $('ssQ').value.trim(); if (!q) return;
    $('ssOut').innerHTML = '<span class="spinner"></span> thinking…';
    const r = await post('/api/ask', { question: q });
    if (r.error) { $('ssOut').innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
    const cites = (r.citations || []).map((c) => `<li><span class="badge">${esc(c.sourceType)}</span><span class="grow">${c.link ? `<a href="${esc(c.link)}"${c.link.startsWith('#') ? '' : ' target="_blank" rel="noopener"'}>[${c.n}] ${esc(c.title)}</a>` : `[${c.n}] ${esc(c.title)}`}</span><span class="meta">${c.score}</span></li>`).join('');
    $('ssOut').innerHTML = `<div class="reader" style="max-width:none">${md(r.answer || '')}</div>${cites ? `<div class="sec-head" style="margin:14px 2px 8px">Sources</div><ul class="list">${cites}</ul>` : ''}`;
  };
  $('ssQ').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('askBtn').click(); } };
  pageTimer = setInterval(refresh, 6000);
}
function jobOpenHash(kind, result) {
  if (!result) return '';
  const r = typeof result === 'string' ? (() => { try { return JSON.parse(result); } catch { return {}; } })() : result;
  if (r.type === 'lesson' || kind === 'content') return r.id ? `#/lesson/${r.id}` : '#/learn';
  if (r.type === 'code_exercise' || kind === 'code_exercise') return r.slug ? `#/code/${r.slug}` : '#/code';
  if (r.type === 'lab' || kind === 'lab') return r.slug ? `#/cyber/${r.slug}` : '#/cyber';
  if (kind === 'quiz') return '#/learn';
  if (kind === 'practice') return '#/practice';
  if (kind === 'resources' || kind === 'resource_text') return '#/resources';
  return '';
}
function jobRows(jobs) {
  if (!jobs.length) return '<div class="empty">No jobs yet.</div>';
  const col = { done: 'var(--good)', error: 'var(--crit)', rejected: 'var(--warn)', running: 'var(--accent)', queued: 'var(--dim)' };
  return jobs.map((j) => {
    const spec = typeof j.spec === 'string' ? JSON.parse(j.spec || '{}') : (j.spec || {});
    const isFail = j.status === 'rejected' || j.status === 'error';
    const info = j.result ? (typeof j.result === 'string' ? j.result : JSON.stringify(j.result)) : (j.error || '');
    const open = j.status === 'done' ? jobOpenHash(j.kind, j.result) : '';
    const label = esc(spec.topic || spec.language || spec.category || spec.domain || '');
    // Failed jobs show their FULL reason wrapped inline (it used to be cut to 40 chars in a hover title).
    const errLine = isFail && j.error ? `<div class="faint" style="font-size:.76rem;white-space:normal;margin-top:3px;line-height:1.45">${esc(j.error)}</div>` : '';
    return `<div class="row-link"${open ? ` data-open="${open}"` : ' style="cursor:default"'} style="align-items:flex-start"><span class="vd" style="color:${col[j.status] || 'var(--dim)'};margin-top:1px">${esc(j.status)}${j.status === 'running' ? ' <span class="spinner"></span>' : ''}</span><span class="badge" style="margin-top:1px">${esc(j.kind)}</span><span class="grow" style="white-space:normal">${label}${errLine}</span><span class="meta">${open ? 'open →' : (isFail ? '' : esc(String(info).slice(0, 30)))}</span></div>`;
  }).join('');
}
function bindJobs() { view().querySelectorAll('#gJobs [data-open]').forEach((r) => r.onclick = () => location.hash = r.dataset.open); }
// Watch a lab-generation job to completion and surface the FULL outcome (labs were silently
// "queued" then rejected with a truncated, hidden reason).
async function pollLabJob(jobId) {
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const j = await api('/api/generate/jobs/' + jobId);
    if (!j || !j.status) continue;
    if (j.status === 'done') {
      let slug = null; try { const o = typeof j.result === 'string' ? JSON.parse(j.result) : j.result; slug = o && o.slug; } catch { /* ignore */ }
      toast(slug ? '✓ Lab published — open it from the Jobs list.' : '✓ Lab published!', 'ok');
      return;
    }
    if (j.status === 'rejected') { toast('Lab not published: ' + (j.error || 'it failed the automated exploit check. Try again or tweak the topic.'), 'err'); return; }
    if (j.status === 'error') { toast('Lab generation error: ' + (j.error || 'the AI/Docker backend was unavailable.'), 'err'); return; }
  }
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
    ${cyChips ? `<section class="card pad mb"><div class="pchips">${cyChips}</div></section>` : `<div class="banner warn mb" style="align-items:flex-start">🎯 New to cybersecurity? Start with the <a href="#/learn">learning tracks</a> and these labs. When you're ready, connect <b>CTFtime</b>, <b>TryHackMe</b> or <b>Hack The Box</b> in <a href="#/settings">Settings</a> to track your journey here.</div>`}
    <section class="card mb"><div class="card-head"><h2>Lab activity</h2><span class="hint">flags captured here — tracked separately from your coding streak</span></div>
      <div class="card-body"><div class="heatmap-wrap" id="cyhm"><div class="loading"><span class="spinner"></span></div></div>
        <div class="legend">Less <i style="background:var(--h0)"></i><i style="background:var(--h1)"></i><i style="background:var(--h2)"></i><i style="background:var(--h3)"></i><i style="background:var(--h4)"></i> More · <a href="#/settings">merge into main dashboard</a></div></div></section>
    ${(ov.ctfEvents || []).length ? `<section class="card mb"><div class="card-head"><h2>Upcoming CTFs</h2><span class="hint">ctftime.org</span></div><div class="card-body" style="padding:6px 18px"><ul class="list">${ov.ctfEvents.map((c) => `<li>${platBadge('ctftime')}<span class="grow">${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.name)}</a>` : esc(c.name)}</span><span class="meta" style="color:var(--accent)">${relFuture(c.startsInMs)}</span></li>`).join('')}</ul></div></section>` : ''}
    ${cyTracks.length ? `<h2 style="margin:8px 2px 0;font-size:1.08rem">Learning paths <span class="faint mono" style="font-size:.78rem;font-weight:400">${cyTracks.length} tracks · understand it, then own the lab</span></h2>
      <div class="tiles mb" style="margin-top:12px">${cyTracks.map((t) => `<div class="tile-card" data-track="${esc(t.slug)}" style="--dcol:#ff5f7e"><span class="k"><span class="di">⌘</span> Security track</span><h3>${esc(t.title.replace(/^Cybersecurity[\s:—-]*/i, ''))}</h3><p>${esc(t.summary || '')}</p><div class="foot"><span class="mono faint" style="font-size:.72rem">${t.lessons || 0} lessons</span><span class="badge" style="margin-left:auto">open →</span></div></div>`).join('')}</div>` : ''}
    <div class="banner warn mb">⚠️ Labs are intentionally vulnerable, run in isolated throwaway containers, and are for authorized learning &amp; CTF practice only.</div>
    ${(d.running || []).length ? `<section class="card mb"><div class="card-head"><h2>Running</h2></div><div class="card-body">${d.running.map((r) => `<div class="banner ok"><span class="pchip"><span class="dot"></span></span> ${esc(r.title)} → <a href="${esc(r.accessUrl)}" target="_blank" rel="noopener">${esc(r.accessUrl)}</a><button class="btn ghost sm stopLab" data-id="${r.instanceId}" style="margin-left:auto">Stop</button></div>`).join('')}</div></section>` : ''}
    ${labN ? `<h2 style="margin:10px 2px 0;font-size:1.08rem">Challenge labs <span class="faint mono" style="font-size:.78rem;font-weight:400">${labN} across ${Object.keys(cats).length} categories</span></h2>` : ''}
    ${Object.entries(cats).map(([cat, labs]) => { const m = cmeta(cat); return secHeadC(cat, labs.length) + `<div class="tiles mb">${labs.map((l) => `<div class="tile-card" data-slug="${esc(l.slug)}" style="--dcol:${m.color}"><span class="k"><span class="di">${m.icon}</span> ${esc(m.label)}</span><h3>${esc(l.title)}</h3><p>${esc(l.summary)}</p><div class="foot"><span class="badge ${l.difficulty}">${esc(l.difficulty)}</span><span class="badge">${l.points}pts</span>${l.mode === 'practice' ? '<span class="badge medium">practice</span>' : ''}${l.solved ? '<span class="badge easy">✓ solved</span>' : ''}${String(l.slug).startsWith('gen-') ? '<span class="badge ai">AI</span>' : ''}${l.mode === 'practice' ? `<button class="btn sm startTile" data-slug="${esc(l.slug)}" style="margin-left:auto">▶ Start</button>` : ''}</div></div>`).join('')}</div>`; }).join('')}`;
  animateStats();
  view().querySelectorAll('[data-track]').forEach((c) => c.onclick = () => location.hash = `#/learn/${c.dataset.track}`);
  view().querySelectorAll('.tile-card[data-slug]').forEach((c) => c.onclick = () => location.hash = `#/cyber/${c.dataset.slug}`);
  view().querySelectorAll('.startTile').forEach((b) => b.onclick = (e) => { e.stopPropagation(); _autostartLab = b.dataset.slug; location.hash = `#/cyber/${b.dataset.slug}`; });
  view().querySelectorAll('.stopLab').forEach((b) => b.onclick = async (e) => { e.stopPropagation(); await post(`/api/labs/instances/${b.dataset.id}/stop`); toast('Lab stopped'); vCyber(); });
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
  const solvedBadge = lab.solved ? '<span class="badge easy">✓ solved</span>' : '';
  const locked = practice && lab.briefLocked;
  view().innerHTML = `<span class="back" onclick="location.hash='#/cyber'">← Cyber Range</span>`
    + head(`${esc(lab.title)} ${modeBadge} ${solvedBadge}`, `${esc(lab.category)} · ${esc(lab.difficulty)} · ${lab.points} pts`,
        `<button class="btn" id="startLab">${running ? '↻ Restart' : '▶ Start lab'}</button>`)
    + `<div id="labAccess" class="mb"></div>`
    + (locked
        ? `<section class="card pad mb" style="text-align:center;padding:34px 20px"><p class="dim" style="max-width:520px;margin:0 auto 16px">🔒 This is a <b>practice challenge</b>. Start the lab to reveal the task — the walkthrough stays hidden until you explicitly ask for it.</p><button class="btn" id="startLab2">▶ Start challenge</button></section>`
        : `<div class="flag-row mb"><input id="flagIn" placeholder="praxis{...}"><button class="btn" id="subFlag">Submit flag</button></div>
           <article class="card pad reader wide mb">${md(practice ? (lab.brief || '') : lab.guide || '')}</article>`)
    + (practice && !locked
        ? `<section class="card"><div class="card-head"><h2>Solution</h2><span class="hint">gated — reveal only when you want it</span></div><div class="card-body" id="solBox">${
            lab.guide
              ? `<article class="reader wide">${md(lab.guide)}</article>`
              : `<p class="dim" style="margin-top:0">The full walkthrough is hidden so you can solve it yourself. Reveal it whenever you're ready.</p><button class="btn ghost" id="revealSol">🔓 Reveal solution</button>`
          }</div></section>`
        : '');

  const doStart = async (btn) => {
    btn.disabled = true; const old = btn.innerHTML; btn.innerHTML = '<span class="spinner"></span> provisioning…';
    const r = await post(`/api/labs/${slug}/start`, {});
    if (r.error) { btn.disabled = false; btn.innerHTML = old; return toast('Start failed: ' + r.error, 'err'); }
    toast(practice ? 'Challenge is live — the task is now shown.' : 'Lab is live — open the link and start hacking.', 'ok');
    await renderLab(slug); // re-render: brief becomes visible + live countdown starts
  };
  if ($('startLab')) $('startLab').onclick = () => doStart($('startLab'));
  if ($('startLab2')) $('startLab2').onclick = () => doStart($('startLab2'));
  if ($('subFlag')) $('subFlag').onclick = async () => { const flag = $('flagIn').value.trim(); if (!flag) return toast('Paste a flag first'); const r = await post(`/api/labs/${slug}/flag`, { flag }); if (r.correct) { toast(`✓ Correct! +${r.points} points`, 'ok'); renderLab(slug); } else toast('Not the flag — keep trying.', 'err'); };
  if ($('revealSol')) $('revealSol').onclick = async () => { if (!confirm('Reveal the full solution walkthrough? Try solving it yourself first.')) return; const r = await post(`/api/labs/${slug}/solution`, {}); $('solBox').innerHTML = `<article class="reader wide">${md((r && r.guide) || '')}</article>`; toast('Solution revealed'); };

  // Live time-remaining countdown while an instance is running.
  if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
  if (running && running.expiresAt) {
    const exp = new Date(running.expiresAt).getTime();
    const paint = () => {
      const box = $('labAccess'); if (!box) { if (pageTimer) { clearInterval(pageTimer); pageTimer = null; } return; }
      const ms = exp - Date.now();
      if (ms <= 0) { box.innerHTML = `<div class="banner warn">⏱ This lab session expired — start it again.</div>`; if (pageTimer) { clearInterval(pageTimer); pageTimer = null; } return; }
      const mm = Math.floor(ms / 60000), ss = Math.floor((ms % 60000) / 1000), warn = ms < 5 * 60000;
      box.innerHTML = `<div class="banner ok" style="align-items:center;gap:10px"><span class="pchip"><span class="dot"></span></span> Live at <a href="${esc(running.accessUrl)}" target="_blank" rel="noopener">${esc(running.accessUrl)}</a><span class="chip" style="margin-left:auto;font-family:var(--mono);color:${warn ? 'var(--crit)' : 'var(--accent)'}">⏱ ${mm}:${String(ss).padStart(2, '0')} left</span><button class="btn ghost sm" id="stopLabBtn">Stop</button></div>`;
      const sb = $('stopLabBtn'); if (sb) sb.onclick = async () => { await post(`/api/labs/instances/${running.instanceId}/stop`); toast('Lab stopped'); renderLab(slug); };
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
function platProgInner(pg) {
  if (!pg) return '';
  const chip = pg.syncing ? '<span class="prog-chip run"><span class="spinner sm"></span>fetching…</span>'
    : pg.status === 'error' ? '<span class="prog-chip err">error</span>'
    : pg.backfillDone ? '<span class="prog-chip done">✓ history complete</span>'
    : '<span class="prog-chip">idle</span>';
  const sub = `<span class="prog-label">${pg.stored} submissions${pg.target ? ` · ${pg.target} solved` : ''}</span>`;
  let code = '';
  if (pg.codeCapable) {
    const pct = pg.codeTarget ? Math.round((pg.codeFilled / pg.codeTarget) * 100) : 0;
    code = `<div class="prog-row"><span class="prog-label">code ${pg.codeFilled}/${pg.codeTarget}</span><div class="prog-track"><span class="prog-fill${pct >= 100 ? ' full' : ''}" style="width:${pct}%"></span></div><span class="prog-label">${pct}%</span></div>`;
  }
  return `${sub}${code}${chip}`;
}
const platProgHtml = (pg) => `<div class="plat-prog" data-p="${esc(pg.platform)}">${platProgInner(pg)}</div>`;
async function refreshPlatProgress() {
  if (!location.hash.startsWith('#/settings')) return;
  const r = await api('/api/platforms/progress'); if (r.error) return;
  let running = false;
  (r.platforms || []).forEach((pg) => { const el = view().querySelector(`.plat-prog[data-p="${pg.platform}"]`); if (el) el.innerHTML = platProgInner(pg); if (pg.syncing) running = true; });
  if (running) setTimeout(refreshPlatProgress, 3000);
}
async function vSettings() {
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
  view().innerHTML = head('Settings', 'Connect platforms, manage profiles, and check your setup.') + `
    <section class="card mb"><div class="card-head"><h2>Connected platforms</h2><span class="row" style="gap:6px">${anyCodeCapable ? '<button class="btn ghost sm" id="fetchCode" title="Import submission source code (AtCoder public; Codeforces uses your pasted cookie)">⤓ Fetch code</button>' : ''}<button class="btn ghost sm" id="syncAll">↻ Sync all</button></span></div><div class="card-body">
      ${(plat.connected || []).map((p) => { const canCookie = ['optional', 'recommended', 'required'].includes(plat.info?.[p.platform]?.cookie) && p.authTier < 3; return `<div class="row-link"><span class="pchip"><span class="dot ${p.status !== 'ok' ? 'err' : ''}"></span>${platBadge(p.platform)}</span><span>${esc(p.handle)}</span>${p.authTier >= 3 ? '<span class="badge easy">🍪 cookie</span>' : ''}${p.solvedCount != null ? `<span class="badge">${p.solvedCount} solved</span>` : ''}${p.rating != null ? `<span class="diff" style="color:${rankColor(p.rating)}">${p.rating}</span>` : ''}<span class="meta">${p.lastSyncedAt ? relPast(p.lastSyncedAt) : 'never'}</span>${canCookie ? `<button class="btn ghost sm addCookie" data-p="${esc(p.platform)}" data-h="${esc(p.handle)}" title="Optional — unlock submission source code / richer detail for the AI mentor. Solved counts &amp; heatmap already work without it." style="margin-left:auto">${plat.info?.[p.platform]?.auth === 'login' ? '🔑 Add login' : '🍪 Add cookie'}</button>` : ''}<button class="btn danger sm disc" data-p="${esc(p.platform)}"${canCookie ? '' : ' style="margin-left:auto"'}>Disconnect</button></div>${progMap[p.platform] ? platProgHtml(progMap[p.platform]) : ''}`; }).join('') || '<div class="empty">No platforms yet.</div>'}
      ${(plat.connected || []).some((p) => ['optional', 'recommended', 'required'].includes(plat.info?.[p.platform]?.cookie) && p.authTier < 3) ? '<p class="faint" style="font-size:.76rem;margin:10px 2px 0">🍪 <b>Add cookie</b> imports every past submission with its source code (powers the AI mentor\'s bug-spotting). Your solved counts, ratings and activity heatmap are already complete without it.</p>' : ''}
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
      </div></section>

    <section class="card mb"><div class="card-head"><h2>Profiles</h2><button class="btn ghost sm" id="newProf">＋ New profile</button></div><div class="card-body">
      ${(users.users || []).map((u) => `<div class="row-link"><span class="pchip"><span class="av" style="width:20px;height:20px;font-size:.62rem">${esc((u.displayName || 'U').slice(0, 2).toUpperCase())}</span></span><span class="grow"><b>${esc(u.displayName)}</b> ${u.id === (Number(activeUser()) || users.demoUserId) ? '<span class="badge easy">active</span>' : ''}${u.isDemo ? '<span class="badge">default</span>' : ''}</span><span class="meta">${u.submissions} subs · ${u.platforms} platforms</span>${u.id !== (Number(activeUser()) || users.demoUserId) ? `<button class="btn ghost sm swU" data-id="${u.id}">Switch</button>` : ''}${!u.isDemo ? `<button class="btn danger sm delU" data-id="${u.id}">Delete</button>` : ''}</div>`).join('')}</div></section>

    <section class="card mb"><div class="card-head"><h2>Preferences</h2></div><div class="card-body">
      ${prefRow('prefAutoSave', 'Auto-save AI-mentor exchanges', 'Keep every mentor hint in your history automatically. Off by default — hints are otherwise kept only when you press “💾 Save to history”.', { checked: localStorage.getItem('praxis_autosave_hints') === '1' })}
      ${prefRow('prefLabsStreak', 'Count Cyber Range labs in my streak', 'Include cyber labs in your main dashboard streak &amp; heatmap. Off by default — labs are tracked separately in the Cyber Range so they don\'t mix with your DSA/CP activity.', { checked: labsInStreak() })}
      ${prefRow('prefTagCrosscheck', 'LLM tag cross-check', ccDesc, { checked: !!S.llmTagCrosscheck, disabled: !aiOn })}
      ${prefRow('prefAskLibrary', 'AI: Ask the Library', 'Grounded Q&amp;A over your own lessons, labs &amp; resources with citations (in AI Studio). On by default — turn off to reduce AI usage.', { checked: S.aiAskLibrary !== false, disabled: !aiOn })}
      ${prefRow('prefExplainBack', 'AI: Explain-Back (Feynman check)', 'On any lesson, explain the idea in your own words and get graded on gaps &amp; misconceptions. On by default — turn off to reduce AI usage.', { checked: S.aiExplainBack !== false, disabled: !aiOn })}
    </div></section>

    <section class="card"><div class="card-head"><h2>System</h2></div><div class="card-body"><ul class="list">
      <li><span class="grow">AI provider</span><span class="meta">${esc(ai.provider)} · ${esc(ai.model)} · embeddings: ${esc(ai.embeddings || '—')}</span></li>
      <li><span class="grow">Deployment profile</span><span class="meta">${esc(health.profile)}</span></li>
      <li><span class="grow">Database</span><span class="meta">MySQL (switchable → Postgres)</span></li>
    </ul></div></section>`;
  $('prefAutoSave').onchange = () => { if ($('prefAutoSave').checked) localStorage.setItem('praxis_autosave_hints', '1'); else localStorage.removeItem('praxis_autosave_hints'); toast('Preference saved', 'ok'); };
  $('prefLabsStreak').onchange = () => { if ($('prefLabsStreak').checked) localStorage.setItem('praxis_labs_in_streak', '1'); else localStorage.removeItem('praxis_labs_in_streak'); toast('Preference saved — reflected on the dashboard', 'ok'); };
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
  const pinfo = plat.info || {};
  const syncForm = () => {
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
  $('np').onchange = syncForm; syncForm();
  view().querySelectorAll('.addCookie').forEach((b) => b.onclick = () => {
    $('np').value = b.dataset.p; $('nh').value = b.dataset.h; syncForm();
    const w = $('cookieWrap'); if (w) { w.style.display = ''; }
    $('ntok')?.focus();
    $('ntok')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast(pinfo[b.dataset.p]?.auth === 'login' ? 'Enter your email + password, then Connect' : 'Paste your session cookie, then Connect to import source code', 'ok');
  });
  $('addPlat').onclick = async () => {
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
    toast('Connected — syncing in background…', 'ok'); await post('/api/sync', { max: 300 }); vSettings();
  };
  $('syncAll').onclick = async (e) => { e.target.disabled = true; e.target.innerHTML = '<span class="spinner"></span>'; refreshPlatProgress(); await post('/api/sync', { max: 500 }); toast('Synced', 'ok'); vSettings(); };
  if ($('fetchCode')) $('fetchCode').onclick = async (e) => { e.target.disabled = true; await post('/api/platforms/code-backfill', {}); e.target.disabled = false; toast('Fetching source code in the background…', 'ok'); setTimeout(refreshPlatProgress, 700); };
  refreshPlatProgress(); // reflect any job already running in the background
  view().querySelectorAll('.disc').forEach((b) => b.onclick = async () => { await del('/api/platforms/' + b.dataset.p); toast('Disconnected'); vSettings(); });
  $('newProf').onclick = async () => { const name = prompt('New profile name:'); if (!name) return; const r = await post('/api/users', { displayName: name }); if (r.id) { setActiveUser(r.id); renderUserPick(); vSettings(); toast('Profile created', 'ok'); } };
  view().querySelectorAll('.swU').forEach((b) => b.onclick = () => { setActiveUser(b.dataset.id); renderUserPick(); toast('Switched'); vSettings(); });
  view().querySelectorAll('.delU').forEach((b) => b.onclick = async () => { if (!confirm('Delete this profile and all its data?')) return; await del('/api/users/' + b.dataset.id); if (Number(activeUser()) === Number(b.dataset.id)) setActiveUser(''); renderUserPick(); vSettings(); toast('Deleted', 'ok'); });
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
  const transferCard = transfers.length ? `<section class="card mb"><div class="card-head"><h2>⇄ Cross-platform practice</h2><span class="hint">transfer a pattern you know to another platform</span></div>
    <div class="card-body"><ul class="list">${transfers.map((t) => `<li><span class="chip">${esc(humanize(t.tag))}</span><span class="grow">${platBadge(t.from.platform)} <span class="faint">${esc(t.from.name)}</span> <span style="color:var(--dim)">→</span> ${platBadge(t.to.platform)} ${t.to.url ? `<a href="${esc(t.to.url)}" target="_blank" rel="noopener">${esc(t.to.name)}</a>` : esc(t.to.name)}</span>${t.to.rating ? `<span class="diff dim">${t.to.rating}</span>` : t.to.difficulty ? `<span class="diff dim">${esc(t.to.difficulty)}</span>` : ''}</li>`).join('')}</ul></div></section>` : '';
  view().innerHTML = head('Topic Coverage', 'Every core DSA/CP topic — what you\'ve genuinely solved vs. never touched. Gaps feed your daily plan &amp; suggestions.') + `
    <section class="stats mb">
      <div class="stat g"><div class="v">${s.percent}%</div><div class="l">Curriculum covered</div><div class="sub">${s.strong + s.learning}/${s.total} topics</div></div>
      <div class="stat"><div class="v">${s.strong}</div><div class="l">Strong</div></div>
      <div class="stat w"><div class="v">${s.weak}</div><div class="l">Weak spots</div></div>
      <div class="stat c"><div class="v">${s.untouched}</div><div class="l">Untouched</div></div>
    </section>
    <section class="card mb"><div class="card-body"><div class="cov-mini">${covBar(s)}</div></div></section>
    ${transferCard}
    ${(c.groups || []).map((g) => `<div class="sec-head" style="--dcol:var(--accent)"><span class="di">▹</span> ${esc(g.group)}<span class="ln"></span><span class="ct">${g.topics.filter((t) => t.status !== 'untouched').length}/${g.topics.length}</span></div>
      <div class="cov-grid mb">${g.topics.map((t) => `<div class="cov-cell ${t.status}" title="${esc(t.status)} · ${t.solved} solved"><span class="ct-dot"></span><span class="ct-label">${esc(t.label)}</span>${t.solved ? `<span class="ct-n mono">${t.solved}</span>` : ''}</div>`).join('')}</div>`).join('')}
    <p class="faint" style="font-size:.76rem;margin-top:8px">Coverage is computed from the topic tags of problems you've solved — richest for Codeforces (which tags every problem). LeetCode/AtCoder don't expose tags on submissions, so a LeetCode-heavy history can under-report until the AI Mentor enriches those problems.</p>`;
  animateStats();
}

// ── Roadmap (month → week → day hierarchy, all visible) ──
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function monthLabel(period) { const [y, m] = String(period).split('-').map(Number); return `${MONTH_NAMES[(m || 1) - 1]} ${y}`; }
async function vRoadmap() {
  view().innerHTML = loading('Building your roadmap…');
  const [r, pm] = await Promise.all([api('/api/roadmap'), api('/api/roadmap/postmortem')]);
  if (r.error) { view().innerHTML = head('Roadmap', '') + `<div class="empty">${esc(r.error)}</div>`; return; }
  const m = r.month, g = m.goal || {};
  const weekCard = (w) => { const active = w.period === r.activeWeekKey; return `
    <div class="week-card${active ? ' active' : ''}">
      <div class="week-head"><span class="mono faint">${esc(w.period)}${active ? ' · this week' : ''}</span><span class="badge">${w.targetSolves} solves</span></div>
      <h3>${esc(w.theme)}</h3>
      <div class="pills" style="margin:6px 0">${(w.topics || []).map((t) => `<span class="chip">${esc(t.label)}</span>`).join('') || '<span class="faint mono" style="font-size:.74rem">consolidation</span>'}</div>
      ${active && (r.activeWeek.contests || []).length ? `<div class="faint" style="font-size:.76rem;margin-top:4px">◷ ${r.activeWeek.contests.map((c) => esc(c.name)).join(', ')}</div>` : ''}
      ${active ? '<a class="btn ghost sm" href="#/plan" style="margin-top:8px">Today\'s track →</a>' : ''}
    </div>`; };
  view().innerHTML = head('Roadmap', 'Your month → week → day plan. The weekly theme drives today\'s track; everything is visible so you steer your own trajectory.',
    `<button class="btn ghost sm" id="rmRegen">↻ Regenerate</button>`) + `
    <section class="card mb focus-card"><div class="card-body focus-body">
      <div class="focus-glyph">◆</div>
      <div class="focus-txt"><div class="kicker">${esc(monthLabel(m.period))} · monthly goal</div>
        <h2>Coverage ${g.fromCoverage ?? 0}% → ${g.targetCoverage ?? 0}%</h2>
        <p class="dim">${esc(g.note || '')}${g.targetSolves ? ` Target: ~${g.targetSolves} solves this month.` : ''}</p>
        ${m.coachNote ? `<p style="margin-top:8px;color:var(--violet)">“${esc(m.coachNote)}”</p>` : ''}</div>
    </div></section>
    <div class="mb"><div class="cov-mini">${covBar(m.coverage || {})}</div></div>
    <h2 style="margin:12px 2px 4px;font-size:1.08rem">This month, week by week <span class="faint mono" style="font-size:.78rem;font-weight:400">${(m.weeks || []).length} weeks · today derives from the active one</span></h2>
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
  $('rmRegen').onclick = async () => { $('rmRegen').disabled = true; $('rmRegen').innerHTML = '<span class="spinner"></span>'; await post('/api/roadmap/regenerate'); toast('Roadmap regenerated', 'ok'); vRoadmap(); };
}

// A per-day checklist checkbox persisted in localStorage (keyed by plan date + item key).
const planKey = (date, k) => `praxis_plan_${date}_${k}`;
function planChk(date, k) { const on = localStorage.getItem(planKey(date, k)) === '1'; return `<span class="pchk${on ? ' on' : ''}" data-chk="${esc(k)}" role="checkbox" aria-checked="${on}" tabindex="0">${on ? '✓' : ''}</span>`; }
async function vPlan() {
  view().innerHTML = loading('Building today\'s plan…');
  const p = await api('/api/plan');
  if (p.error) { view().innerHTML = head('Daily Plan', '') + `<div class="empty">${esc(p.error)}</div>`; return; }
  const D = p.date;
  const solveItems = (p.solve || []).map((s, i) => ({ k: 'solve' + i, s }));
  const reviseItems = (p.revise || []).map((r, i) => ({ k: 'revise' + i, r }));
  const readItems = (p.read || []).map((r, i) => ({ k: 'read' + i, r }));
  view().innerHTML = head('Today', `Your plan for ${esc(D)} — one focused rep across solve · revise · read · drill.`,
    `<span class="chip">🔥 ${p.streak} day streak</span><span class="chip">${p.coverage ? p.coverage.percent + '% covered' : ''}</span>`) + `
    ${p.focus ? `<section class="card mb focus-card"><div class="card-body focus-body">
        <div class="focus-glyph">◎</div>
        <div class="focus-txt"><div class="kicker">Today's focus${p.focus.untouched ? ' · <span style="color:var(--warn)">new topic</span>' : ''}${p.focus.derivedFromWeek ? ' · <a href="#/roadmap" style="color:var(--violet)">from this week\'s plan ◆</a>' : ''}</div>
          <h2>${esc(p.focus.label)}</h2><p class="dim">${esc(p.focus.why)}</p>
          ${(p.focus.also || []).length ? `<div class="pills" style="margin-top:8px">${p.focus.also.map((a) => `<span class="chip">${esc(a.label)}${a.untouched ? ' ·new' : ''}</span>`).join('')}</div>` : ''}</div>
        <a class="btn" href="${(p.solve && p.solve[0]) ? `#/mentor/${esc(p.solve[0].platform)}/${encodeURIComponent(p.solve[0].id)}` : '#/mentor'}">Get a hint →</a></div></section>` : ''}
    <div class="plan-prog mb"><div class="plan-prog-bar"><i id="planBar"></i></div><span class="mono faint" id="planProg"></span></div>
    <div class="plan-grid">
      <section class="card"><div class="card-head"><h2>◇ Solve</h2><span class="hint">${solveItems.length} at your level</span></div>
        <div class="card-body" style="padding:6px 18px"><ul class="list">${solveItems.map(({ k, s }) => `<li>${planChk(D, k)}<span class="diff dim">${s.rating || s.difficulty || ''}</span><span class="grow"><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a></span>${platBadge(s.platform)}<a class="hintlink" href="#/mentor/${esc(s.platform)}/${encodeURIComponent(s.id)}" title="Get a hint for this exact problem">💡 hint</a></li>`).join('') || '<div class="empty">Connect a platform for picks.</div>'}</ul></div></section>
      <section class="card"><div class="card-head"><h2>↻ Revise</h2><span class="hint">spaced-repetition due</span></div>
        <div class="card-body" style="padding:6px 18px">${reviseItems.length ? `<ul class="list">${reviseItems.map(({ k, r }) => `<li>${planChk(D, k)}<span class="badge medium">${esc(r.reason || 'review')}</span><span class="grow">${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name || r.itemId)}</a>` : esc(r.name || r.itemId)}</span></li>`).join('')}</ul>` : '<div class="empty">Nothing due — recent solves look earned. 👍</div>'}</div></section>
      <section class="card"><div class="card-head"><h2>❏ Read</h2><span class="hint">${p.focus ? 'for ' + esc(p.focus.label) : 'today'}</span></div>
        <div class="card-body" style="padding:6px 18px"><ul class="list">${readItems.map(({ k, r }) => `<li>${planChk(D, k)}<span class="chip">${esc(r.kind)}</span><span class="grow">${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a>` : `<a href="#/resources">${esc(r.title)}</a>`}</span></li>`).join('') || '<div class="empty">No reading matched.</div>'}${p.learnTrack ? `<li><span class="chip">track</span><span class="grow"><a href="#/learn/${esc(p.learnTrack.slug)}">${esc(p.learnTrack.title)}</a></span></li>` : ''}</ul></div></section>
      <section class="card"><div class="card-head"><h2>◈ Drill</h2><span class="hint">keep fundamentals sharp</span></div>
        <div class="card-body"><p class="dim" style="margin-top:0">${p.drill.count} ${esc(p.drill.difficulty)} DSA questions — a quick timed set.</p><a class="btn ghost" href="#/practice">Start a practice set →</a></div></section>
    </div>
    <section class="card" style="margin-top:16px"><div class="card-head"><h2>Coverage</h2><a href="#/coverage">full topic map →</a></div><div class="card-body"><div class="cov-mini">${covBar(p.coverage || {})}</div></div></section>`;
  // Checklist: persist ticks per day + update the progress bar.
  const allKeys = [...solveItems, ...reviseItems, ...readItems].map((x) => x.k);
  const updateProg = () => {
    const done = allKeys.filter((k) => localStorage.getItem(planKey(D, k)) === '1').length;
    const pct = allKeys.length ? Math.round(done / allKeys.length * 100) : 0;
    if ($('planBar')) $('planBar').style.width = pct + '%';
    if ($('planProg')) $('planProg').textContent = `${done}/${allKeys.length} done today`;
    if (done && done === allKeys.length) toast('Daily plan complete — nice work! 🔥', 'ok');
  };
  const toggle = (el) => { const k = el.dataset.chk, on = localStorage.getItem(planKey(D, k)) !== '1'; localStorage.setItem(planKey(D, k), on ? '1' : '0'); el.classList.toggle('on', on); el.textContent = on ? '✓' : ''; el.setAttribute('aria-checked', on); updateProg(); };
  view().querySelectorAll('.pchk').forEach((el) => { el.onclick = () => toggle(el); el.onkeydown = (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(el); } }; });
  updateProg();
}

// ── Interview mode ──
// _iv = { mode:'code'|'whiteboard', problem?, exercise?, msgs, seconds, done, hints, lastSubmit, lang }
let _iv = null;
const IV_LANGS = ['python', 'cpp', 'java', 'javascript', 'go', 'c'];
const ivBubble = (m) => m.role === 'user'
  ? `<div class="bubble me"><div class="who">You</div>${esc(m.content)}</div>`
  : `<div class="bubble ai"><div class="who">Interviewer</div>${md(m.content)}</div>`;
function drawIvChat(thinking) { const c = $('ivChat'); if (!c || !_iv) return; c.innerHTML = _iv.msgs.map(ivBubble).join('') + (thinking ? '<div class="bubble ai"><span class="spinner"></span> thinking…</div>' : ''); c.scrollTop = c.scrollHeight; }
function renderInterview() {
  const code = _iv.mode === 'code';
  const obj = code ? _iv.exercise : _iv.problem;
  const title = obj.title || obj.name || 'Problem';
  const meta = code
    ? `${diffBadge(_iv.exercise.difficulty || 'medium')}<span class="chip">${_iv.exercise.num_tests} hidden tests</span><span class="chip">stdin → stdout</span>`
    : `${(_iv.problem.tags || []).map((t) => `<span class="chip">${esc(t)}</span>`).join('')}${_iv.problem.url ? `<a class="btn ghost sm" href="${esc(_iv.problem.url)}" target="_blank" rel="noopener">Open problem ↗</a>` : ''}`;
  const pad = code
    ? `<section class="card mt"><div class="card-head"><h2>◧ Problem</h2><span class="hint">code playground — run &amp; submit</span></div><div class="card-body"><article class="reader wide statement">${md(_iv.exercise.prompt || '')}</article>${(_iv.exercise.samples || []).length ? samplesHtml(_iv.exercise.samples) : ''}</div></section>
       <section class="ide mt">
         <div class="ide-tabbar"><span class="ide-dots"><i></i><i></i><i></i></span><span class="ide-tab active"><span class="fdot">●</span> <span id="ivFile">solution.${ext(_iv.lang)}</span></span><span class="ide-spacer"></span>${ideToggleHtml()}<select id="ivLang">${IV_LANGS.map((l) => `<option${l === _iv.lang ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
         <div class="ide-body"><textarea id="ivCode" class="editor" rows="14" spellcheck="false">${esc(_iv.exercise.starter || SNIP[_iv.lang] || '')}</textarea></div>
         <details class="ide-stdin"><summary>custom stdin · for ▶ Run</summary><textarea id="ivIn" rows="2" spellcheck="false"></textarea></details>
         <div class="ide-toolbar"><button class="btn ghost sm" id="ivRun">▶ Run</button><button class="btn sm" id="ivSubmit">⚑ Submit</button><span class="grow"></span><span class="ide-status" id="ivStatus">${_iv.exercise.num_tests} hidden tests</span></div>
         <div class="ide-term"><div class="ide-term-head"><span class="tdot" id="ivDot"></span> <span id="ivTermLabel">Console</span></div><div id="ivTestRes"></div><div class="term-out" id="ivOut">▶ Run a sample, or ⚑ Submit to the judge.</div></div>
       </section>`
    : `<div class="mt"><div class="row" style="justify-content:space-between;align-items:center;margin-bottom:6px"><span class="mono faint" style="font-size:.7rem;letter-spacing:.1em">WHITEBOARD · notes / pseudocode (no run)</span><select id="ivLang" style="width:auto">${IV_LANGS.map((l) => `<option${l === _iv.lang ? ' selected' : ''}>${l}</option>`).join('')}</select></div><textarea id="ivCode" class="editor" rows="12" spellcheck="false" placeholder="Sketch your approach / pseudocode here — highlighting only, like a shared doc. The interviewer and the final evaluation can see it."></textarea></div>`;
  $('ivMount').innerHTML = `
    <section class="card mb"><div class="card-head"><h2>${esc(title)}</h2><span class="row"><span id="ivClock" class="chip mono">⏱ ${fmtClock(_iv.seconds)}</span><span class="chip">${code ? '💻 coding round' : '🧑‍🏫 whiteboard round'}</span></span></div>
      <div class="card-body">${meta ? `<div class="pills mb">${meta}</div>` : ''}
        <div class="chat" id="ivChat">${_iv.msgs.map(ivBubble).join('')}</div>
        <div class="row" style="margin-top:10px"><input id="ivMsg" placeholder="Explain your approach, ask a question…" style="flex:1"><button class="btn sm" id="ivSend">Reply</button><button class="btn ghost sm" id="ivHint">💡 Hint</button></div>
      </div></section>
    ${pad}
    <div style="margin:14px 0"><button class="btn" id="ivEval">✓ Finish &amp; evaluate</button></div>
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
    if (text) { _iv.msgs.push({ role: 'user', content: text }); box.value = ''; }
    drawIvChat(true);
    const r = await post('/api/interview/turn', { problem: obj, transcript: _iv.msgs, message: text || '(asks for a hint)', wantHint: !!wantHint, code: ivCode() });
    _iv.msgs.push({ role: 'assistant', content: r.text || '…' }); drawIvChat();
  };
  $('ivSend').onclick = () => send(false);
  $('ivHint').onclick = () => send(true);
  $('ivMsg').onkeydown = (e) => { if (e.key === 'Enter') $('ivSend').click(); };
  $('ivEval').onclick = async () => {
    _iv.done = true; if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
    $('ivResult').innerHTML = loading('analyzing your interview…');
    const r = await post('/api/interview/evaluate', { problem: obj, transcript: _iv.msgs, code: ivCode(), hintCount: _iv.hints || 0, submit: _iv.lastSubmit || null });
    if (r.error) { $('ivResult').innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
    const bar = (label, v) => `<div class="score-row"><span class="s-lab">${label}</span><span class="s-track"><i style="width:${(v || 0) * 10}%;background:${(v || 0) >= 7 ? 'linear-gradient(90deg,var(--good),var(--cyan))' : (v || 0) >= 4 ? 'var(--warn)' : 'var(--crit)'}"></i></span><span class="s-num mono">${v}/10</span></div>`;
    const vcol = { strong: 'var(--good)', mixed: 'var(--warn)', weak: 'var(--crit)' }[r.verdict] || 'var(--dim)';
    const lst = (items, cls, icon) => (items && items.length) ? `<ul class="list" style="margin-top:4px">${items.map((x) => `<li style="padding:5px 4px"><span style="color:${cls}">${icon}</span><span class="grow" style="white-space:normal">${esc(x)}</span></li>`).join('')}</ul>` : '';
    $('ivResult').innerHTML = `<section class="card"><div class="card-head"><h2>Scorecard <span class="badge" style="color:${vcol};border-color:color-mix(in srgb,${vcol} 45%,transparent)">${esc(r.verdict || '')}</span></h2><span class="chip">${esc(r.provider === 'ai' ? 'AI evaluation' : 'heuristic')} · ${fmtClock(_iv.seconds)}${_iv.lastSubmit ? ' · judge ' + _iv.lastSubmit.passed + '/' + _iv.lastSubmit.total : ''}</span></div><div class="card-body">
      <div class="score-grid">${bar('Correctness', r.correctness)}${bar('Approach', r.approach)}${bar('Communication', r.communication)}${bar('Overall', r.overall)}</div>
      <p style="margin:12px 0 0;color:var(--text)">${esc(r.feedback || '')}</p>
      ${(r.mistakes && r.mistakes.length) ? `<div style="margin-top:10px"><div class="mono faint" style="font-size:.72rem;letter-spacing:.08em">WHAT TO FIX</div>${lst(r.mistakes, 'var(--crit)', '✕')}</div>` : ''}
      ${(r.strengths && r.strengths.length) ? `<div style="margin-top:6px"><div class="mono faint" style="font-size:.72rem;letter-spacing:.08em">STRENGTHS</div>${lst(r.strengths, 'var(--good)', '✓')}</div>` : ''}
      <button class="btn ghost sm" id="ivAgain" style="margin-top:12px">↻ New interview</button>
    </div></section>`;
    $('ivAgain').onclick = () => { _iv = null; vInterview(); };
  };
}
async function vInterview() {
  _iv = null;
  view().innerHTML = head('Interview mode', 'A mock technical interview — talk through your approach, take hints when truly stuck, and get an honest, analytical scorecard.') + `
    <section class="card mb"><div class="card-body">
      <div class="row" style="align-items:flex-end">
        <div class="field"><label>Platform</label><select id="ivPlat"><option>codeforces</option><option>leetcode</option><option>atcoder</option><option>gfg</option></select></div>
        <div class="field"><label>Format</label><select id="ivPad"><option value="auto">Auto — like a real interview</option><option value="code">Code playground (run + tests)</option><option value="whiteboard">Whiteboard (notes only)</option></select></div>
        <button class="btn" id="ivStart">▶ Start interview</button></div>
      <p class="faint" style="font-size:.78rem;margin-top:8px"><b>Code playground</b> = a real judge: run against samples/your own stdin and Submit to hidden tests. <b>Whiteboard</b> = a highlighting notes pad, no run. <b>Auto</b> picks one, like real interviews. The final scorecard is honest — it names what you got wrong.</p>
    </div></section>
    <div id="ivMount"></div>`;
  $('ivPad').value = localStorage.getItem('praxis_iv_pad') || 'auto';
  $('ivPad').onchange = () => localStorage.setItem('praxis_iv_pad', $('ivPad').value);
  $('ivStart').onclick = async () => {
    $('ivStart').disabled = true; $('ivStart').innerHTML = '<span class="spinner"></span> setting up…';
    const r = await post('/api/interview/start', { platform: $('ivPlat').value, mode: $('ivPad').value });
    $('ivStart').disabled = false; $('ivStart').innerHTML = '▶ Start interview';
    if (r.error) return toast(r.error, 'err');
    const mode = r.mode === 'code' ? 'code' : 'whiteboard';
    _iv = { mode, problem: r.problem || null, exercise: r.exercise || null, msgs: [{ role: 'assistant', content: (r.opening && r.opening.text) || 'Let\'s begin.' }], seconds: 0, done: false, hints: 0, lastSubmit: null, lang: (r.exercise && r.exercise.language) || 'python' };
    renderInterview();
    if (pageTimer) clearInterval(pageTimer);
    pageTimer = setInterval(() => { if (!_iv || _iv.done) return; _iv.seconds++; const t = $('ivClock'); if (t) t.textContent = '⏱ ' + fmtClock(_iv.seconds); }, 1000);
  };
}

// ── sync ──
async function doSync() {
  const b = $('syncBtn'); b.disabled = true; const old = b.textContent; b.innerHTML = '<span class="spinner"></span>';
  const r = await post('/api/sync', { max: 500 });
  b.disabled = false; b.textContent = old;
  toast('Synced: ' + (r.summaries || []).map((s) => `${s.platform} ${s.submissions}`).join(', '), 'ok');
  router();
}

// ── router ──
const CRUMB = { dashboard: 'Dashboard', roadmap: 'Roadmap', plan: 'Daily Plan', activity: 'Activity', contests: 'Contests', learn: 'Learn', coverage: 'Coverage', code: 'Code Lab', practice: 'Practice', resources: 'Resources', mentor: 'AI Mentor', interview: 'Interview', generate: 'AI Studio', cyber: 'Cyber Range', settings: 'Settings', lesson: 'Lesson' };
let pageTimer = null;
function router() {
  if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
  rpStart();
  const hash = location.hash || '#/dashboard'; const parts = hash.slice(2).split('/'); const v = parts[0] || 'dashboard';
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === v));
  $('crumbs').innerHTML = `<span class="mono faint">~/</span><b>${(CRUMB[v] || 'Dashboard').toLowerCase()}</b>`;
  $('sidebar').classList.remove('open');
  const routes = {
    dashboard: vDashboard, roadmap: vRoadmap, plan: vPlan, coverage: vCoverage, activity: vActivity, contests: vContests, mentor: () => vMentor(parts[1], parts.slice(2).join('/')), interview: vInterview, practice: vPractice, resources: vResources, generate: vGenerate, settings: vSettings,
    learn: () => parts[1] ? vTrack(parts[1]) : vLearn(), lesson: () => vLesson(parts[1]),
    code: () => parts[1] ? vExercise(parts[1]) : vCode(), cyber: () => parts[1] ? vLab(parts[1]) : vCyber(),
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
$('themeBtn').onclick = () => { const cur = document.documentElement.getAttribute('data-theme'); const next = cur === 'dark' ? 'light' : 'dark'; document.documentElement.setAttribute('data-theme', next); localStorage.setItem('praxis_theme', next); };
$('syncBtn').onclick = doSync;
$('menuToggle').onclick = () => $('sidebar').classList.toggle('open');
// Desktop: collapse the sidebar to an icon-only rail (persisted). Mobile keeps the drawer.
const NAV_KEY = 'praxis_nav_collapsed';
const applyNav = (collapsed) => {
  $('shell').classList.toggle('nav-collapsed', collapsed);
  const b = $('navCollapse'); if (b) { b.innerHTML = collapsed ? '»' : '«'; b.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar'; }
};
applyNav(localStorage.getItem(NAV_KEY) === '1');
$('navCollapse').onclick = () => { const c = !$('shell').classList.contains('nav-collapsed'); localStorage.setItem(NAV_KEY, c ? '1' : '0'); applyNav(c); };
if (localStorage.getItem('praxis_theme')) document.documentElement.setAttribute('data-theme', localStorage.getItem('praxis_theme'));
api('/api/health').then((h) => { const v = $('verline'); if (v) v.textContent = `${h.profile || 'local'} · v0.3`; });
renderUserPick();
if (!location.hash) location.hash = '#/dashboard';
router();
