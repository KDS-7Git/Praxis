// ── curve: a plot with named axes and annotated points ───────────────────────
//
// The figure this module was built for. Asked for "a latency distribution with
// p50/p95/p99 marked", the prompt-only pipeline returned four rounded boxes reading
// Latency -> p50 -> p95 -> p99, joined by arrows labelled "distribution", "long tail"
// and "right". It compiled. It taught nothing.
//
// So the model never touches geometry here. It names the axes, picks a NAMED shape
// ("longtail", "nlogn") or hands over points already in 0..1, and says which x
// positions matter. Every sample, every dot and every leader is computed below, which
// is what makes it impossible for a mark to land on the curve, on another mark, or
// off the plate — the three things the old figures did constantly.
//
// No pgfplots: it is not in the sandbox's library list (see render.ts TIKZ_LIBS) and
// it is not needed. A polyline of 88 computed samples is indistinguishable from a
// plotted function at 9.6cm wide.
import {
  BBox, body, clamp, figure, fillOf, n, nid, pt, strokeOf, tex, textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, list, num, obj, optStr,
} from './types.js';

// ── Spec ─────────────────────────────────────────────────────────────────────
export type CurveShape =
  | 'linear' | 'log' | 'exp' | 'sigmoid' | 'longtail' | 'normal' | 'step'
  | 'sqrt' | 'nlogn' | 'quadratic' | 'decay' | 'flat' | 'sawtooth';

/** A point of interest ON the curve: an x fraction, a name, and optionally its value. */
interface Mark { at: number; label: string; value: string; }
interface Curve {
  label: string;
  shape: CurveShape;
  /** Explicit samples in 0..1, sorted by x. Non-empty means "ignore `shape`". */
  points: [number, number][];
  marks: Mark[];
}
/** `from`/`to` are both null unless the author gave real numbers for both. */
interface Axis { label: string; unit: string; from: number | null; to: number | null; }

export interface CurveSpec {
  x: Axis;
  y: Axis;
  curves: Curve[];
  note: string;
}

const MAX_CURVES = 3;
const MAX_MARKS = 4;
/**
 * Marks across the WHOLE figure, not per curve.
 *
 * Three curves times four marks is twelve annotated points on one 9.6x5.2cm plot, and
 * measured on the worst realistic spec, the label placer runs out of clear space at
 * ten: two labels end up on top of each other because there is genuinely nowhere left
 * to put them. Eight always places cleanly, so eight is the cap.
 */
const MAX_MARKS_TOTAL = 8;
/** A mark names a point ("p95", "the knee"). Past this it is a sentence, and sentences
 *  go in "note" — a 44-character mark needs a 3cm box, and four of those do not fit. */
const MARK_CHARS = 30;
/** Samples per generated curve. Dense enough that the polyline reads as a smooth line. */
const SAMPLES = 88;

// ── Shape generators ─────────────────────────────────────────────────────────
// Each maps t in 0..1 to y in 0..1, normalised so the interesting part fills the box —
// a curve that peaks at 0.08 of the plot height is a flat line to a reader.
//
// These are named after what a curriculum author says out loud ("it has a long tail",
// "it is n log n"), because that is the only vocabulary a 7B reliably picks from. It
// cannot choose a variance, and it must not have to.
const EXP3 = Math.exp(3);
const DECAY3 = Math.exp(-3);
const SIG = (t: number) => 1 / (1 + Math.exp(-10 * (t - 0.5)));

/** Lognormal density, mode near t=0.2, ~7% of peak still standing at t=1. */
function longtail(t: number): number {
  if (t <= 0) return 0;
  const m = Math.log(0.2) + 0.49; // mode = exp(m - s^2) with s = 0.7
  const s = 0.7;
  const f = (u: number) => Math.exp(-((Math.log(u) - m) ** 2) / (2 * s * s)) / u;
  return f(t) / f(Math.exp(m - s * s));
}

const GEN: Record<Exclude<CurveShape, 'step' | 'sawtooth'>, (t: number) => number> = {
  linear: (t) => t,
  quadratic: (t) => t * t,
  sqrt: (t) => Math.sqrt(t),
  log: (t) => Math.log(1 + 9 * t) / Math.LN10,
  exp: (t) => (Math.exp(3 * t) - 1) / (EXP3 - 1),
  decay: (t) => (Math.exp(-3 * t) - DECAY3) / (1 - DECAY3),
  flat: () => 0.12,
  sigmoid: (t) => (SIG(t) - SIG(0)) / (SIG(1) - SIG(0)),
  nlogn: (t) => (t * Math.log(1 + 63 * t)) / Math.log(64),
  normal: (t) => Math.exp(-((t - 0.5) ** 2) / (2 * 0.16 * 0.16)),
  longtail,
};

// The two shapes whose whole point is a corner. Sampling them as a function draws the
// riser as a steep ramp, which is exactly the lie a step chart exists to avoid.
const STEP_PTS: [number, number][] = [[0, 0.12], [0.5, 0.12], [0.5, 0.88], [1, 0.88]];
const SAW_PTS: [number, number][] = [
  [0, 0.14], [0.28, 0.92], [0.28, 0.46], [0.58, 0.95], [0.58, 0.48], [0.88, 0.95], [0.88, 0.5], [1, 0.72],
];

const SHAPES = Object.keys(GEN).concat('step', 'sawtooth') as CurveShape[];

/** What a model actually writes, mapped to what we draw. Cheaper than a round-trip. */
const SYNONYMS: Record<string, CurveShape> = {
  logarithmic: 'log', logn: 'log', olog: 'log', binary: 'log',
  exponential: 'exp', growth: 'exp', on: 'linear', olinear: 'linear',
  scurve: 'sigmoid', logistic: 'sigmoid', adoption: 'sigmoid',
  lognormal: 'longtail', skewed: 'longtail', heavytail: 'longtail', tail: 'longtail', latency: 'longtail',
  gaussian: 'normal', bell: 'normal', normaldistribution: 'normal',
  staircase: 'step', stepped: 'step', saw: 'sawtooth', tcp: 'sawtooth',
  root: 'sqrt', squareroot: 'sqrt', linearithmic: 'nlogn', nlgn: 'nlogn',
  quadratic2: 'quadratic', square: 'quadratic', on2: 'quadratic', power: 'quadratic',
  constant: 'flat', o1: 'flat', flatline: 'flat',
  exponentialdecay: 'decay', falloff: 'decay', cooling: 'decay',
};
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/[\s_()-]+/g, '');

// ── Parse ────────────────────────────────────────────────────────────────────
function parseAxis(raw: unknown, field: 'x' | 'y', adj: Adjustment[]): Axis {
  const r = obj(raw);
  // 60 chars is what two lines of the rotated y label hold at 5.2cm; the x label has
  // room for more, but an axis name that long is a sentence and belongs in "note".
  const label = optStr(
    typeof raw === 'string' || typeof raw === 'number' ? raw : (r.label ?? r.name ?? r.title ?? r.text), 60,
  );
  // The one thing this form refuses to guess. A plot whose axes are unnamed is the
  // decoration this module exists to stop shipping, so it is worth the round-trip.
  if (!label) {
    throw new SpecError(`"${field}" needs a name: send "${field}":{"label":"what this axis measures","unit":"optional unit"}.`);
  }
  const rawFrom = r.from ?? r.min ?? r.start;
  const rawTo = r.to ?? r.max ?? r.end;
  const given = (v: unknown) => v !== undefined && v !== null && v !== '';
  let from = given(rawFrom) ? num(rawFrom, `${field}.from`, NaN) : NaN;
  let to = given(rawTo) ? num(rawTo, `${field}.to`, NaN) : NaN;
  if (Number.isFinite(from) !== Number.isFinite(to)) {
    adj.push({ field: `${field}`, note: 'dropped the scale — ticks need BOTH "from" and "to"' });
    from = NaN; to = NaN;
  }
  if (Number.isFinite(from) && from === to) {
    adj.push({ field: `${field}`, note: `dropped the scale — "from" and "to" are both ${from}` });
    from = NaN; to = NaN;
  }
  if (Number.isFinite(from) && from > to) {
    adj.push({ field: `${field}`, note: 'swapped "from" and "to" — the axis runs left to right' });
    [from, to] = [to, from];
  }
  return {
    label,
    unit: optStr(r.unit ?? r.units, 22), // "requests per second" is a unit, and it fits

    from: Number.isFinite(from) ? from : null,
    to: Number.isFinite(to) ? to : null,
  };
}

/** A linear rescaling of one authored coordinate into the 0..1 box the emitter draws in. */
interface Scale { lo: number; span: number; from: 'axis' | 'data'; }
const applyScale = (v: number, s: Scale | null) => (s ? clamp((v - s.lo) / s.span, 0, 1) : clamp(v, 0, 1));

/**
 * Explicit points, forced into 0..1.
 *
 * A model asked for fractions sends real data a good fraction of the time
 * ([[0,120],[1,4800]]), so out-of-range values are rescaled rather than rejected — the
 * SHAPE it sent is exactly right, only the units are wrong.
 *
 * Which range it is rescaled BY matters: if the axis declared `from`/`to`, that is the
 * one, because those numbers are printed on the ticks. Normalising to the data's own
 * min/max instead put a 58-segment peak against a tick reading 64, which is a figure
 * that lies quietly — the worst kind. The data's own range is only used when the axis
 * carries no numbers at all, where nothing can contradict it.
 */
function parsePoints(raw: unknown, field: string, adj: Adjustment[], ax: Axis, ay: Axis): { points: [number, number][]; xScale: Scale | null } {
  const rows = Array.isArray(raw) ? raw : [];
  const pts: [number, number][] = [];
  // A bare list of heights — [0.1, 0.4, 0.9] — is a series too, and it is what a model
  // sends when it forgets the pairs. Spread it evenly along x rather than dropping it.
  // `typeof` first: num() on the array [0,0] strips the comma and reads it as 0, which
  // would swallow every properly-paired list into this branch.
  const bare = rows.length >= 2
    && rows.every((r) => (typeof r === 'number' || typeof r === 'string') && Number.isFinite(num(r, field, NaN)));
  if (bare) {
    adj.push({ field, note: 'was a flat list of y values — spaced them evenly along x' });
    rows.forEach((v, i) => pts.push([i / (rows.length - 1), num(v, field, 0)]));
  } else {
    for (const row of rows) {
      const pair = Array.isArray(row) ? row : [obj(row).x, obj(row).y];
      const px = num(pair[0], field, NaN);
      const py = num(pair[1], field, NaN);
      if (Number.isFinite(px) && Number.isFinite(py)) pts.push([px, py]);
    }
  }
  if (pts.length < 2) return { points: [], xScale: null };
  pts.sort((a, b) => a[0] - b[0]);
  // Every x the same is not a curve, it is a vertical line. Read it as a series instead
  // of dividing by a zero span and stacking the whole thing on the y axis.
  if (pts[pts.length - 1][0] - pts[0][0] < 1e-9) {
    adj.push({ field, note: 'every x was the same value — spaced the points evenly along x' });
    pts.forEach((p, i) => { p[0] = i / (pts.length - 1); });
  }
  const scaleFor = (vals: number[], axis: Axis): Scale | null => {
    const lo = Math.min(...vals), hi = Math.max(...vals);
    if (lo >= 0 && hi <= 1) return null; // already fractions
    if (axis.from !== null && axis.to !== null) return { lo: axis.from, span: axis.to - axis.from, from: 'axis' };
    return { lo, span: hi - lo > 1e-9 ? hi - lo : 1, from: 'data' };
  };
  const xScale = scaleFor(pts.map((p) => p[0]), ax);
  const yScale = scaleFor(pts.map((p) => p[1]), ay);
  if (xScale || yScale) {
    const how = [xScale && `x by the ${xScale.from} range`, yScale && `y by the ${yScale.from} range`].filter(Boolean).join(', ');
    adj.push({ field, note: `values were not fractions — rescaled to 0..1 (${how})` });
  }
  return {
    points: pts.map(([a, b]) => [applyScale(a, xScale), applyScale(b, yScale)] as [number, number]),
    xScale,
  };
}

function parse(raw: unknown): ParseResult<CurveSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);
  const x = parseAxis(r.x ?? r.xAxis ?? r.horizontal, 'x', adjustments);
  const y = parseAxis(r.y ?? r.yAxis ?? r.vertical, 'y', adjustments);

  const items = list(r.curves ?? r.series ?? r.lines ?? r.plots, 'curves', 1, MAX_CURVES, adjustments);
  const seen = new Set<string>();
  const curves: Curve[] = items.map((it, ci) => {
    const rec = obj(it);
    const label = optStr(rec.label ?? rec.name ?? rec.title ?? (typeof it === 'string' ? it : ''), 40);
    const field = `curves[${ci}]`;
    const { points, xScale } = parsePoints(rec.points ?? rec.data ?? rec.values, `${field}.points`, adjustments, x, y);

    const asked = norm(rec.shape ?? rec.curve ?? rec.type ?? rec.kind);
    const shape = (SHAPES.find((s) => s === asked) ?? SYNONYMS[asked] ?? 'linear') as CurveShape;
    if (!points.length && asked && shape === 'linear' && asked !== 'linear') {
      adjustments.push({ field: `${field}.shape`, note: `"${asked}" is not a known shape — drew it linear; use one of ${SHAPES.join(', ')} or send "points"` });
    }
    if (!points.length && !asked) {
      adjustments.push({ field: `${field}.shape`, note: 'missing — drew it linear' });
    }
    // Two curves generated from the same name are the SAME polyline: one hides the
    // other completely. They still get separate dash patterns below so both are
    // visible, but the model is told, because points are what it actually wanted.
    const key = points.length ? `p${ci}` : shape;
    if (seen.has(key)) {
      adjustments.push({ field: `${field}.shape`, note: `"${shape}" is already drawn by an earlier curve — they coincide; send "points" for one of them` });
    }
    seen.add(key);

    const rawMarks = list(rec.marks ?? rec.points_of_interest ?? rec.annotations ?? [], `${field}.marks`, 0, MAX_MARKS, adjustments);
    const marks: Mark[] = rawMarks.map((m, mi) => {
      const mr = obj(m);
      const rawLabel = mr.label ?? mr.name ?? mr.text ?? (typeof m === 'string' ? m : '');
      const mLabel = optStr(rawLabel, MARK_CHARS) || `p${mi + 1}`;
      if (String(rawLabel ?? '').trim().length > MARK_CHARS) {
        adjustments.push({ field: `${field}.marks[${mi}].label`, note: 'shortened — a mark names a point on the curve; a sentence belongs in "note"' });
      }
      let at = num(mr.at ?? mr.x ?? mr.pos, `${field}.marks[${mi}].at`, NaN);
      if (!Number.isFinite(at)) {
        at = (mi + 1) / (rawMarks.length + 1);
        adjustments.push({ field: `${field}.marks[${mi}].at`, note: 'missing — spaced it evenly along x' });
      } else if (at < 0 || at > 1) {
        // "at": 410 on an axis that runs 0..600 is a VALUE, not a fraction, and reading
        // it as one is both what the author meant and the only way the dot lands under
        // the tick it belongs to. Same transform this curve's own points got.
        const s = xScale ?? (x.from !== null && x.to !== null ? { lo: x.from, span: x.to - x.from, from: 'axis' as const } : null);
        if (s) {
          adjustments.push({ field: `${field}.marks[${mi}].at`, note: `${n(at)} is outside 0..1 — read as a value on the x axis` });
          at = (at - s.lo) / s.span;
        } else {
          adjustments.push({ field: `${field}.marks[${mi}].at`, note: `${n(at)} is outside 0..1 — clamped; "at" is a FRACTION of the x axis` });
        }
      }
      return { at: clamp(at, 0.02, 0.98), label: mLabel, value: optStr(mr.value ?? mr.at_value ?? mr.detail, 20) };
    });
    return { label, shape, points, marks };
  });

  // The per-curve cap is not enough on its own: three curves each within their limit
  // still add up to twelve dots, which is more annotation than the plot has clear space
  // for. Trimmed from the last curve backwards, so the first curve — the one the lesson
  // is usually about — keeps all of its marks.
  const asked = curves.reduce((s, c) => s + c.marks.length, 0);
  if (asked > MAX_MARKS_TOTAL) {
    adjustments.push({ field: 'curves[].marks', note: `kept the first ${MAX_MARKS_TOTAL} of ${asked} marks — more than that cannot be labelled without the labels overlapping` });
    let budget = MAX_MARKS_TOTAL;
    for (const c of curves) {
      c.marks = c.marks.slice(0, Math.max(0, Math.min(c.marks.length, budget)));
      budget -= c.marks.length;
    }
  }

  // A legend needs names. One curve does not — it is labelled in place, or not at all.
  if (curves.length > 1 && curves.some((c) => !c.label)) {
    throw new SpecError('Every curve needs a "label" when there is more than one — that is what the legend prints.');
  }
  // 170 chars is two full lines under a 9.6cm plot; past that it is a paragraph, and the
  // lesson body is where a paragraph goes.
  return { spec: { x, y, curves, note: optStr(r.note ?? r.caption ?? r.takeaway, 170) }, adjustments };
}

// ── Geometry helpers ─────────────────────────────────────────────────────────
interface P { x: number; y: number; }
interface Rect { x0: number; y0: number; x1: number; y1: number; }

const rect = (cx: number, cy: number, w: number, h: number): Rect =>
  ({ x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 });
const hit = (a: Rect, b: Rect, pad = 0) =>
  !(a.x1 + pad < b.x0 || b.x1 + pad < a.x0 || a.y1 + pad < b.y0 || b.y1 + pad < a.y0);

const side = (a: P, b: P, c: P) => Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
function segSeg(a: P, b: P, c: P, d: P): boolean {
  return side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b);
}
/** Does the segment a-b touch the rectangle? Used to keep a label off every curve. */
function segRect(a: P, b: P, r: Rect): boolean {
  if (Math.max(a.x, b.x) < r.x0 || Math.min(a.x, b.x) > r.x1) return false;
  if (Math.max(a.y, b.y) < r.y0 || Math.min(a.y, b.y) > r.y1) return false;
  const inside = (p: P) => p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1;
  if (inside(a) || inside(b)) return true;
  const c: P[] = [{ x: r.x0, y: r.y0 }, { x: r.x1, y: r.y0 }, { x: r.x1, y: r.y1 }, { x: r.x0, y: r.y1 }];
  return segSeg(a, b, c[0], c[1]) || segSeg(a, b, c[1], c[2]) || segSeg(a, b, c[2], c[3]) || segSeg(a, b, c[3], c[0]);
}

/**
 * Where the ray from a rectangle's centre towards `from` leaves the rectangle.
 *
 * The leader is drawn to THIS point rather than to `(nodename)`, because TikZ can only
 * clip a path at a node that has already been declared — and the labels have to be
 * declared last so their paper fill knocks out the leaders behind them, not in front.
 */
function edgeToward(r: Rect, from: P): P {
  const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
  const dx = from.x - cx, dy = from.y - cy;
  const sx = Math.abs(dx) > 1e-6 ? ((r.x1 - r.x0) / 2) / Math.abs(dx) : Infinity;
  const sy = Math.abs(dy) > 1e-6 ? ((r.y1 - r.y0) / 2) / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy, 1);
  return { x: cx + dx * s, y: cy + dy * s };
}

/** Height of the curve at an x, interpolated. Vertical segments are skipped, not divided by. */
function yAt(poly: P[], px: number): number {
  if (px <= poly[0].x) return poly[0].y;
  const last = poly[poly.length - 1];
  if (px >= last.x) return last.y;
  for (let i = 1; i < poly.length; i++) {
    const a = poly[i - 1], b = poly[i];
    if (px <= b.x && b.x > a.x) return a.y + ((b.y - a.y) * (px - a.x)) / (b.x - a.x);
  }
  return last.y;
}

/** Samples for one curve, in 0..1. Explicit points win over the named shape. */
function samples(c: Curve): [number, number][] {
  if (c.points.length >= 2) return c.points;
  if (c.shape === 'step') return STEP_PTS;
  if (c.shape === 'sawtooth') return SAW_PTS;
  const f = GEN[c.shape as Exclude<CurveShape, 'step' | 'sawtooth'>];
  const out: [number, number][] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t = i / (SAMPLES - 1);
    out.push([t, clamp(f(t), 0, 1)]);
  }
  return out;
}

/** Tick text. Long numbers get a k/M/B suffix — "1200000" under an axis is unreadable. */
function tickText(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return `${trim(v / 1e9)}B`;
  if (a >= 1e6) return `${trim(v / 1e6)}M`;
  if (a >= 1e4) return `${trim(v / 1e3)}k`;
  return trim(v);
}
const trim = (v: number) => String(Math.round(v * 100) / 100);

const DASH = ['', ', dash pattern=on 4pt off 2.2pt', ', dash pattern=on 1.3pt off 1.7pt'];

// ── Emit ─────────────────────────────────────────────────────────────────────
function emit(spec: CurveSpec): string {
  const { x, y, curves, note } = spec;
  const out: string[] = [];
  const bb = new BBox();

  // The plot box is fixed: every curve figure in the course should be the same size
  // and the same aspect, or two of them side by side read as two different scales.
  const PW = 9.6, PH = 5.2;
  const polys: P[][] = curves.map((c) => samples(c).map(([tx, ty]) => ({ x: tx * PW, y: ty * PH })));

  // ── Ticks ─────────────────────────────────────────────────────────────────
  // Only where there are real numbers. An axis labelled "requests" with no scale gets
  // no ticks and no grid, because inventing 0/50/100 there would be a lie in ink.
  const FRACS = [0, 0.5, 1];
  const xTicks = x.from !== null && x.to !== null
    ? FRACS.map((f) => ({ f, s: tex(tickText(x.from! + (x.to! - x.from!) * f)) })) : [];
  const yTicks = y.from !== null && y.to !== null
    ? FRACS.map((f) => ({ f, s: tex(tickText(y.from! + (y.to! - y.from!) * f)) })) : [];
  const yTickW = yTicks.length ? textWidth(yTicks.map((t) => t.s), 'scriptsize') + 0.22 : 0.12;

  // ── Grid, axes ────────────────────────────────────────────────────────────
  for (const t of yTicks) {
    if (t.f === 0) continue; // that one IS the x axis
    out.push(`  \\draw[fgrid] ${pt(0, t.f * PH)} -- ${pt(PW, t.f * PH)};`);
  }
  out.push(`  \\draw[faxis] ${pt(0, 0)} -- ${pt(PW + 0.42, 0)};`);
  out.push(`  \\draw[faxis] ${pt(0, 0)} -- ${pt(0, PH + 0.42)};`);
  bb.addRect(PW / 2, PH / 2, PW, PH).add(PW + 0.42, 0).add(0, PH + 0.42);

  // ── Curves ────────────────────────────────────────────────────────────────
  // A single curve is filled: that is what makes a distribution read as a distribution
  // rather than as a wiggly line. Two or three are never filled — the fills would
  // occlude each other and the reader would be decoding transparency, not the shapes.
  const coords = (poly: P[]) => {
    const parts = poly.map((p) => pt(p.x, p.y));
    const rows: string[] = [];
    for (let i = 0; i < parts.length; i += 10) rows.push(parts.slice(i, i + 10).join(' '));
    return rows.join('\n      ');
  };
  polys.forEach((poly, i) => {
    if (curves.length === 1) {
      out.push(`  \\path[fill=${fillOf(i)}] ${pt(poly[0].x, 0)} -- plot coordinates {${coords(poly)}}`
        + ` -- ${pt(poly[poly.length - 1].x, 0)} -- cycle;`);
    }
    out.push(`  \\draw[draw=${strokeOf(i)}, line width=1pt, line join=round${DASH[i]}]`
      + ` plot coordinates {${coords(poly)}};`);
  });

  // ── Marks ─────────────────────────────────────────────────────────────────
  // Every dot is placed on its own curve by construction. The LABEL is the part that
  // used to collide with everything, so it is searched for: sixteen directions around
  // the dot at three gaps, then a lattice over the whole plot for a mark that has no
  // clear space beside it at all. The first placement that touches nothing wins, and
  // the preferred directions lean away from the local slope — which is why a mark on a
  // rising line labels up-left and one on a falling line up-right.
  //
  // The search scores the LEADER as well as the box, which the first version of this
  // emitter did not. Scoring the box alone drew a leader running along its own curve
  // for two centimetres (it read as a doubled line), and let two leaders cross — which
  // reads as the two labels being swapped, the single worst thing an annotated plot can
  // do. Both were visible only in the PNG; the .tex looked perfect.
  interface Placed { r: Rect; text: string[]; from: P; ci: number; lead: [P, P] | null; }
  const dotRect = (p: P) => rect(p.x, p.y, 0.26, 0.26);

  // Every dot first, THEN every label. Placing each label as its mark came up let a
  // label on curve 0 sit on a dot belonging to curve 2, which had not been computed yet.
  interface Mk { p: P; ci: number; text: string[]; w: number; h: number; rising: boolean; }
  const marks: Mk[] = [];
  curves.forEach((c, ci) => {
    const poly = polys[ci];
    const xLo = poly[0].x, xHi = poly[poly.length - 1].x;
    for (const m of c.marks) {
      const px = clamp(m.at * PW, xLo, xHi);
      // Measured on the bare text, printed with the name in ink over its value in mute:
      // the name is the thing being pointed at, the value is a footnote to it.
      const name = wrapCapped(m.label, 2.35, 2, 'scriptsize');
      const plain = m.value ? [...name, wrapCapped(m.value, 2.35, 1, 'scriptsize').join('')] : name;
      marks.push({
        p: { x: px, y: yAt(poly, px) },
        ci,
        text: plain.map((l, k) => (k < name.length ? `\\textcolor{figink}{${l}}` : l)),
        w: Math.max(0.5, textWidth(plain, 'scriptsize') + 0.22),
        h: 0.31 * plain.length + 0.17,
        rising: yAt(poly, Math.min(xHi, px + 0.3)) >= yAt(poly, Math.max(xLo, px - 0.3)),
      });
    }
  });
  const dots = marks.map((m) => m.p);

  /** How far a rect's centre is from its own edge along a unit direction. */
  const reach = (dx: number, dy: number, w: number, h: number) => Math.min(
    Math.abs(dx) > 1e-6 ? (w / 2) / Math.abs(dx) : Infinity,
    Math.abs(dy) > 1e-6 ? (h / 2) / Math.abs(dy) : Infinity,
  );
  /** 22.5° apart, so a label can slot into a gap that the four diagonals miss. */
  const DIRS = Array.from({ length: 16 }, (_, i) => {
    const a = (i * Math.PI) / 8;
    return [Math.cos(a), Math.sin(a)] as [number, number];
  });
  const dirsFor = (rising: boolean) => {
    // Away from the local slope, and upwards: the two things that keep a label off its
    // own curve without knowing anything else about the picture.
    const vx = rising ? -Math.SQRT1_2 : Math.SQRT1_2;
    return [...DIRS].sort((a, b) => (b[0] * vx + b[1] * Math.SQRT1_2) - (a[0] * vx + a[1] * Math.SQRT1_2));
  };
  const centreOf = (r: Rect): P => ({ x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 });
  /** The leader for a label at `r`, or null when the label already touches its dot. */
  const leaderFor = (r: Rect, from: P): [P, P] | null => {
    const c = centreOf(r);
    const len = Math.hypot(c.x - from.x, c.y - from.y);
    if (len <= 0.34) return null;
    // Starts just off the dot, ends on the box edge: a leader drawn from dot centre to
    // box centre would come out of the dot as a spike and end under the text.
    return [{ x: from.x + ((c.x - from.x) / len) * 0.14, y: from.y + ((c.y - from.y) / len) * 0.14 },
      edgeToward(r, from)];
  };
  /** How many curves a box sits on / a segment crosses. Per curve, not per segment. */
  const boxOnCurves = (r: Rect) => polys.filter((q) => q.some((_, i) => i > 0 && segRect(q[i - 1], q[i], r))).length;
  const cutsCurves = (a: P, b: P) => polys.filter((q) => q.some((_, i) => i > 0 && segSeg(a, b, q[i - 1], q[i]))).length;
  // Stay on the plate: inside the plot horizontally (a little overhang right is fine,
  // there is nothing there), above the x axis, not far over the top.
  const onPlate = (r: Rect) => r.x0 >= 0.06 && r.x1 <= PW + 1.65 && r.y0 >= 0.1 && r.y1 <= PH + 0.95;

  const placed: Placed[] = [];
  for (const m of marks) {
    const { p, w, h } = m;
    const cands: Rect[] = [];
    for (const gap of [0.30, 0.55, 0.95]) {
      for (const [dx, dy] of dirsFor(m.rising)) {
        const d = reach(dx, dy, w, h) + gap;
        cands.push(rect(p.x + dx * d, p.y + dy * d, w, h));
      }
    }
    // The fallback lattice, nearest first. Three long labels on three curves leave no
    // room beside any dot; the honest answer is a longer leader into real white space,
    // not a label dropped on top of the data.
    const far: Rect[] = [];
    for (let cx = 0.06 + w / 2; cx <= PW + 1.65 - w / 2 + 1e-6; cx += 0.4) {
      for (let cy = 0.1 + h / 2; cy <= PH + 0.95 - h / 2 + 1e-6; cy += 0.4) far.push(rect(cx, cy, w, h));
    }
    const away = (r: Rect) => Math.hypot(centreOf(r).x - p.x, centreOf(r).y - p.y);
    far.sort((a, b) => away(a) - away(b));

    let best: { r: Rect; lead: [P, P] | null; total: number } | null = null;
    for (const r of [...cands, ...far]) {
      if (!onPlate(r)) continue;
      const lead = leaderFor(r, p);
      // Text over text is illegible; text over a curve punches a hole in the data; a long
      // leader is merely ugly. The weights say exactly that, and they are weighed against
      // a distance of at most ~11cm, so "overlap another label" always loses to "walk to
      // the far side of the plot" — which is what the worst case actually needs.
      let bad = 3 * boxOnCurves(r);
      for (const q of placed) if (hit(q.r, r, 0.1)) bad += 6;
      for (const d of dots) if (d !== p && hit(dotRect(d), r)) bad += 5;
      if (lead) {
        bad += 2 * cutsCurves(lead[0], lead[1]);
        for (const q of placed) {
          if (q.lead && segSeg(lead[0], lead[1], q.lead[0], q.lead[1])) bad += 3;
          if (segRect(lead[0], lead[1], q.r)) bad += 3;
        }
        for (const d of dots) if (d !== p && segRect(lead[0], lead[1], dotRect(d))) bad += 3;
      }
      // Distance is the tiebreak, not a rule: 0.30/cm keeps the label next to its dot
      // whenever it can be, and still buys the whole width of the plot to avoid a clash.
      const total = bad + 0.30 * away(r);
      if (!best || total < best.total) best = { r, lead, total };
      if (bad === 0) break;
    }
    const r = best ? best.r : rect(p.x, Math.min(PH + 0.6, p.y + h / 2 + 0.5), w, h);
    placed.push({ r, text: m.text, from: p, ci: m.ci, lead: best ? best.lead : leaderFor(r, p) });
    bb.addRect((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, r.x1 - r.x0, r.y1 - r.y0);
  }

  // Drop-lines say WHERE on the x axis a mark sits, which is the whole point of a
  // percentile. Past six of them they stop being guides and start being a cage.
  if (dots.length <= 6) {
    for (const p of dots) out.push(`  \\draw[fbare, draw=figline, dash pattern=on 1.4pt off 1.6pt] ${pt(p.x, 0)} -- ${pt(p.x, p.y - 0.06)};`);
  }
  // Leader, then dot, then label — each one knocks out what is under it. A leader drawn
  // over its own dot reads as a spike coming off the curve; a leader over the label box
  // reads as a strike-through.
  placed.forEach((q) => {
    if (!q.lead) return; // the label is already touching its dot
    out.push(`  \\draw[fbare] ${pt(q.lead[0].x, q.lead[0].y)} -- ${pt(q.lead[1].x, q.lead[1].y)};`);
  });
  dots.forEach((p, i) => {
    out.push(`  \\draw[draw=figpaper, fill=${strokeOf(placed[i].ci)}, line width=0.9pt] ${pt(p.x, p.y)} circle (2.3pt);`);
  });
  placed.forEach((q, i) => {
    out.push(`  \\node[flab, fill=figpaper, inner xsep=2pt, inner ysep=1.5pt] (${nid('cm', i)})`
      + ` at ${pt((q.r.x0 + q.r.x1) / 2, (q.r.y0 + q.r.y1) / 2)} {${body(q.text)}};`);
  });

  // ── One curve: label it in place ──────────────────────────────────────────
  // With no legend the curve's name would otherwise be dropped on the floor. It goes in
  // whichever top corner the curve is not using, in the curve's own colour, so no key
  // is needed to connect the two.
  if (curves.length === 1 && curves[0].label) {
    const lines = wrapCapped(curves[0].label, 3.4, 2, 'scriptsize');
    const w = textWidth(lines, 'scriptsize') + 0.24, h = 0.31 * lines.length + 0.18;
    const cands: Rect[] = [
      rect(PW - 0.14 - w / 2, PH - 0.12 - h / 2, w, h),
      rect(0.14 + w / 2, PH - 0.12 - h / 2, w, h),
      rect(PW - 0.14 - w / 2, 0.14 + h / 2, w, h),
      rect(PW / 2, PH + 0.16 + h / 2, w, h),
    ];
    const clean = cands.find((r) => !boxOnCurves(r)
      && !placed.some((q) => hit(q.r, r, 0.1) || (q.lead && segRect(q.lead[0], q.lead[1], r)))
      && !dots.some((d) => hit(dotRect(d), r))) ?? cands[3];
    out.push(`  \\node[flab, text=${strokeOf(0)}, fill=figpaper, inner xsep=2pt, inner ysep=1.5pt]`
      + ` at ${pt((clean.x0 + clean.x1) / 2, (clean.y0 + clean.y1) / 2)} {${body(lines)}};`);
    bb.addRect((clean.x0 + clean.x1) / 2, (clean.y0 + clean.y1) / 2, w, h);
  }

  // ── Ticks and axis names ──────────────────────────────────────────────────
  for (const t of yTicks) {
    out.push(`  \\draw[frule] ${pt(0, t.f * PH)} -- ${pt(-0.09, t.f * PH)};`);
    out.push(`  \\node[flab, anchor=east] at ${pt(-0.14, t.f * PH)} {${t.s}};`);
  }
  for (const t of xTicks) {
    out.push(`  \\draw[frule] ${pt(t.f * PW, 0)} -- ${pt(t.f * PW, -0.09)};`);
    out.push(`  \\node[flab, anchor=north] at ${pt(t.f * PW, -0.13)} {${t.s}};`);
  }
  const axisName = (a: Axis, maxCm: number) => {
    const withUnit = a.unit ? `${a.label} (${a.unit})` : a.label;
    return wrapCapped(withUnit, maxCm, 2, 'small');
  };
  const yName = axisName(y, PH);
  const xName = axisName(x, PW);
  const yLabX = -(yTickW + 0.30 + 0.17 * yName.length);
  out.push(`  \\node[flab, font=\\small, rotate=90] at ${pt(yLabX, PH / 2)} {${body(yName)}};`);
  bb.addRect(yLabX, PH / 2, 0.34 * yName.length, textWidth(yName, 'small'));
  if (yTicks.length) bb.add(-yTickW, 0);

  const tickH = xTicks.length ? 0.45 : 0.12;
  const xLabTop = -(tickH + 0.14);
  out.push(`  \\node[flab, font=\\small, anchor=north] at ${pt(PW / 2, xLabTop)} {${body(xName)}};`);
  const xLabH = 0.36 * xName.length;
  bb.addRect(PW / 2, xLabTop - xLabH / 2, textWidth(xName, 'small'), xLabH);
  let cursor = xLabTop - xLabH - 0.26;

  // ── Legend ────────────────────────────────────────────────────────────────
  // Only for 2-3 curves, and always BELOW the plot in rows that fit: a legend floated
  // into a corner of the plot is one long label away from sitting on the data.
  if (curves.length > 1) {
    const swatch = 0.55, gap = 0.7;
    const entries = curves.map((c, i) => {
      const lines = wrapCapped(c.label, 3.6, 2, 'scriptsize');
      return { i, lines, w: swatch + 0.14 + textWidth(lines, 'scriptsize') };
    });
    const rows: (typeof entries)[] = [];
    for (const e of entries) {
      const row = rows[rows.length - 1];
      if (row && row.reduce((s, q) => s + q.w + gap, 0) + e.w <= PW) row.push(e);
      else rows.push([e]);
    }
    for (const row of rows) {
      const total = row.reduce((s, q) => s + q.w, 0) + gap * (row.length - 1);
      const rowH = 0.34 * Math.max(...row.map((e) => e.lines.length)) + 0.12;
      let lx = PW / 2 - total / 2;
      const ly = cursor - rowH / 2;
      for (const e of row) {
        out.push(`  \\draw[draw=${strokeOf(e.i)}, line width=1pt${DASH[e.i]}] ${pt(lx, ly)} -- ${pt(lx + swatch, ly)};`);
        // align=left, not flab's centring: a two-line entry centred inside its own width
        // hangs its second line in mid-air next to a swatch that points at nothing.
        out.push(`  \\node[flab, anchor=west, align=left, text=figink] at ${pt(lx + swatch + 0.12, ly)} {${body(e.lines)}};`);
        lx += e.w + gap;
      }
      bb.addRect(PW / 2, ly, Math.max(total, 1), rowH);
      cursor -= rowH + 0.06;
    }
    cursor -= 0.08;
  }

  // ── Note ──────────────────────────────────────────────────────────────────
  if (note) {
    const lines = wrapCapped(note, PW, 2, 'scriptsize');
    out.push(`  \\node[fnote, anchor=north west] at ${pt(0, cursor)} {${body(lines)}};`);
    bb.addRect(textWidth(lines, 'scriptsize') / 2, cursor - 0.31 * lines.length / 2, textWidth(lines, 'scriptsize'), 0.31 * lines.length);
  }

  return `% form: curve\n${figure(out, bb.size)}`;
}

// ── The form ─────────────────────────────────────────────────────────────────
export const curveForm: Form<CurveSpec> = {
  id: 'curve',
  title: 'Curve — a plot with named axes and annotated points',
  when: 'how one quantity moves with another and WHERE the interesting points sit on it: a latency distribution with p50/p95/p99, cost against input size, throughput as concurrency rises, a congestion window over time.',
  notFor: 'a handful of independent values to compare (use bar), one total split into parts (use budget/partition), dated events with no y quantity (use timeline), or stages in an order (use flow) — a curve needs a continuous x that means something.',
  shape: `{"x":{"label":"request latency","unit":"ms","from":0,"to":600},"y":{"label":"requests"},
 "curves":[{"label":"steady state","shape":"longtail",
   "marks":[{"at":0.3,"label":"p50","value":"150 ms"},{"at":0.62,"label":"p95"}]}],
 "note":"optional one line under the plot"}
- shape: linear log exp sigmoid longtail normal step sqrt nlogn quadratic decay flat sawtooth.
  Or replace "shape" with "points":[[0,0],[0.4,0.75],[1,0.9]] — x and y both 0..1.
- 1-${MAX_CURVES} curves, up to ${MAX_MARKS} "marks" each and ${MAX_MARKS_TOTAL} in all; "at" is an x fraction 0..1.
  A "label" NAMES a point in under ${MARK_CHARS} characters ("p95", "the knee"); label every curve when there are 2+.
- Give "unit"/"from"/"to" ONLY where the numbers are real; omit them for a qualitative axis.`,
  example: {
    x: { label: 'request latency', unit: 'ms', from: 0, to: 600 },
    y: { label: 'requests in bucket', unit: '', from: null, to: null },
    curves: [
      {
        label: 'checkout API, one hour',
        shape: 'longtail',
        points: [],
        marks: [
          { at: 0.3, label: 'p50', value: '180 ms' },
          { at: 0.62, label: 'p95', value: '370 ms' },
          { at: 0.8, label: 'p99', value: '480 ms' },
        ],
      },
    ],
    note: 'One request in a hundred waits 2.7x the typical wait: a timeout sized from the average fires on the tail, not on the bulk.',
  },
  parse,
  emit,
};
