// ── The drawing kit every figure form shares ─────────────────────────────────
//
// Why this file exists: a 7B model cannot do geometry. Asked for "a latency
// distribution with p50/p95/p99 marked", it produced four rounded boxes joined by
// arrows labelled "distribution", "long tail", "right" — because the only thing the
// prompt ever taught it was a boxes-and-arrows flowchart, and every readability rule
// it was given pushed it back there. Measured on the shipped corpus: 787 stored
// figures, 8 out of 8 fresh generations copied the same flowchart template, and half
// the stored ones fail our own readability lint.
//
// So the split changed. The model decides WHAT to show (semantics — it is good at
// that) and returns small JSON. Code decides WHERE everything sits (geometry — the
// model is hopeless at it) and emits the TikZ. Nothing downstream has to guess, and
// an emitter cannot draw two boxes on top of each other because the coordinates are
// computed, not imagined.
//
// Everything here is measured, not assumed. The character widths below were taken
// off a real compile at \small in Computer Modern (20×'W' = 6.836cm, 20 lowercase =
// 3.228cm, 20×'i' = 1.961cm), because a box sized from a guessed width is exactly
// how a label ends up hanging out of its own frame.

/** Hard canvas budget. Wider than this and the reader is scrolling a phone sideways. */
export const CANVAS_W = 14;
/** Taller than this and the figure no longer fits one screen next to its caption. */
export const CANVAS_H = 10;

// ── Palette ──────────────────────────────────────────────────────────────────
// Figures sit on a near-white plate in BOTH themes (.fig-slot is #fbfcfe / #fff),
// so this is a light-background palette: dark ink, hairline rules, pale fills.
//
// The fills are ordered by lightness as well as hue, so the set survives being
// printed in grayscale or read by someone who does not separate red from green —
// the difference between two bands is never carried by hue alone.
export const PALETTE = {
  ink: '14181D',      // body text and strong strokes
  mute: '687380',     // secondary text, axis labels, units
  line: 'B9C2CC',     // hairline borders and rules
  grid: 'E3E8ED',     // grid lines behind content
  paper: 'FFFFFF',    // knockout fill, for a shape that must hide what is under it
  warn: 'B4451F',     // the one attention colour: breach, failure, the bad branch
  ok: '2E7D46',
} as const;

/**
 * The categorical fills, paired light/strong. `light` fills a shape, `strong` draws
 * its emphasis (a bar's value, an arrow, a marked point) — using them together is
 * what keeps a bar chart legible when the bars are pale.
 *
 * Five is the cap on purpose. Past five categories a reader stops decoding a legend
 * and starts guessing, so a form that needs a sixth should be split, not recoloured.
 */
export const SERIES = [
  { light: 'E7EFFB', strong: '2F6FB5' }, // blue
  { light: 'E6F5EA', strong: '2E7D46' }, // green
  { light: 'FDF0E0', strong: 'A9641A' }, // amber
  { light: 'F4EAF6', strong: '77468C' }, // violet
  { light: 'EDEFF1', strong: '5A636D' }, // slate
] as const;

/** Series index, wrapped — an emitter never has to bounds-check a colour. */
export const series = (i: number) => SERIES[((i % SERIES.length) + SERIES.length) % SERIES.length];

// ── LaTeX escaping ───────────────────────────────────────────────────────────
// Model-authored strings go straight into node text, so every one of them is
// untrusted LaTeX. Getting this wrong is not cosmetic: a bare `_` is a hard compile
// error, and a bare `>` silently typesets as the inverted mark `¿` (that one shipped
// — "Inside <script> Tag" reached readers as "Inside ¡script¿ Tag").
//
// ONE pass, one table. A chain of `.replace()` calls looks equivalent and is not: escaping
// the backslash first emits `\textbackslash{}`, and the next rule in the chain then escapes
// the braces inside that replacement, so `\write18` came out as `\textbackslash\{\}write18`
// — typeset as a literal "\{}". Still safe, still wrong. A single character-class replace
// never re-scans what it just wrote.
const TEX_MAP: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '&': '\\&', '%': '\\%', '$': '\\$', '#': '\\#', '_': '\\_', '{': '\\{', '}': '\\}',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}',
  '<': '\\textless{}',
  '>': '\\textgreater{}',
  '|': '\\textbar{}',
};

/**
 * Escape one model-supplied string for LaTeX text mode.
 *
 * Also normalises whitespace and the punctuation a model reaches for that Computer
 * Modern has no glyph for (curly quotes, em dashes, arrows), because a missing glyph
 * is a silent hole in the picture rather than an error anyone sees.
 */
export function tex(raw: unknown): string {
  let s = String(raw ?? '')
    .replace(/[\u2018\u2019\u201B]/g, "'")
    .replace(/[\u201C\u201D]/g, "''")
    .replace(/[\u2013\u2014]/g, '--')
    .replace(/\u2026/g, '...')
    .replace(/[\u2192\u21D2]/g, '->')
    .replace(/[\u2190\u21D0]/g, '<-')
    .replace(/[\u2264]/g, '<=')
    .replace(/[\u2265]/g, '>=')
    .replace(/\u00D7/g, 'x')
    .replace(/[\u00A0\u2007\u202F]/g, ' ')
    // Anything still outside Latin-1 would need a font we are not loading.
    .replace(/[^\x09\x0A\x20-\x7E\u00A1-\u00FF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.replace(/[\\&%$#_{}~^<>|]/g, (c) => TEX_MAP[c]);
}

/** Escape for MATH mode, where a label is a formula the author wrote as `O(n log n)`. */
export function texMath(raw: unknown): string {
  const s = String(raw ?? '').trim();
  // Already delimited: trust it, the author meant maths.
  if (/^\$.*\$$/.test(s)) return s;
  return `$${s.replace(/\$/g, '').replace(/([#%&_])/g, '\\$1')}$`;
}

// ── Text metrics ─────────────────────────────────────────────────────────────
// Per-character advance in cm at \small. Measured, then bucketed: the point is not
// typographic accuracy, it is never sizing a box smaller than the string inside it.
const NARROW = new Set([...'ijlt.,:;\'`!|()[]{}/\\ ']);
const WIDE = new Set([...'WMmw@']);
function charWidth(c: string): number {
  if (NARROW.has(c)) return 0.075;
  if (WIDE.has(c)) return 0.30;
  if (c >= 'A' && c <= 'Z') return 0.235;
  return 0.163;
}

/** Width in cm of one already-escaped line at \small. */
export function lineWidth(line: string): number {
  // Escapes are commands, not glyphs: `\textbackslash{}` is one character wide.
  const visible = line.replace(/\\[A-Za-z]+\{\}/g, 'x').replace(/\\([&%$#_{}])/g, '$1');
  let w = 0;
  for (const c of visible) w += charWidth(c);
  return w;
}

/** Font-size scale factors, relative to \small, for the sizes the kit uses. */
const FONT_SCALE: Record<string, number> = { tiny: 0.7, scriptsize: 0.8, footnotesize: 0.9, small: 1, normalsize: 1.1 };

/** Width in cm of `lines` at `font`, i.e. the widest one. */
export function textWidth(lines: string[], font: keyof typeof FONT_SCALE | string = 'small'): number {
  const k = FONT_SCALE[font] ?? 1;
  return Math.max(0, ...lines.map((l) => lineWidth(l) * k));
}

/**
 * Greedy word wrap to a target width in cm, returning ESCAPED lines.
 *
 * Wrapping happens here rather than via TikZ's `text width=` because `text width`
 * fixes the box and lets LaTeX decide the breaks — which is how a two-word label
 * ends up in a box three times wider than it needs. Knowing the lines lets the
 * caller size the box to the content.
 */
export function wrap(raw: unknown, maxCm: number, font = 'small'): string[] {
  const escaped = tex(raw);
  if (!escaped) return [];
  const k = FONT_SCALE[font] ?? 1;
  const words = escaped.split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const word of words) {
    const probe = cur ? `${cur} ${word}` : word;
    if (cur && lineWidth(probe) * k > maxCm) { lines.push(cur); cur = word; } else cur = probe;
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Wrap, then cap the line count — the last kept line gets an ellipsis if anything was dropped. */
export function wrapCapped(raw: unknown, maxCm: number, maxLines: number, font = 'small'): string[] {
  const lines = wrap(raw, maxCm, font);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1]}\\,...`;
  return kept;
}

/**
 * Join wrapped lines into node text. Needs `align=` on the node, which every kit style sets.
 *
 * The `{}` guard is not decoration. `\\` takes an optional bracketed length, so a line that
 * happens to wrap onto a `[` gives LaTeX `\\[cap 2]` — it swallows the bracket as a vertical
 * skip, fails with "Illegal unit of measure", and takes the whole figure with it. `[` is not
 * a LaTeX special so `tex()` leaves it alone, which means the only place to catch this is at
 * the join. `*` is the same story (`\\*` forbids a break), and both are one character to fix.
 */
export const body = (lines: string[]) =>
  lines.map((l, i) => (i > 0 && /^[[*]/.test(l) ? `{}${l}` : l)).join('\\\\');

// ── Node ids ─────────────────────────────────────────────────────────────────
// Names are generated, never taken from the model. "You wrote (n) in a path but no
// node named n is declared" was a real recurring failure, and it cannot happen if
// the model never supplies a name.
export const nid = (prefix: string, i: number, j?: number) =>
  `${prefix}${i}${j === undefined ? '' : `x${j}`}`;

// ── Numbers ──────────────────────────────────────────────────────────────────
/** Round for TikZ: enough precision to place things, short enough to read the source. */
export const n = (v: number) => {
  if (!Number.isFinite(v)) return '0';
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};
export const pt = (x: number, y: number) => `(${n(x)},${n(y)})`;
export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ── The shared preamble ──────────────────────────────────────────────────────
// Colours are defined INSIDE the picture (they are used by node options, which are
// evaluated at draw time, so the definitions are in scope) and the styles come from
// one \tikzset. That keeps every emitted figure a single self-contained
// tikzpicture — which is what the fence, the .tex download, and every existing
// caller already expect.
// Each style, with the colours it depends on. The dependency list is what lets `open()`
// emit only what a figure actually uses — see below.
const STYLE_DEFS: Record<string, { def: string; needs: string[] }> = {
  fbox: {
    def: 'fbox/.style={draw=figline, fill=figfill, text=figink, rounded corners=1.6pt,\n'
      + '               align=center, inner xsep=5pt, inner ysep=4pt}',
    needs: ['figline', 'figfill', 'figink'],
  },
  fplain: {
    def: 'fplain/.style={draw=figline, fill=figpaper, text=figink, align=center,\n'
      + '                 inner xsep=5pt, inner ysep=4pt}',
    needs: ['figline', 'figpaper', 'figink'],
  },
  fghost: {
    def: 'fghost/.style={draw=figline, dash pattern=on 2pt off 2pt, fill=none, text=figmute,\n'
      + '                 rounded corners=1.6pt, align=center, inner xsep=5pt, inner ysep=4pt}',
    needs: ['figline', 'figmute'],
  },
  ftitle: { def: 'ftitle/.style={text=figink, align=center, font=\\small\\bfseries, inner sep=2pt}', needs: ['figink'] },
  flab: { def: 'flab/.style={text=figmute, align=center, font=\\scriptsize, inner sep=1.5pt}', needs: ['figmute'] },
  fnote: { def: 'fnote/.style={text=figmute, align=left, font=\\scriptsize, inner sep=1.5pt}', needs: ['figmute'] },
  fedge: { def: 'fedge/.style={draw=figstrong, -{Stealth[length=4.5pt,width=3.5pt]}, line width=0.6pt}', needs: ['figstrong'] },
  fedgeq: { def: 'fedgeq/.style={draw=figline!60!figmute, -{Stealth[length=4pt,width=3pt]}, line width=0.5pt}', needs: ['figline', 'figmute'] },
  fbare: { def: 'fbare/.style={draw=figline!60!figmute, line width=0.5pt}', needs: ['figline', 'figmute'] },
  faxis: { def: 'faxis/.style={draw=figmute, -{Stealth[length=4pt,width=3pt]}, line width=0.6pt}', needs: ['figmute'] },
  fgrid: { def: 'fgrid/.style={draw=figgrid, line width=0.4pt}', needs: ['figgrid'] },
  frule: { def: 'frule/.style={draw=figline, line width=0.5pt}', needs: ['figline'] },
  fwall: { def: 'fwall/.style={draw=figink, fill=figgrid, line width=0.7pt}', needs: ['figink', 'figgrid'] },
};

const COLOR_DEFS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(PALETTE).map(([k, v]) => [`fig${k}`, `\\definecolor{fig${k}}{HTML}{${v}}`])),
  ...Object.fromEntries(SERIES.flatMap(({ light, strong }, i) => [
    [`figs${i}`, `\\definecolor{figs${i}}{HTML}{${light}}`],
    [`figs${i}s`, `\\definecolor{figs${i}s}{HTML}{${strong}}`],
  ])),
  // `figfill`/`figstrong` are what the shared styles point at, so a form can recolour its
  // whole default look by redefining two names. They are \colorlet, so they need figs0.
  figfill: '\\colorlet{figfill}{figs0}',
  figstrong: '\\colorlet{figstrong}{figs0s}',
};
const COLOR_ORDER = Object.keys(COLOR_DEFS);
const COLOR_DEPS: Record<string, string[]> = { figfill: ['figs0'], figstrong: ['figs0s'] };

/**
 * Open a figure: the tikzpicture line, then only the colours and styles it actually uses.
 *
 * The pruning is not tidiness. A figure is stored verbatim inside content/tracks/*.json and
 * handed to the reader as a downloadable .tex, and the full preamble is ~40 lines. Emitting
 * all of it 787 times would add well over a megabyte of identical boilerplate to the content
 * repo and bury the four interesting lines of every .tex download. So `body` is scanned for
 * the names it mentions and the closure over their dependencies is what gets written.
 */
export function open(bodyLines: string[], opts: string[] = []): string[] {
  const all = ['font=\\small', 'line width=0.5pt', 'line cap=round', ...opts];
  const src = bodyLines.join('\n');

  const styles = Object.keys(STYLE_DEFS).filter((s) => new RegExp(`\\b${s}\\b`).test(src));
  const colors = new Set<string>();
  const need = (c: string) => {
    if (!COLOR_DEFS[c] || colors.has(c)) return;
    colors.add(c);
    for (const d of COLOR_DEPS[c] ?? []) need(d);
  };
  // Colours named directly in the body...
  for (const m of src.matchAll(/\bfig[a-z]+\d*s?\b/g)) need(m[0]);
  // ...plus everything the styles we are about to emit refer to.
  for (const s of styles) for (const c of STYLE_DEFS[s].needs) need(c);

  const lines = [`\\begin{tikzpicture}[${all.join(', ')}]`];
  for (const c of COLOR_ORDER) if (colors.has(c)) lines.push(`  ${COLOR_DEFS[c]}`);
  if (styles.length) lines.push(`  \\tikzset{\n    ${styles.map((s) => STYLE_DEFS[s].def).join(',\n    ')},\n  }`);
  return lines;
}

export const close = () => '\\end{tikzpicture}';

/** `\colorlet` for series slot `i`, so a form can theme a subtree in one line. */
export const useSeries = (i: number) =>
  `  \\colorlet{figfill}{figs${((i % SERIES.length) + SERIES.length) % SERIES.length}}` +
  `\\colorlet{figstrong}{figs${((i % SERIES.length) + SERIES.length) % SERIES.length}s}`;

/** Fill/stroke colour names for series slot `i`, for use directly in options. */
export const fillOf = (i: number) => `figs${((i % SERIES.length) + SERIES.length) % SERIES.length}`;
export const strokeOf = (i: number) => `figs${((i % SERIES.length) + SERIES.length) % SERIES.length}s`;

// ── Bounding box ─────────────────────────────────────────────────────────────
/**
 * Accumulate what an emitter actually drew.
 *
 * `figure()` needs a size to decide the scale, and deriving it from "the grid is
 * cols × boxW" forgets the things drawn outside the grid — a feedback arrow routed
 * around the outside, an axis label, a legend. Those are exactly what gets clipped at
 * the edge of the plate, so the box is tracked rather than recomputed.
 */
export class BBox {
  private x0 = Infinity; private y0 = Infinity; private x1 = -Infinity; private y1 = -Infinity;
  add(x: number, y: number): this {
    this.x0 = Math.min(this.x0, x); this.x1 = Math.max(this.x1, x);
    this.y0 = Math.min(this.y0, y); this.y1 = Math.max(this.y1, y);
    return this;
  }
  /** A rectangle given by its centre and full extents. */
  addRect(cx: number, cy: number, w: number, h: number): this {
    return this.add(cx - w / 2, cy - h / 2).add(cx + w / 2, cy + h / 2);
  }
  get w(): number { return Number.isFinite(this.x0) ? Math.max(0.1, this.x1 - this.x0) : 0.1; }
  get h(): number { return Number.isFinite(this.y0) ? Math.max(0.1, this.y1 - this.y0) : 0.1; }
  get size(): { w: number; h: number } { return { w: this.w, h: this.h }; }
}

// ── Fitting the canvas ───────────────────────────────────────────────────────
/**
 * Wrap a body in a `scope` scaled to fit `CANVAS_W × CANVAS_H`.
 *
 * `scale=` is applied to coordinates only, so text would keep its size while the
 * geometry shrank under it — labels colliding at 0.6 scale was a real regression.
 * `transform shape` scales the nodes too, and the font floor stops a wide figure
 * from shrinking its own text into illegibility: past that point the emitter should
 * have wrapped to fewer columns instead, and returning `over` says so.
 */
export function fit(bodyLines: string[], w: number, h: number): { lines: string[]; scale: number; over: boolean } {
  const k = Math.min(1, CANVAS_W / Math.max(w, 0.01), CANVAS_H / Math.max(h, 0.01));
  if (k >= 0.999) return { lines: bodyLines, scale: 1, over: false };
  const scale = Math.max(k, 0.62);
  return {
    lines: [`  \\begin{scope}[scale=${n(scale)}, transform shape]`, ...bodyLines.map((l) => `  ${l}`), '  \\end{scope}'],
    scale,
    over: k < 0.62,
  };
}

/**
 * Assemble a finished figure: preamble + body + close, scaled to the canvas.
 *
 * An over-budget figure is logged rather than silently shipped small. Hitting the scale
 * floor means 9pt text has become 5.6pt — legible on a laptop, not on the phone this
 * canvas is sized for — and the fix is always in the emitter (wrap to fewer columns, cap
 * an item count), never here. A quiet clamp is how "the figures got a bit small" becomes
 * nobody's bug.
 */
export function figure(bodyLines: string[], size: { w: number; h: number }, opts: string[] = []): string {
  const f = fit(bodyLines, size.w, size.h);
  if (f.over) {
    console.warn(`[figures] a figure wants ${n(size.w)}x${n(size.h)}cm and does not fit `
      + `${CANVAS_W}x${CANVAS_H}cm even at the ${f.scale} scale floor — its emitter should lay out fewer items per row`);
  }
  return [...open(f.lines, opts), ...f.lines, close()].join('\n');
}
