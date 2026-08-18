// ── array: indexed cells, pointers into them, named spans under them ─────────
//
// The DSA workhorse. Two pointers, a sliding window, a partition boundary, the live
// interval of a binary search — every one of those is "which SLOTS am I looking at",
// and every one of them used to come back as four boxes and an arrow.
//
// The geometry lesson from the corpus: the old pipeline built arrays by pinning each
// cell onto the previous one's east anchor (`right=0 of c3`). That survives four
// cells and renders ten as one illegible smear the moment a value is wider than the
// cell before it, because nothing ever measured anything. Here there is exactly one
// pitch, every x is `i * pitch`, and the cell IS the pitch — so the row is regular by
// construction and two cells cannot overlap however long the values are.
//
// Same rule for the two things that hang off the row. Pointers on the same index are
// merged into one stacked node with a single arrow, so "left" and "right" landing on
// slot 4 print above each other instead of on top of each other. Ranges are packed
// into lanes by their FULL extent (the brace *and* the label, whichever is wider), so
// a span label three times wider than its span pushes the next range down a lane
// rather than colliding with it.
import {
  BBox, CANVAS_W, body, clamp, figure, fillOf, n, nid, pt, strokeOf, textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, bool, list, num, obj, optStr,
} from './types.js';

interface Pointer { at: number; label: string; }
interface Span { from: number; to: number; label: string; }
export interface ArraySpec {
  cells: string[];
  /** Print 0..n-1 under the row. Off only when the positions genuinely do not matter. */
  indices: boolean;
  pointers: Pointer[];
  ranges: Span[];
}

const MAX_CELLS = 14;
const MAX_POINTERS = 6;
const MAX_RANGES = 4;

/**
 * Character budget for one cell's value, by how many cells share the canvas.
 *
 * Values are clipped here rather than at draw time because the alternative is a row
 * of fourteen 12-character cells: 30cm wide, scaled to 0.45, text illegible. A cell
 * holds a value, not a sentence.
 */
const cellChars = (count: number) => (count <= 6 ? 16 : count <= 10 ? 11 : 8);

function parse(raw: unknown): ParseResult<ArraySpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  // ── Cells ─────────────────────────────────────────────────────────────────
  // NOT via `list()`: it drops empty entries, and in an array an empty entry is a
  // blank slot (a free bucket, an unwritten tail). Dropping one silently renumbers
  // every index after it, which would make the pointers point at the wrong cell.
  const rawCells = r.cells ?? r.values ?? r.items ?? r.array ?? r.data;
  if (!Array.isArray(rawCells) || rawCells.length === 0) {
    throw new SpecError('"cells" must be a non-empty array of short values, one per slot, e.g. ["4","2","7","1","9"].');
  }
  let kept = rawCells;
  if (kept.length > MAX_CELLS) {
    adjustments.push({ field: 'cells', note: `kept the first ${MAX_CELLS} of ${kept.length} — a wider row is unreadable` });
    kept = kept.slice(0, MAX_CELLS);
  }
  const budget = cellChars(kept.length);
  let clipped = 0;
  const cells = kept.map((c) => {
    const v = (c && typeof c === 'object') ? obj(c) : null;
    const s = optStr(v ? (v.value ?? v.label ?? v.text ?? '') : (c ?? ''), budget);
    const full = optStr(v ? (v.value ?? v.label ?? v.text ?? '') : (c ?? ''), 200);
    if (s !== full) clipped++;
    return s;
  });
  if (clipped) {
    adjustments.push({ field: 'cells', note: `${clipped} value(s) shortened to ~${budget} characters — a cell holds a value, not a phrase` });
  }
  const last = cells.length - 1;

  // ── Pointers ──────────────────────────────────────────────────────────────
  // `list()` returns nothing for a non-array, and a model that sends the ONE pointer it
  // has as `{"at":2,"label":"mid"}` rather than a list of one is common enough that
  // silently dropping it — no arrow, no adjustment, no error — is the worst answer
  // available. Take the single item as a list of one.
  const oneOrMany = (v: unknown) =>
    (Array.isArray(v) || v === null || v === undefined || v === '' ? v : [v]);

  const pointers: Pointer[] = [];
  list(oneOrMany(r.pointers ?? r.marks) ?? [], 'pointers', 0, MAX_POINTERS, adjustments).forEach((it, k) => {
    const rec = (it && typeof it === 'object') ? obj(it) : {};
    const label = (typeof it === 'string' || typeof it === 'number')
      ? optStr(it, 44)
      : optStr(rec.label ?? rec.name ?? rec.text ?? rec.var, 44);
    if (!label) {
      // An unnamed arrow says "look here" without saying why — worth an adjustment,
      // never worth failing the whole figure over.
      adjustments.push({ field: `pointers[${k}]`, note: 'dropped — a pointer needs a "label" (the variable name)' });
      return;
    }
    const want = Math.round(num(rec.at ?? rec.index ?? rec.i ?? rec.pos, `pointers[${k}].at`, 0));
    const at = clamp(want, 0, last);
    if (at !== want) adjustments.push({ field: `pointers[${k}].at`, note: `${want} is outside 0..${last} — moved to ${at}` });
    pointers.push({ at, label });
  });

  // ── Ranges ────────────────────────────────────────────────────────────────
  const ranges: Span[] = [];
  list(oneOrMany(r.ranges ?? r.spans ?? r.windows) ?? [], 'ranges', 0, MAX_RANGES, adjustments).forEach((it, k) => {
    const rec = obj(it);
    const f0 = Math.round(num(rec.from ?? rec.start ?? rec.lo ?? rec.left, `ranges[${k}].from`, 0));
    const t0 = Math.round(num(rec.to ?? rec.end ?? rec.hi ?? rec.right, `ranges[${k}].to`, f0));
    let from = clamp(Math.min(f0, t0), 0, last);
    let to = clamp(Math.max(f0, t0), 0, last);
    if (t0 < f0) adjustments.push({ field: `ranges[${k}]`, note: `from ${f0} > to ${t0} — swapped` });
    if (from !== Math.min(f0, t0) || to !== Math.max(f0, t0)) {
      adjustments.push({ field: `ranges[${k}]`, note: `clamped to 0..${last} (the array has ${cells.length} cells)` });
    }
    ranges.push({ from, to, label: optStr(rec.label ?? rec.name ?? rec.text, 64) });
  });

  return { spec: { cells, indices: bool(r.indices ?? r.showIndices, true), pointers, ranges }, adjustments };
}

/** Width of one raw (unescaped) word once escaped and set at `font`. */
const tokenWidth = (word: string, font: string) => textWidth(wrapCapped(word, 1e4, 1, font), font);

/**
 * Wrap to `w`, guaranteeing every line fits — cut a word that cannot, then the tail.
 *
 * `wrap()` only breaks at spaces, so one unbreakable token — `slowPointerIndex`,
 * `0xDEADBEEF` — comes back wider than the slot it was measured for, and a label wider
 * than its slot is exactly the overlap this form exists to prevent.
 *
 * The long token is cut FIRST, on its own. Shrinking the whole string instead (which is
 * what the tail loop does) pays for one long word with every word after it:
 * "slowRunnerIndex before the swap" in a 1.7cm slot came back as "slowRu..." with two
 * thirds of the slot empty. And the tail loop may cut to one character — stopping at
 * three left lines wider than `w` on the page, which is how fourteen wide values ended
 * up overlapping their neighbours.
 */
function fitLines(text: string, w: number, maxLines: number, font: string): string[] {
  const words = String(text ?? '').split(/\s+/).filter(Boolean).map((word) => {
    if (tokenWidth(word, font) <= w) return word;
    let cut = word;
    while (cut.length > 1 && tokenWidth(`${cut}...`, font) > w) cut = cut.slice(0, -1);
    return `${cut}...`;
  });
  let s = words.join(' ');
  let lines = wrapCapped(s, w, maxLines, font);
  while (textWidth(lines, font) > w && s.length > 1) {
    s = s.slice(0, Math.max(1, Math.floor(s.length * 0.82)));
    lines = wrapCapped(`${s}...`, w, maxLines, font);
  }
  return lines;
}

// How far the brace hangs below the line it is drawn on: amplitude 4pt + raise 1pt =
// 0.18cm — but a decoration's amplitude is an absolute length, so it does NOT shrink
// when `fit()` wraps the figure in a scaled scope. Reserved at the worst case (the
// 0.62 scale floor), or the nub of the bottom brace gets cropped off the plate.
const BRACE_DROP = 0.29;
const PTR_LINE = 0.3;   // line height of a pointer/range label at \scriptsize
const ARROW = 0.42;     // pointer arrow length, cell top to label bottom
/** Widest a pointer label may get, even with the whole row to itself. Past this it
 *  stops reading as the name of a variable and starts reading as a sentence. */
const PTR_MAX = 2.8;
/** Clear space between two pointer labels on neighbouring cells. Text with no box
 *  around it needs more of a gutter than boxes do, or it reads as one label. */
const PTR_GAP = 0.45;
/** Widest the row of cells may get before the values are cut to fit. Past this the
 *  canvas fit scales the whole figure down far enough to hurt to read. */
const ROW_MAX = 16;
/** Widest one cell may get when the pointer labels are what is asking for the room.
 *  A three-cell array with "slowRunnerIndex" over cell 0 has most of the canvas going
 *  spare, so spend it on the pitch rather than cutting the name the figure is about;
 *  past this the cells stop reading as slots and start reading as table columns. The
 *  `(CANVAS_W + 1.6) / count` term is what keeps a long row inside the plate. */
const PITCH_MAX = 3;

function emit(spec: ArraySpec): string {
  const { cells, indices, pointers, ranges } = spec;
  const count = cells.length;

  // ── Measure the row ───────────────────────────────────────────────────────
  // One pitch for every cell, and the cell is exactly one pitch wide, so cells abut
  // and share a border like a real array rather than floating apart.
  const textBudget = clamp((CANVAS_W - 0.8) / count - 0.3, 0.7, 2.4);
  let cellLines = cells.map((c) => wrapCapped(c, textBudget, 2));
  let valW = Math.max(0.42, ...cellLines.map((l) => textWidth(l)));
  // The row is one line of text that cannot wrap, so the only lever on a row that
  // will not fit is the values themselves. Cutting them here — measured, not counted
  // — beats letting `fit()` hit its 0.62 floor, which shrinks 9pt text to 5.6pt and
  // hands the reader a figure they need to zoom into. Fourteen 10-character values
  // are not an array figure; the parse adjustment says so.
  if (count * (valW + 0.36) > ROW_MAX) {
    const cap = Math.max(0.5, ROW_MAX / count - 0.36);
    cellLines = cells.map((c) => fitLines(c, cap, 2, 'small'));
    valW = Math.max(0.42, ...cellLines.map((l) => textWidth(l)));
  }
  // Hard cap after the cut, because `fitLines` cannot always reach the target: a
  // string full of backslashes escapes to `\textbackslash{}` per character and
  // MEASURES far wider than it prints. When that happens the row is capped and the
  // (actually much narrower) text sits inside it, rather than the mismeasurement
  // stretching every cell in the figure.
  //
  // The floor is not optional. `minimum width` is a MINIMUM: a node whose text is wider
  // than the pitch grows past it, and since every cell is centred on `i * pitch` the two
  // neighbours then overlap — the exact smear this form was written to end. Fourteen
  // cells of `WWWWWWWW` did it. Capping the padding is fine; capping below the text is not.
  const cellW = Math.max(valW + 0.16, Math.min(valW + 0.36, Math.max(0.62, ROW_MAX / count)));
  const cellH = 0.34 * Math.max(1, ...cellLines.map((l) => l.length)) + 0.42;

  // ── Pointers: one node per index, however many point there ────────────────
  // Two pointers on the same slot stack inside one node with a single arrow. The
  // alternative — two nodes, two arrows — needs the upper arrow to dodge the lower
  // label, and every routing rule for that is a rule that can be got wrong.
  const groups = new Map<number, string[]>();
  for (const p of pointers) groups.set(p.at, [...(groups.get(p.at) ?? []), p.label]);
  const gAt = [...groups.keys()].sort((a, b) => a - b);

  // Natural width first, to decide the pitch; then re-wrap to the width each group
  // actually gets. Sizing the row to the labels is what stops "window start" and
  // "i" printing over each other when they sit on neighbouring cells.
  const natural = gAt.map((at) => Math.max(0, ...groups.get(at)!.map((l) => textWidth(fitLines(l, PTR_MAX, 2, 'scriptsize'), 'scriptsize'))));
  let pitch = cellW;
  for (let k = 1; k < gAt.length; k++) {
    pitch = Math.max(pitch, ((natural[k - 1] + natural[k]) / 2 + PTR_GAP) / (gAt[k] - gAt[k - 1]));
  }
  // Never narrower than the widest value, never so wide the row leaves the canvas.
  pitch = clamp(pitch, cellW, Math.max(cellW, Math.min(PITCH_MAX, (CANVAS_W + 1.6) / count)));

  // What each group may spend, measured against what its NEIGHBOUR needs rather than
  // split down the middle: half of this + half of the neighbour + PTR_GAP has to fit
  // the distance between them. An even split would cut "i (boundary)" in half to
  // leave room for a "j" that only wants a fifth of it.
  const ptrLines = gAt.map((at, k) => {
    const room = (nb: number, d: number) => 2 * (d * pitch - natural[nb] / 2 - PTR_GAP);
    const allow = clamp(Math.min(
      k === 0 ? PTR_MAX : room(k - 1, at - gAt[k - 1]),
      k === gAt.length - 1 ? PTR_MAX : room(k + 1, gAt[k + 1] - at),
    ), 0.7, PTR_MAX);
    return groups.get(at)!.flatMap((l) => fitLines(l, allow, 2, 'scriptsize'));
  });

  const out: string[] = [];
  const bb = new BBox();
  const x = (i: number) => i * pitch;

  // ── Cells ─────────────────────────────────────────────────────────────────
  // A cell inside a range is tinted with that range's colour, so the span reads even
  // before the reader gets to the brace. First range wins an overlap.
  const rangeOf = (i: number) => ranges.findIndex((s) => i >= s.from && i <= s.to);
  cells.forEach((_, i) => {
    const ri = rangeOf(i);
    const fill = ri < 0 ? 'figpaper' : fillOf(ri);
    const stroke = ri < 0 ? 'figline' : `${strokeOf(ri)}!45!figline`;
    out.push(`  \\node[fplain, fill=${fill}, draw=${stroke}, inner xsep=2pt, inner ysep=1pt, `
      + `minimum width=${n(pitch)}cm, minimum height=${n(cellH)}cm] (${nid('c', i)}) at ${pt(x(i), 0)} {${body(cellLines[i])}};`);
    bb.addRect(x(i), 0, pitch, cellH);
  });

  // ── Index row ─────────────────────────────────────────────────────────────
  const yIdx = -cellH / 2 - 0.21;
  if (indices) {
    cells.forEach((_, i) => {
      out.push(`  \\node[flab] at ${pt(x(i), yIdx)} {${i}};`);
      bb.addRect(x(i), yIdx, 0.34, 0.3);
    });
  }

  // ── Pointer arrows ────────────────────────────────────────────────────────
  // Bottom-aligned: every arrow is the same length and the labels grow upward, so a
  // stack of three does not shove its arrow further from the cell it names.
  const yPtr = cellH / 2 + ARROW;
  gAt.forEach((at, k) => {
    const lines = ptrLines[k];
    out.push(`  \\draw[fedge, draw=figink] ${pt(x(at), yPtr - 0.04)} -- ${pt(x(at), cellH / 2 + 0.02)};`);
    out.push(`  \\node[flab, text=figink, anchor=south] at ${pt(x(at), yPtr)} {${body(lines)}};`);
    bb.addRect(x(at), yPtr + (PTR_LINE * lines.length) / 2, textWidth(lines, 'scriptsize') + 0.2, PTR_LINE * lines.length + 0.08);
  });

  // ── Ranges: brace + label, packed into lanes ──────────────────────────────
  // A range occupies the wider of its span and its label, and lanes are assigned on
  // that combined extent — "already left the window" is far wider than the two cells
  // it brackets, and packing on the span alone would print it over its neighbour.
  const spans = ranges.map((s, i) => {
    const x0 = x(s.from) - pitch / 2;
    const x1 = x(s.to) + pitch / 2;
    const cx = (x0 + x1) / 2;
    // A span label may run wider than the span it brackets — "the two bits the
    // checksum disagrees about" under two cells — but never wider than the row it
    // belongs to, or it stops looking attached to anything.
    const lines = s.label ? fitLines(s.label, Math.max(x1 - x0, Math.min(4.4, Math.max(2.8, count * pitch))), 2, 'scriptsize') : [];
    const lw = textWidth(lines, 'scriptsize');
    return { i, x0, x1, cx, lines, lw, lane: 0 };
  });
  /**
   * Two ranges may share a lane when their braces clear each other AND their labels do.
   *
   * Packing on the padded union of the two — brace ∪ label — looks safer and is worse:
   * the bands of a three-way partition ("< pivot" | "unknown" | "> pivot") share their
   * endpoints, so the union rule staircased the commonest multi-range figure there is
   * into three lanes, which reads as a hierarchy the algorithm does not have. Touching
   * spans are drawn with a 0.06cm seam; the labels are 0.19cm clear of the brace above
   * them, so one passing under a neighbour's brace does not touch it either.
   */
  const clash = (a: typeof spans[0], b: typeof spans[0]) =>
    (a.x0 < b.x1 - 0.06 && b.x0 < a.x1 - 0.06)
    || (a.lw > 0 && b.lw > 0
      && a.cx - a.lw / 2 - 0.3 < b.cx + b.lw / 2 && b.cx - b.lw / 2 - 0.3 < a.cx + a.lw / 2);
  // Assigned in the order the model listed them, not left to right: the first range
  // is the one the lesson is about, and it should be the one hugging the row.
  const lanes: (typeof spans)[] = [];
  for (const s of spans) {
    let lane = 0;
    while (lane < lanes.length && lanes[lane].some((o) => clash(o, s))) lane++;
    s.lane = lane;
    (lanes[lane] ??= []).push(s);
  }
  // Lane heights are per-lane, not uniform: a lane of one-line labels should not be
  // as tall as the lane above it that wrapped to two.
  const laneY: number[] = [];
  let yLane = -cellH / 2 - (indices ? 0.44 : 0.1);
  for (const inLane of lanes) {
    laneY.push(yLane);
    const rows = Math.max(0, ...inLane.map((s) => s.lines.length));
    yLane -= BRACE_DROP + 0.08 + (rows ? PTR_LINE * rows + 0.12 : 0);
  }
  for (const s of spans) {
    const y = laneY[s.lane];
    out.push(`  \\draw[decorate, decoration={brace, mirror, amplitude=4pt, raise=1pt}, draw=${strokeOf(s.i)}, line width=0.6pt] `
      + `${pt(s.x0 + 0.03, y)} -- ${pt(s.x1 - 0.03, y)};`);
    // TikZ sizes a decorated path from the path it was GIVEN, not from the brace it
    // drew, so an unlabelled brace at the bottom lane gets its nub cropped off by
    // standalone. This invisible path puts the brace's real extent back in the box.
    out.push(`  \\path ${pt(s.x0, y - BRACE_DROP)} ${pt(s.x1, y - BRACE_DROP)};`);
    bb.add(s.x0, y).add(s.x1, y - BRACE_DROP);
    if (s.lines.length) {
      const ly = y - BRACE_DROP - 0.08 - (PTR_LINE * s.lines.length) / 2;
      out.push(`  \\node[flab, text=${strokeOf(s.i)}] at ${pt(s.cx, ly)} {${body(s.lines)}};`);
      bb.addRect(s.cx, ly, s.lw + 0.2, PTR_LINE * s.lines.length + 0.1);
    }
  }

  return `% form: array\n${figure(out, bb.size)}`;
}

export const arrayForm: Form<ArraySpec> = {
  id: 'array',
  title: 'Array — indexed cells, pointers and ranges',
  when: 'a linear indexed structure and WHERE in it the algorithm is looking: two pointers, a sliding window, a partition boundary, the live interval of a binary search, a ring buffer head/tail.',
  notFor: 'a 2-D grid or a table of rows and columns (use matrix), values whose SIZE is the point (use bar), the order of operations on the array (use flow), parent-child links (use tree), or bytes of a header (use packet).',
  shape: `{"cells":["4","2","7","1","9"],"indices":true,
 "pointers":[{"at":0,"label":"start"},{"at":4,"label":"i"}],
 "ranges":[{"from":2,"to":4,"label":"window k = 3"}]}
- 1 to ${MAX_CELLS} cells, each a SHORT value (a number, a char, one word). "at"/"from"/"to" are 0-based cell indices.
- pointers (max ${MAX_POINTERS}): name the variable — "i", "lo", "pivot". Two on the same index stack above it.
- ranges (max ${MAX_RANGES}): a span the algorithm treats as one thing — "sorted", "window", "> pivot". Its cells get tinted.
- set "indices": false only when the positions genuinely do not matter.`,
  example: {
    cells: ['4', '2', '7', '1', '9', '3', '5', '8'],
    indices: true,
    pointers: [
      { at: 2, label: 'start' },
      { at: 4, label: 'i' },
      { at: 4, label: 'max' },
    ],
    ranges: [
      { from: 2, to: 4, label: 'window k = 3, sum = 17' },
      { from: 0, to: 1, label: 'left the window' },
    ],
  },
  parse,
  emit,
};
