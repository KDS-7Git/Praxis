// Design tokens, transcribed from the dark theme in apps/web/styles.css (`:root`).
//
// These are duplicated rather than imported because a React Native StyleSheet
// cannot read CSS custom properties. Keep them in step with styles.css by hand:
// the WebView screens render with the real CSS, so any drift here shows up as a
// seam between a native screen and the embedded one.
export const C = {
  bg: '#0a0e14',
  surface: '#111620',
  surface2: '#161c28',
  surface3: '#1c2432',
  line: '#232c3b',
  line2: '#2e3a4d',
  text: '#e7eef7',
  dim: '#98a4b6',
  faint: '#5f6b7e',
  accent: '#37d693',
  accent2: '#25b87b',
  accentSoft: 'rgba(55,214,147,.12)',
  accentLine: 'rgba(55,214,147,.35)',
  violet: '#a98bff',
  cyan: '#42b6ff',
  good: '#3ecf7a',
  warn: '#f0b429',
  crit: '#f2545b',
  critSoft: 'rgba(242,84,91,.12)',
};

export const R = { sm: 8, md: 12, lg: 16 };

// Codeforces-style rating ramp (--r-* in styles.css).
const RAMP = [
  [1200, '#9aa4b2'],
  [1400, '#41b06a'],
  [1600, '#18b0b8'],
  [1900, '#3b82f6'],
  [2100, '#b15cf0'],
  [2400, '#f59e2f'],
];
export function rankColor(r) {
  if (r == null) return C.dim;
  for (const [ceil, col] of RAMP) if (r < ceil) return col;
  return '#f14b52';
}

// Per-platform accent, mirroring `platColor` in apps/web/app.js.
export const platColor = {
  codeforces: '#3b82f6',
  atcoder: '#f59e2f',
  leetcode: '#f0b429',
  github: '#98a4b6',
  gfg: '#3ecf7a',
  lab: '#a98bff',
};

export const platTint = (p) => platColor[String(p || '').toLowerCase()] || C.accent;

// `Inter` / `JetBrains Mono` are the web faces. Expo Go has neither bundled, so
// native falls back to the platform UI face and its monospace companion; the
// weights and sizes below are what carry the family resemblance.
export const MONO = { android: 'monospace', ios: 'Menlo', default: 'monospace' };
