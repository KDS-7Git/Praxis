// ── matrix: every combination of two axes, answered ──────────────────────────
//
// The form for a picture whose content is in the CELLS: a truth table, a confusion
// matrix, permissions per role, isolation level vs anomaly, a state x event transition
// table. The old prompt-only pipeline drew these as four boxes in a row with the
// column names on the arrows, which destroys the only claim a table makes — that every
// row is crossed with every column and each crossing has its own answer.
//
// Geometry, following flow.ts: parse → measure → lay out on a grid computed from the
// measurements → emit. Column widths are measured PER COLUMN and row heights PER ROW,
// so a column of one-word verdicts stays narrow beside a column of phrases. Nothing is
// placed relative to anything else: every boundary is a cumulative sum of measured
// widths/heights, so two cells cannot land on top of each other and a label cannot
// leave the cell that owns it.
import {
  BBox, CANVAS_W, body, clamp, figure, fillOf, pt, strokeOf, textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult,
  SpecError, clip, labelled, list, num, obj, oneOf, optStr,
} from './types.js';

export interface MatrixSpec {
  /** Column headers, left to right. */
  cols: string[];
  /** Row headers, top to bottom. */
  rows: string[];
  /** Row-major: `cells[r][c]` is the answer at row r, column c. Always rows x cols. */
  cells: string[][];
  /** Top-left cell: what the ROW headers are (an axis name, not a data cell). */
  corner: string;
  /** Centred above the column headers: what the COLUMNS are. */
  colTitle: string;
  /** Cells to tint, as [row, col], 0-based, already range-checked. */
  highlight: [number, number][];
  /** Which series colour the tint uses. */
  tone: 'info' | 'good' | 'warn';
  /** One-line legend under the grid; gets a colour swatch when anything is tinted. */
  note: string;
}

const MAX_COLS = 6;
const MAX_ROWS = 8;

// Measured constants, all in cm. LINE is the line advance at \small (the same value
// flow.ts sizes its boxes with); the pads are what keeps text off a rule.
const LINE = 0.34;
const PAD_X = 0.46;
const PAD_Y = 0.34;
const MIN_ROW_H = 0.66;
const MIN_COL_W = 0.9;
const MAX_TEXT_W = 3.2;
/** Widest a row-header column is allowed to want, before its padding. */
const ROW_HEAD_W = 3.0;
// Headers are set in \bfseries and the kit's metrics are for the regular face. Measured
// with \the\wd on real boxes at \small (bold/regular = 1.157, 1.154, 1.151, 1.156 for
// four different strings), not guessed — at 1.08 the header row ran into its own rules.
const BOLD = 1.16;
/** Per-character advance at \small, from the kit's own metrics. Only used as a budget. */
const CH = 0.163;
const FONT_K: Record<string, number> = { scriptsize: 0.8, small: 1 };

/** `info | good | warn` → series slot. Amber, not `figwarn`, because a tint needs a light fill. */
const TONE_SLOT: Record<MatrixSpec['tone'], number> = { info: 0, good: 1, warn: 2 };

// ── Breaking a token that is wider than the cell it must live in ─────────────
// This is the only form that has to wrap text into a width it does NOT control: a
// column gets whatever is left of the canvas once the other columns have had their
// share, and `wrap()` cannot break inside a word, so one 30-character identifier would
// push the whole table off the plate. So break points are invented here.
//
// They are marked rather than inserted, and the mark decides what the reader sees:
// a break that IS used ends the line (with a hyphen if the word was ordinary prose,
// silently if it was an identifier — a hyphen inside `read_uncommitted` is a lie), and
// a break that is NOT used has to vanish completely. The first cut just inserted plain
// spaces at the break points, and every identifier in the edge-case renders came out as
// `PRAXIS_ DATABASE_ POOL_ MAX`, which reads as a bug in the renderer rather than a name.
//
// Both marks are Latin-1 so they survive `tex()` unescaped, and `unsoft` strips every
// one of them, so nothing but ASCII ever reaches LaTeX. U+00AD (soft hyphen) already
// MEANS "break here" — a model that sends one has said exactly what we mean by it.
const SOFT_HYPH = '\u00AD';
const SOFT_ZERO = '\u00A4';
const MARKS = /[\u00AD\u00A4]/g;

/** Chunk one over-long piece, hyphenating only when the piece is ordinary prose. */
function hardChunk(piece: string, maxChars: number): string {
  const mark = /[\u00AD\u00A4]$/.test(piece) ? piece.slice(-1) : '';
  const core = mark ? piece.slice(0, -1) : piece;
  if (core.length <= maxChars) return piece;
  // "unaffected," and "Kubernetes" are prose and hyphenate; "PRAXIS", "aVeryLong" and
  // "SYN-ACK" are names, where an invented hyphen would read as part of the name.
  const prose = /^[A-Z]?[a-z]+[.,;:!?')\]]*$/.test(core);
  // A hyphen costs a character, so the chunk has to be one shorter to stay in the cell.
  const size = Math.max(3, prose ? maxChars - 1 : maxChars);
  const parts: string[] = [];
  for (let i = 0; i < core.length; i += size) parts.push(core.slice(i, i + size));
  return parts.join(`${prose ? SOFT_HYPH : SOFT_ZERO} `) + mark;
}

/** Mark break opportunities inside any word longer than `maxChars`. */
function softBreak(raw: unknown, maxChars: number): string {
  return String(raw ?? '').split(/\s+/).map((word) => {
    if (word.length <= maxChars) return word;
    return word
      // Seams the token already has, kept visible: `read_` / `uncommitted`, `net/` / `http`.
      .replace(/([_\-/.:,])(?=.)/g, `$1${SOFT_ZERO} `)
      // A camelCase hump is a seam too, and an invisible one.
      .replace(/([a-z])(?=[A-Z])/g, `$1${SOFT_ZERO} `)
      .split(' ')
      .map((p) => hardChunk(p, maxChars))
      .join(' ');
  }).join(' ');
}

/** Resolve the marks in one wrapped line. After this a line is pure ASCII again. */
const unsoft = (line: string): string => line
  .replace(/[\u00AD\u00A4] /g, '')        // a break the wrapper did not use: close it up
  .replace(/[\u00AD\u00A4](?=\\,)/g, '')  // nor this one, sitting before wrapCapped's ellipsis
  .replace(/\u00AD$/, '-')                // a used prose break: show the hyphen
  .replace(MARKS, '');                    // a used silent break, and any stray mark

/**
 * `wrapCapped`, but able to break inside a word, and measured on what is really drawn.
 *
 * `boldFactor` is how much wider the string will be than the kit's regular-face metrics
 * say — headers are \bfseries — so callers pass BOLD and get lines that fit `maxCm` of
 * ACTUAL width.
 */
function wrapSoft(raw: unknown, maxCm: number, maxLines: number, font = 'small', boldFactor = 1): string[] {
  const cap = Math.max(0.6, maxCm / boldFactor);
  const once = (c: number) => wrapCapped(softBreak(raw, Math.max(4, Math.floor(c / (CH * (FONT_K[font] ?? 1))))), c, maxLines, font)
    .map(unsoft).filter((l) => l !== '');
  // The hyphen `unsoft` adds and the ellipsis `wrapCapped` adds are both applied AFTER
  // the wrapper chose the break, so a line can come back wider than the cap it was
  // wrapped to. Unfixed, a truncated cell put its "..." across the rule and into the
  // next column. Hand the difference back and let it break one word earlier.
  let c = cap;
  let lines = once(c);
  for (let i = 0; i < 2; i++) {
    const over = textWidth(lines, font) - cap;
    if (over <= 0.001) break;
    c = Math.max(0.5, c - over);   // monotonically tighter, so this cannot oscillate
    lines = once(c);
  }
  return lines;
}

function parse(raw: unknown): ParseResult<MatrixSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  const cols = list(r.cols ?? r.columns ?? r.headers, 'cols', 1, MAX_COLS, adjustments)
    .map((c) => clip(labelled(c, 'cols').label, 44));
  const rows = list(r.rows ?? r.rowHeaders ?? r.index, 'rows', 1, MAX_ROWS, adjustments)
    .map((c) => clip(labelled(c, 'rows').label, 44));
  const nc = cols.length, nr = rows.length;

  // ── cells ───────────────────────────────────────────────────────────────────
  // The one hard failure: without cells there is no table, only two lists, and the
  // model should have picked `compare`. Everything else about the array is repaired.
  const rawCells = r.cells ?? r.data ?? r.values ?? r.body;
  if (!Array.isArray(rawCells) || rawCells.length === 0) {
    throw new SpecError(`"cells" is required: an array of ${nr} row${nr === 1 ? '' : 's'}, `
      + `each an array of ${nc} short string${nc === 1 ? '' : 's'}, row-major — cells[r][c] is "rows"[r] crossed with "cols"[c].`);
  }

  let grid: unknown[][];
  if (!rawCells.some((x) => Array.isArray(x)) && rawCells.length === nr * nc) {
    // Flat row-major list. Common enough from a JSON-mode model to be worth reshaping.
    grid = rows.map((_, i) => rawCells.slice(i * nc, i * nc + nc));
    adjustments.push({ field: 'cells', note: `reshaped a flat list of ${rawCells.length} into ${nr}x${nc} (row-major)` });
  } else {
    grid = rawCells.map((x) => (Array.isArray(x) ? x : [x]));
  }
  // Column-major by mistake. Only when the shape says so unambiguously (a square table
  // gives no evidence either way, so it is left alone).
  if (nr !== nc && grid.length === nc && grid.every((row) => row.length === nr)) {
    grid = rows.map((_, i) => cols.map((__, j) => grid[j][i]));
    adjustments.push({ field: 'cells', note: `transposed: it was ${nc}x${nr}, i.e. column-major; cells[r][c] must be row r, column c` });
  }

  const was = `${grid.length}x${Math.max(0, ...grid.map((x) => x.length))}`;
  const ragged = grid.length !== nr || grid.some((row) => row.length !== nc);
  const cells = rows.map((_, i) => {
    const row = grid[i] ?? [];
    return cols.map((__, j) => optStr(row[j] ?? '', 64));
  });
  if (ragged) {
    adjustments.push({ field: 'cells', note: `padded/trimmed ${was} to ${nr}x${nc}, to match "rows" x "cols"` });
  }

  // ── highlight ───────────────────────────────────────────────────────────────
  // Out-of-range coordinates are dropped, never thrown: a figure missing one tint is
  // worth far more than a round-trip, and the note still explains what the tint means.
  const seen = new Set<string>();
  const highlight: [number, number][] = [];
  const bad: string[] = [];
  const hlRaw: unknown[] = Array.isArray(r.highlight) ? r.highlight : (Array.isArray(r.mark) ? r.mark : []);
  for (const h of hlRaw) {
    const o = obj(h);
    const rr = Math.round(Array.isArray(h) ? num(h[0], 'highlight', NaN) : num(o.row ?? o.r, 'highlight', NaN));
    const cc = Math.round(Array.isArray(h) ? num(h[1], 'highlight', NaN) : num(o.col ?? o.c ?? o.column, 'highlight', NaN));
    if (!Number.isFinite(rr) || !Number.isFinite(cc) || rr < 0 || cc < 0 || rr >= nr || cc >= nc) {
      bad.push(`[${Number.isFinite(rr) ? rr : '?'},${Number.isFinite(cc) ? cc : '?'}]`);
      continue;
    }
    const key = `${rr}:${cc}`;
    if (!seen.has(key)) { seen.add(key); highlight.push([rr, cc]); }
  }
  if (bad.length) {
    adjustments.push({
      field: 'highlight',
      note: `dropped ${bad.join(' ')} — 0-based [row,col] inside 0..${nr - 1} x 0..${nc - 1}`,
    });
  }

  return {
    spec: {
      cols, rows, cells, highlight,
      corner: optStr(r.corner ?? r.rowTitle ?? r.axis, 40),
      colTitle: optStr(r.colTitle ?? r.colsTitle ?? r.columnTitle, 40),
      tone: oneOf(r.tone, ['info', 'good', 'warn'] as const, 'info'),
      note: optStr(r.note ?? r.legend ?? r.caption, 110),
    },
    adjustments,
  };
}

function emit(spec: MatrixSpec): string {
  const { cols, rows, cells, corner, colTitle, note, highlight, tone } = spec;
  const nc = cols.length, nr = rows.length;
  const slot = TONE_SLOT[tone];

  // ── Measure before placing ────────────────────────────────────────────────
  // Row headers first: they claim their width off the top, and what is left is what the
  // data columns get to share. A wide row header on a 6-column table is exactly how a
  // matrix ends up wider than the canvas and scaled into illegibility.
  //
  // Past five rows a three-line cell makes a table taller than the canvas, and the
  // scale-to-fit then shrinks the text of every other cell with it. Two lines instead —
  // for the row headers as well, because on the 8-row tables those are the tallest
  // thing in the row.
  const maxCellLines = nr >= 6 ? 2 : 3;
  const rowHeadLines = rows.map((s) => wrapSoft(s, ROW_HEAD_W, maxCellLines, 'small', BOLD));
  const cornerLines = corner ? wrapSoft(corner, ROW_HEAD_W, 2, 'scriptsize') : [];
  const rowHeadW = clamp(
    Math.max(textWidth(cornerLines, 'scriptsize'), ...rowHeadLines.map((l) => textWidth(l) * BOLD)) + PAD_X + 0.1,
    1.0, ROW_HEAD_W + PAD_X + 0.14,
  );

  // Every data column wraps to the same cap, so no column can be wider than its share;
  // the measured width per column is then whatever that column actually needs. The cap
  // is derived from the canvas, so the finished table cannot be wider than the plate.
  const cellCap = clamp((CANVAS_W - rowHeadW - 0.15) / nc - PAD_X, 1.05, MAX_TEXT_W);
  const colHeadLines = cols.map((s) => wrapSoft(s, cellCap, 3, 'small', BOLD));
  const cellLines = cells.map((row) => row.map((s) => (s ? wrapSoft(s, cellCap, maxCellLines) : [])));

  const colW = cols.map((_, j) => clamp(
    Math.max(textWidth(colHeadLines[j]) * BOLD, ...cellLines.map((row) => textWidth(row[j]))) + PAD_X,
    MIN_COL_W, cellCap + PAD_X,
  ));
  const headH = Math.max(MIN_ROW_H, LINE * Math.max(1, ...colHeadLines.map((l) => l.length)) + PAD_Y);
  const rowH = rows.map((_, i) => Math.max(
    MIN_ROW_H,
    LINE * Math.max(1, rowHeadLines[i].length, ...cellLines[i].map((l) => l.length)) + PAD_Y,
  ));

  // Multi-line answers read as prose, and centred prose is hard to scan down a column;
  // single-line verdicts ("possible", "770") read as a grid and want centring. One
  // decision for the whole table, so the columns still line up with each other.
  const leftAlign = cellLines.some((row) => row.some((l) => l.length > 1));

  // ── Grid lines: cumulative sums, so nothing can drift ─────────────────────
  const xs = [0, rowHeadW];
  for (const w of colW) xs.push(xs[xs.length - 1] + w);
  const ys = [0, -headH];
  for (const h of rowH) ys.push(ys[ys.length - 1] - h);
  const W = xs[xs.length - 1];
  const H = -ys[ys.length - 1];
  const cx = (j: number) => (xs[j + 1] + xs[j + 2]) / 2;   // centre of data column j
  const cy = (i: number) => (ys[i + 1] + ys[i + 2]) / 2;   // centre of data row i

  const out: string[] = [];
  const bb = new BBox().addRect(W / 2, -H / 2, W, H);

  // ── Bands, then rules, then tints, then text ──────────────────────────────
  // The order is the whole trick: a later \fill covers an earlier rule, so tints are
  // drawn after the hairlines (the tinted cell owns its own border) and the outer frame
  // is drawn after the tints (so a tint at the edge cannot eat the frame).
  out.push(`  \\fill[figgrid] ${pt(xs[1], ys[0])} rectangle ${pt(W, ys[1])};`);
  out.push(`  \\fill[figgrid] ${pt(xs[0], ys[1])} rectangle ${pt(xs[1], -H)};`);

  for (let j = 1; j < xs.length - 1; j++) out.push(`  \\draw[frule] ${pt(xs[j], 0)} -- ${pt(xs[j], -H)};`);
  for (let i = 2; i < ys.length - 1; i++) out.push(`  \\draw[frule] ${pt(0, ys[i])} -- ${pt(W, ys[i])};`);
  // The two structural seams — headers stop here — carry more weight than a cell rule.
  out.push(`  \\draw[draw=figmute, line width=0.7pt] ${pt(0, ys[1])} -- ${pt(W, ys[1])};`);
  out.push(`  \\draw[draw=figmute, line width=0.7pt] ${pt(xs[1], 0)} -- ${pt(xs[1], -H)};`);

  for (const [i, j] of highlight) {
    out.push(`  \\filldraw[fill=${fillOf(slot)}, draw=${strokeOf(slot)}, line width=0.7pt] `
      + `${pt(xs[j + 1], ys[i + 1])} rectangle ${pt(xs[j + 2], ys[i + 2])};`);
  }
  out.push(`  \\draw[draw=figmute, line width=0.7pt] ${pt(0, 0)} rectangle ${pt(W, -H)};`);

  // ── Text ──────────────────────────────────────────────────────────────────
  if (cornerLines.length) {
    out.push(`  \\node[flab, align=left, anchor=west] at ${pt(0.2, (ys[0] + ys[1]) / 2)} {${body(cornerLines)}};`);
  }
  // `align=` is already in the ftitle/flab/fnote styles, but the project's readability
  // lint reads the node's OWN option list and calls any long string without one a label
  // that overruns its box. Saying it twice costs nothing and keeps every matrix clean
  // through `figures:audit`.
  cols.forEach((_, j) => {
    if (!colHeadLines[j].length) return;
    out.push(`  \\node[ftitle, align=center] at ${pt(cx(j), (ys[0] + ys[1]) / 2)} {${body(colHeadLines[j])}};`);
  });
  rows.forEach((_, i) => {
    if (!rowHeadLines[i].length) return;
    out.push(`  \\node[ftitle, align=left, anchor=west] at ${pt(0.2, cy(i))} {${body(rowHeadLines[i])}};`);
  });

  const tinted = new Set(highlight.map(([i, j]) => `${i}:${j}`));
  cellLines.forEach((row, i) => row.forEach((lines, j) => {
    if (!lines.length) return;
    // A tinted cell says it twice — pale fill, dark ink — so the emphasis survives both
    // a greyscale print and a reader who does not separate the fill from white.
    const colour = tinted.has(`${i}:${j}`) ? strokeOf(slot) : 'figink';
    const place = leftAlign
      ? `align=left, anchor=west] at ${pt(xs[j + 1] + PAD_X / 2, cy(i))}`
      : `align=center] at ${pt(cx(j), cy(i))}`;
    out.push(`  \\node[text=${colour}, font=\\small, inner sep=1pt, ${place} {${body(lines)}};`);
  }));

  // ── Axis name above the columns ───────────────────────────────────────────
  // Measured into the bbox rather than assumed to fit the table's width: on a
  // one-column table the title is wider than the columns it names, and an unmeasured
  // overhang is what gets clipped at the edge of the plate.
  if (colTitle) {
    const lines = wrapSoft(colTitle, Math.max(2.4, W - xs[1]), 2, 'scriptsize');
    const mid = (xs[1] + W) / 2;
    const h = 0.3 * lines.length + 0.06;
    out.push(`  \\node[flab, align=center, anchor=south] at ${pt(mid, 0.14)} {${body(lines)}};`);
    bb.addRect(mid, 0.14 + h / 2, Math.max(textWidth(lines, 'scriptsize'), 0.2), h);
  }

  // ── Legend ────────────────────────────────────────────────────────────────
  // The swatch is what makes "shaded = ..." mean anything: without it the reader has to
  // guess which of the two fills in the picture the sentence is talking about.
  if (note) {
    const top = -H - 0.28;
    const textX = highlight.length ? 0.46 : 0;
    const lines = wrapSoft(note, Math.max(4, W - textX), 2, 'scriptsize');
    if (highlight.length) {
      out.push(`  \\filldraw[fill=${fillOf(slot)}, draw=${strokeOf(slot)}, line width=0.6pt] `
        + `${pt(0, top - 0.05)} rectangle ${pt(0.34, top - 0.27)};`);
    }
    out.push(`  \\node[fnote, align=left, anchor=north west] at ${pt(textX, top)} {${body(lines)}};`);
    bb.add(0, top - 0.32 * lines.length).add(textX + textWidth(lines, 'scriptsize'), top);
  }

  return `% form: matrix\n${figure(out, bb.size)}`;
}

export const matrixForm: Form<MatrixSpec> = {
  id: 'matrix',
  title: 'Matrix — a grid with row and column headers',
  when: 'every combination of TWO axes has its own answer: a truth table, a confusion matrix, permissions per role, isolation level vs anomaly, state x event -> next state.',
  notFor: 'stages in an order (use flow), one row of independent options with no second axis (use compare), values you want compared by length (use bar), a 2x2 where the POSITION in the space is the point rather than the cell text (use quadrant), or overlapping sets (use venn).',
  shape: `{"cols":["dirty read","phantom read"],"rows":["read committed","serializable"],
 "cells":[["prevented","possible"],["prevented","prevented"]],
 "corner":"name of the row axis","colTitle":"name of the column axis",
 "highlight":[[0,1]],"tone":"info|good|warn","note":"one line saying what the tint means"}
- "cells" is row-major and REQUIRED: cells[r][c] answers rows[r] crossed with cols[c].
- 1 to ${MAX_COLS} cols, 1 to ${MAX_ROWS} rows. Every cell under 5 words — a cell is an answer, not a sentence.
- "highlight" is 0-based [row,col] pairs; corner, colTitle, tone, highlight, note are optional.`,
  example: {
    cols: ['dirty read', 'non-repeatable read', 'phantom read'],
    rows: ['read uncommitted', 'read committed', 'repeatable read', 'serializable'],
    cells: [
      ['possible', 'possible', 'possible'],
      ['prevented', 'possible', 'possible'],
      ['prevented', 'prevented', 'possible'],
      ['prevented', 'prevented', 'prevented'],
    ],
    corner: 'isolation level',
    colTitle: 'anomaly',
    highlight: [[1, 0], [2, 1], [3, 2]],
    tone: 'good',
    note: 'shaded = the anomaly this level is the first to rule out; each step up costs concurrency',
  },
  parse,
  emit,
};
