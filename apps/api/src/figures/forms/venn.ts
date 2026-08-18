// ── venn: overlapping sets, and what lives in the overlap ────────────────────
//
// The form for membership: two or three circles, and the point of the picture is
// what lands where they cross. The old pipeline could not draw this at all — asked
// for CAP it produced three boxes reading Consistency -> Availability -> Partition
// with arrows between them, which states the exact opposite of the theorem (that the
// three are simultaneous claims, and one of them has to go).
//
// Two things decide the whole layout:
//
//  1. A label is only ever printed inside a region when the WHOLE box provably fits
//     inside that region with clearance. The test is exact rather than sampled — a
//     box is inside a disk iff its far corner is (one hypot), and clear of a disk iff
//     the nearest point of the box is (one clamped hypot) — so "the caption spills
//     over the circle border" cannot happen. Because the regions are disjoint, a box
//     that fits inside its own region also cannot touch any other label: no
//     label-vs-label collision test is needed anywhere in this file.
//  2. What does not fit is not shrunk and not crammed. The radius grows first (up to
//     the canvas), then the wrap gets narrower, and only then does the label move
//     outside the diagram on a leader line. That order is deliberate: a Venn whose
//     text has been squeezed into a sliver is unreadable, while a callout is merely
//     less pretty.
//
// The fills are the composite of one tint per circle (`ALPHA` percent of the set's
// stroke colour over paper), computed per REGION and painted with clipping scopes
// rather than with `fill opacity`. Same look — overlaps darken, three-way darkest —
// but the production render path is latex -> DVI -> dvisvgm, and transparency there
// depends on the driver in a way solid fills do not.
import {
  BBox, CANVAS_H, CANVAS_W, body, figure, n, nid, pt, strokeOf, textWidth, wrap, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, clip, labelled, obj, optStr,
} from './types.js';

interface VennSet { label: string; }
/** `of` is the sorted list of set indices this region belongs to and NO others. */
interface VennRegion { of: number[]; label: string; }
export interface VennSpec {
  sets: VennSet[];
  regions: VennRegion[];
}

// Two or three. Four circles cannot show all 15 memberships — the classic four-set
// diagram needs ellipses and is unreadable anyway — so a fourth set is refused rather
// than silently dropped: a Venn missing one of its sets is not a smaller figure, it is
// a wrong one.
const MIN_SETS = 2;
const MAX_SETS = 3;

// Radius search, in cm. The floor keeps a three-circle diagram legible; the ceiling is
// what still leaves room for the set labels inside CANVAS_H (a 3-set union is 2.87R
// tall). Between them the emitter grows the circles until every label fits.
const R_FLOOR = 1.55;
const R_SEED = 2.3;
const R_CEIL = 3.2;
const R_STEP = 0.1;

/** Clear space between a region label and any circle border. Also the gap between two labels. */
const CLEAR = 0.1;
/** Gap between a circle and any box parked outside it. */
const OUT_GAP = 0.24;
/** Gap between two boxes parked outside the circles. */
const OUT_PAD = 0.18;

/** Per-circle tint, in percent of the set's stroke colour over paper. Three layers ≈ 45%. */
const ALPHA = 18;

// The kit's character metrics are bucketed and were measured at \small roman. Checked
// against a real compile they run short elsewhere: 7-17% at \scriptsize (worst measured,
// "pick any two: this" — 1.89cm estimated, 2.22cm typeset) and ~15% at \small\bfseries.
// Everywhere else a few short millimetres are slack in a gap; here they are the
// difference between a caption inside its region and a caption lying across an arc, so
// both are inflated to the pessimistic size before anything is tested against a border.
const FUDGE_SCRIPT = 1.18;
const FUDGE_TITLE = 1.22;
/** Line pitch + node padding, in cm, for the two fonts this form prints. */
const scriptH = (lines: number) => 0.34 * lines + 0.12;
const titleH = (lines: number) => 0.39 * lines + 0.12;

const REGION_LINES = 3;
// A set label wraps narrow on purpose. The bottom two labels of a three-circle diagram
// hang off the diagram diagonally, so every centimetre of label width costs about a
// centimetre of canvas — "Partition tolerance" on one line pushed the figure 2.7cm past
// CANVAS_W and got the whole picture scaled down to pay for it.
// ...with one exception: the top label of a three-circle diagram sits over the middle of
// a union that is already 3R wide, so its width is free and it gets to use fewer lines.
const SET_W = 2.4, SET_W_TOP = 3.6, SET_LINES = 3;
const OUT_W = 3.0;

const DEG = Math.PI / 180;

// ── Parse ────────────────────────────────────────────────────────────────────

/** Resolve one entry of `of` — an index, a 1-based index, or a set's own label — to an index. */
function setIndex(raw: unknown, sets: VennSet[]): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const k = Math.round(raw);
    if (k >= 0 && k < sets.length) return k;
    return k >= 1 && k <= sets.length ? k - 1 : -1;   // 1-based is just as likely
  }
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return -1;
  if (/^\d+$/.test(key)) return setIndex(parseInt(key, 10), sets);
  const exact = sets.findIndex((s) => s.label.toLowerCase() === key);
  if (exact >= 0) return exact;
  return sets.findIndex((s) => {
    const l = s.label.toLowerCase();
    return l.startsWith(key) || key.startsWith(l);
  });
}

/**
 * Turn whatever the model sent for `of` into a bitmask of set indices.
 *
 * Models send this five different ways — `[0,1]`, `["A","B"]`, `"0,1"`, `"A and B"`,
 * `2` — and every one of them means the same region, so all five are accepted. 0 means
 * "unusable", which the caller reports as a dropped region rather than an error: the
 * circles are still worth drawing without one caption.
 */
function regionMask(raw: unknown, sets: VennSet[]): number {
  let parts: unknown[];
  if (Array.isArray(raw)) parts = raw;
  else if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (/^(all|every|both)\b/.test(s)) return (1 << sets.length) - 1;
    parts = s.split(/\s*(?:,|\+|&|\band\b|\bwith\b)\s*/).filter(Boolean);
  } else parts = [raw];

  let mask = 0;
  for (const p of parts) {
    const i = setIndex(p, sets);
    if (i < 0) return 0;
    mask |= 1 << i;
  }
  return mask;
}

/** "0,2" -> "Consistency + Partition tolerance", for error and adjustment messages. */
const maskNames = (mask: number, sets: VennSet[]) =>
  sets.filter((_, i) => mask & (1 << i)).map((s) => s.label).join(' + ');

function parse(raw: unknown): ParseResult<VennSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  const rawSets = (Array.isArray(r.sets ?? r.circles ?? r.groups)
    ? (r.sets ?? r.circles ?? r.groups) as unknown[]
    : []).filter((x) => x !== null && x !== undefined && x !== '');

  if (rawSets.length < MIN_SETS) {
    throw new SpecError(
      `"sets" needs ${MIN_SETS} or ${MAX_SETS} entries; got ${rawSets.length}. One circle has no `
      + `overlap to show. Send the other set(s), or use form "partition" for sides that share nothing.`,
    );
  }
  if (rawSets.length > MAX_SETS) {
    throw new SpecError(
      `"sets" has ${rawSets.length} entries; circles can only show every overlap for ${MAX_SETS}. `
      + `Send ${MIN_SETS}-${MAX_SETS} sets (merge the close ones, or drop the one the lesson needs least), `
      + `or use form "matrix" for which of many items has which of many properties.`,
    );
  }
  const sets: VennSet[] = rawSets.map((it) => ({ label: clip(labelled(it, 'sets').label, 44) }));

  const rawRegions = (Array.isArray(r.regions ?? r.overlaps ?? r.intersections)
    ? (r.regions ?? r.overlaps ?? r.intersections) as unknown[]
    : []).filter((x) => x !== null && x !== undefined && x !== '');

  const regions: VennRegion[] = [];
  const seen = new Set<number>();
  for (const it of rawRegions) {
    const rec = obj(it);
    const label = optStr(rec.label ?? rec.text ?? rec.name ?? rec.contains, 60);
    const mask = regionMask(rec.of ?? rec.sets ?? rec.in ?? rec.between ?? rec.overlap, sets);
    if (!label) {
      adjustments.push({ field: 'regions', note: 'dropped an entry with no "label" — a region is only drawn when it is named' });
      continue;
    }
    if (!mask) {
      adjustments.push({ field: 'regions', note: `dropped "${label}" — its "of" did not name any of the ${sets.length} sets; use 0-based indices, e.g. "of": [0,1]` });
      continue;
    }
    if (seen.has(mask)) {
      adjustments.push({ field: 'regions', note: `dropped "${label}" — ${maskNames(mask, sets)} already has a label, and one region can only carry one` });
      continue;
    }
    seen.add(mask);
    regions.push({ of: sets.map((_, i) => i).filter((i) => mask & (1 << i)), label });
  }

  return { spec: { sets, regions }, adjustments };
}

// ── Geometry ─────────────────────────────────────────────────────────────────

/**
 * Circle centres for `k` sets at radius `R`.
 *
 * Two: centres one radius apart, the textbook proportion — any closer and the lens
 * swallows the crescents, any further and the overlap stops looking like one.
 * Three: an equilateral triangle of side R (circumradius R/sqrt(3)), which is the
 * arrangement in which all seven regions exist and none of them is a hairline. Set 0
 * is on top, then anticlockwise, so the reading order is top, left, right.
 */
function centers(k: number, R: number): { x: number; y: number }[] {
  if (k === 2) return [{ x: -R / 2, y: 0 }, { x: R / 2, y: 0 }];
  const c = R / Math.sqrt(3);
  return [90, 210, 330].map((a) => ({ x: c * Math.cos(a * DEG), y: c * Math.sin(a * DEG) }));
}

/**
 * The centroid of every region, for unit radius.
 *
 * Numerical, on a fine grid, because the analytic centroid of "the lens minus the third
 * disk" is a page of algebra for a number that has to be right to a millimetre. Computed
 * once per k and scaled: the whole arrangement is similar under R, so centroid(R) is
 * exactly R * centroid(1).
 *
 * It is where a label WANTS to go, not where it ends up — the centroid of a crescent is
 * a fine anchor but says nothing about whether a 2cm box fits there, which is what
 * `findSpot` decides.
 */
const CENTROIDS = new Map<number, ({ x: number; y: number } | null)[]>();
function unitCentroids(k: number): ({ x: number; y: number } | null)[] {
  const cached = CENTROIDS.get(k);
  if (cached) return cached;
  const cs = centers(k, 1);
  const out: ({ x: number; y: number } | null)[] = [];
  const sums = new Array(1 << k).fill(0).map(() => ({ x: 0, y: 0, n: 0 }));
  const step = 0.01;
  for (let x = -1.6; x <= 1.6; x += step) {
    for (let y = -1.7; y <= 1.7; y += step) {
      let mask = 0;
      for (let i = 0; i < k; i++) if (Math.hypot(x - cs[i].x, y - cs[i].y) <= 1) mask |= 1 << i;
      if (!mask) continue;
      const s = sums[mask];
      s.x += x; s.y += y; s.n++;
    }
  }
  for (let m = 0; m < (1 << k); m++) out.push(sums[m].n ? { x: sums[m].x / sums[m].n, y: sums[m].y / sums[m].n } : null);
  CENTROIDS.set(k, out);
  return out;
}

interface Rect { x: number; y: number; w: number; h: number; }

/**
 * Is the box centred at (px,py) wholly inside region `mask`, with `m` of clearance?
 *
 * Exact, and two lines: a box lies inside a disk iff its FARTHEST corner does, and a box
 * misses a disk iff the NEAREST point of the box does. No sampling, so there is no grid
 * resolution at which a label sneaks over a border.
 */
function boxInRegion(px: number, py: number, hw: number, hh: number,
  mask: number, cs: { x: number; y: number }[], R: number, m: number): boolean {
  for (let i = 0; i < cs.length; i++) {
    const dx = Math.abs(px - cs[i].x), dy = Math.abs(py - cs[i].y);
    if (mask & (1 << i)) {
      if (Math.hypot(dx + hw, dy + hh) > R - m) return false;
    } else if (Math.hypot(Math.max(0, dx - hw), Math.max(0, dy - hh)) < R + m) return false;
  }
  return true;
}

/** The point nearest `cen` where the box fits inside `mask`, or null if it never does. */
function findSpot(cen: { x: number; y: number }, hw: number, hh: number,
  mask: number, cs: { x: number; y: number }[], R: number): { x: number; y: number } | null {
  if (boxInRegion(cen.x, cen.y, hw, hh, mask, cs, R, CLEAR)) return cen;
  const step = 0.05;
  let best: { x: number; y: number } | null = null;
  let bestD = Infinity;
  for (let dx = -R; dx <= R; dx += step) {
    for (let dy = -R; dy <= R; dy += step) {
      const d = Math.hypot(dx, dy);
      if (d >= bestD) continue;
      if (boxInRegion(cen.x + dx, cen.y + dy, hw, hh, mask, cs, R, CLEAR)) {
        best = { x: cen.x + dx, y: cen.y + dy }; bestD = d;
      }
    }
  }
  return best;
}

const overlaps = (a: Rect, b: Rect, pad: number) =>
  Math.abs(a.x - b.x) < (a.w + b.w) / 2 + pad && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + pad;

/** Clear of every circle by `gap`? Used for anything parked outside the diagram. */
function outsideAll(p: { x: number; y: number }, w: number, h: number,
  cs: { x: number; y: number }[], R: number, gap: number): boolean {
  return cs.every((c) => Math.hypot(
    Math.max(0, Math.abs(p.x - c.x) - w / 2),
    Math.max(0, Math.abs(p.y - c.y) - h / 2),
  ) >= R + gap);
}

/**
 * Park a box against the outside of circle `i`, in the outward direction `u`.
 *
 * The box is hung off the point where `u` leaves the circle, by its NEAREST CORNER —
 * not centred on the ray. Centring it looked right and cost the canvas: a label on the
 * 210-degree ray has to travel far enough out that its whole width clears the arc, which
 * put "Partition tolerance" 6.9cm from the origin and pushed the figure past CANVAS_W.
 * Hung off the corner it starts 2.5cm closer, and the geometry is still airtight — the
 * box lies entirely in the half-plane beyond the tangent at that point, and the disk lies
 * entirely on the other side of it.
 */
function anchorOutside(u: { x: number; y: number }, w: number, h: number,
  cs: { x: number; y: number }[], R: number, i: number): { x: number; y: number } {
  const sx = Math.abs(u.x) < 1e-6 ? 0 : Math.sign(u.x);
  const sy = Math.abs(u.y) < 1e-6 ? 0 : Math.sign(u.y);
  const p = {
    x: cs[i].x + (R + OUT_GAP) * u.x + (sx * w) / 2,
    y: cs[i].y + (R + OUT_GAP) * u.y + (sy * h) / 2,
  };
  // The tangent argument covers its own circle; the OTHER circles are checked, and the
  // label slides further out along the same ray if one of them is in the way.
  for (let guard = 0; guard < 60 && !outsideAll(p, w, h, cs, R, OUT_GAP * 0.75); guard++) {
    p.x += 0.08 * u.x; p.y += 0.08 * u.y;
  }
  return p;
}

/**
 * Slide a box out along the ray `u` from the centre of the diagram until it clears every
 * circle and everything already parked outside.
 *
 * The union of the disks is star-shaped about the origin (each disk contains it), so a
 * ray from the origin leaves that union exactly once and never re-enters — which is why
 * pushing outward always terminates, and why a leader drawn back down the same ray
 * cannot re-cross the diagram.
 */
function pushOut(u: { x: number; y: number }, w: number, h: number,
  cs: { x: number; y: number }[], R: number, taken: Rect[]): { x: number; y: number } | null {
  for (let t = R * 0.5; t < R * 3 + w + h; t += 0.06) {
    const p = { x: t * u.x, y: t * u.y };
    if (!outsideAll(p, w, h, cs, R, OUT_GAP)) continue;
    if (taken.some((r) => overlaps({ ...p, w, h }, r, OUT_PAD))) continue;
    return p;
  }
  return null;
}

/** Does the segment a-b touch the rectangle? Slab clipping, so no false negatives. */
function segHitsRect(a: { x: number; y: number }, b: { x: number; y: number }, r: Rect): boolean {
  let t0 = 0, t1 = 1;
  const d = { x: b.x - a.x, y: b.y - a.y };
  for (const [p, q] of [
    [-d.x, a.x - (r.x - r.w / 2)], [d.x, (r.x + r.w / 2) - a.x],
    [-d.y, a.y - (r.y - r.h / 2)], [d.y, (r.y + r.h / 2) - a.y],
  ]) {
    if (Math.abs(p) < 1e-9) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t0 <= t1;
}

/**
 * Do two leaders cross? Two callouts whose lines cross swap in the reader's eye — the
 * caption on the left appears to name the region on the right — so a crossing costs the
 * later one its preferred angle.
 */
function segsCross(a: { x: number; y: number }, b: { x: number; y: number },
  c: { x: number; y: number }, d: { x: number; y: number }): boolean {
  const side = (p: typeof a, q: typeof a, r: typeof a) =>
    Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  const s1 = side(a, b, c), s2 = side(a, b, d), s3 = side(c, d, a), s4 = side(c, d, b);
  return s1 !== s2 && s3 !== s4;
}

/** Where the leader leaves its own label box, heading for `to`. */
function edgePoint(box: Rect, to: { x: number; y: number }): { x: number; y: number } {
  const dx = to.x - box.x, dy = to.y - box.y;
  const len = Math.hypot(dx, dy) || 1;
  const s = Math.min(
    Math.abs(dx) > 1e-6 ? (box.w / 2) / Math.abs(dx) : Infinity,
    Math.abs(dy) > 1e-6 ? (box.h / 2) / Math.abs(dy) : Infinity,
  ) + 0.06 / len;
  return { x: box.x + dx * s, y: box.y + dy * s };
}

// ── Layout ───────────────────────────────────────────────────────────────────

interface Label extends Rect { lines: string[]; }
interface Callout extends Label { from: { x: number; y: number }; to: { x: number; y: number }; }
interface Layout {
  R: number;
  cs: { x: number; y: number }[];
  setLabels: Label[];
  inner: Label[];
  outer: Callout[];
  w: number; h: number;
}

/**
 * Place everything for one candidate radius.
 *
 * Order matters: set labels first (they are not optional and they own the space
 * immediately outside their own circle), then every region label that fits inside its
 * region, and only then the callouts — which have to dodge both.
 */
function layout(spec: VennSpec, setLines: string[][], R: number): Layout {
  const k = spec.sets.length;
  const cs = centers(k, R);
  const uc = unitCentroids(k);
  const parked: Rect[] = [];

  // ── Set labels: outside their own circle, on the side away from the others ──
  // The outward direction is the radial one, which for two sets is exactly left and
  // right and for three is 12/8/4 o'clock. Each label hangs off its own arc in its own
  // direction, and those directions are 120 degrees apart (180 for two sets), so two
  // set labels cannot reach each other however long they get — which is why nothing
  // here has to negotiate between them.
  const setLabels: Label[] = spec.sets.map((_, i) => {
    const lines = setLines[i];
    const w = textWidth(lines, 'small') * FUDGE_TITLE + 0.18;
    const h = titleH(lines.length);
    const len = Math.hypot(cs[i].x, cs[i].y) || 1;
    const u = { x: cs[i].x / len, y: cs[i].y / len };
    const p = anchorOutside(u, w, h, cs, R, i);
    parked.push({ ...p, w, h });
    return { ...p, w, h, lines };
  });

  // ── Region labels: inside, if the whole box fits ───────────────────────────
  // Widths are tried widest-first: the same words on two lines read better than on
  // four, and a wide flat box is what the crescents want. A wrap that would have to be
  // truncated is skipped outright — a caption ending in "..." inside a circle is worse
  // than the same caption in full outside it.
  const widths = [1.15, 0.9, 0.68, 0.5].map((f) => Math.min(3.0, f * R));
  const inner: Label[] = [];
  const pending: { region: VennRegion; mask: number; cen: { x: number; y: number } }[] = [];

  for (const region of spec.regions) {
    const mask = region.of.reduce((m, i) => m | (1 << i), 0);
    const unit = uc[mask];
    if (!unit) continue;                      // cannot happen for k=2,3 — belt and braces
    const cen = { x: unit.x * R, y: unit.y * R };
    let placed: Label | null = null;
    for (const maxW of widths) {
      const lines = wrap(region.label, maxW, 'scriptsize');
      if (!lines.length || lines.length > REGION_LINES) continue;
      const w = textWidth(lines, 'scriptsize') * FUDGE_SCRIPT + 0.14;
      const h = scriptH(lines.length);
      const spot = findSpot(cen, w / 2, h / 2, mask, cs, R);
      if (spot) { placed = { ...spot, w, h, lines }; break; }
    }
    if (placed) inner.push(placed);
    else pending.push({ region, mask, cen });
  }

  // ── What is left goes outside, on a leader ────────────────────────────────
  // Aimed along the ray through its region's centroid so the reader's eye lands where
  // the caption belongs; rotated off that ray only when the leader would otherwise be
  // drawn across another label.
  const outer: Callout[] = [];
  for (const { region, mask, cen } of pending) {
    const lines = wrapCapped(region.label, OUT_W, REGION_LINES, 'scriptsize');
    const w = textWidth(lines, 'scriptsize') * FUDGE_SCRIPT + 0.14;
    const h = scriptH(lines.length);
    // A three-set centre region has its centroid ON the origin, where there is no ray
    // to follow; send it straight down, past the one pairwise region below it.
    const base = Math.hypot(cen.x, cen.y) < 0.05 * R ? -90 : Math.atan2(cen.y, cen.x) / DEG;
    let best: Callout | null = null;
    for (const off of [0, 14, -14, 28, -28, 42, -42, 60, -60]) {
      const a = (base + off) * DEG;
      const p = pushOut({ x: Math.cos(a), y: Math.sin(a) }, w, h, cs, R, parked);
      if (!p) continue;
      const box = { ...p, w, h };
      const from = edgePoint(box, cen);
      const cand: Callout = { ...box, lines, from, to: cen };
      if (!best) best = cand;                 // a placement with a crossing beats none
      const blocked = [...inner, ...parked].some((r) => segHitsRect(from, cen, r))
        || outer.some((o) => segsCross(from, cen, o.from, o.to));
      if (!blocked) { best = cand; break; }
    }
    if (!best) continue;
    parked.push({ x: best.x, y: best.y, w: best.w, h: best.h });
    outer.push(best);
  }

  // ── What was drawn ────────────────────────────────────────────────────────
  const bb = new BBox();
  for (const c of cs) bb.addRect(c.x, c.y, 2 * R, 2 * R);
  for (const l of [...setLabels, ...inner, ...outer]) bb.addRect(l.x, l.y, l.w, l.h);
  return { R, cs, setLabels, inner, outer, w: bb.w, h: bb.h };
}

// ── Emit ─────────────────────────────────────────────────────────────────────

function emit(spec: VennSpec): string {
  const k = spec.sets.length;
  const setLines = spec.sets.map((s, i) => wrapCapped(s.label, k === 3 && i === 0 ? SET_W_TOP : SET_W, SET_LINES));

  // Grow the circles until every region label is inside its region, or until the
  // canvas is full. Bigger circles is the ONLY move that makes a fixed-size caption
  // fit a sliver, so it is tried before narrowing the wrap and long before giving up
  // and moving the caption outside.
  let chosen: Layout | null = null;
  for (let R = R_FLOOR; R <= R_CEIL + 1e-9; R += R_STEP) {
    const L = layout(spec, setLines, R);
    const over = L.w > CANVAS_W || L.h > CANVAS_H;
    if (over && chosen) break;
    chosen = L;
    if (over) break;
    if (!L.outer.length && R >= R_SEED - 1e-9) break;
  }
  const L = chosen ?? layout(spec, setLines, R_FLOOR);
  const { R, cs } = L;

  const out: string[] = [];
  const bb = new BBox();

  // ── Region fills ──────────────────────────────────────────────────────────
  // One tint per circle, composited: mask m is m-without-its-top-bit with one more
  // layer over it, so two circles darken and three darken more, exactly as overlapping
  // washes would. Masks ascend, so every colour a line refers to is already defined.
  for (let m = 1; m < (1 << k); m++) {
    const top = 31 - Math.clz32(m);
    const under = m & ~(1 << top);
    out.push(`  \\colorlet{vfill${m}}{${strokeOf(top)}!${ALPHA}!${under ? `vfill${under}` : 'figpaper'}}`);
  }

  // The clip rectangle has to cover the union with room to spare — it is the "paper"
  // every region is cut out of.
  const A = 1.6 * R + 0.4;
  const box = `${pt(-A, -A)} rectangle ${pt(A, A)}`;
  for (let m = 1; m < (1 << k); m++) {
    // `even odd rule` has to be a SCOPE option: TikZ refuses options on \clip itself
    // ("Extra options not allowed for clipping path command"). Harmless on the one-loop
    // clips and on the fill, all of which are the same under either rule.
    out.push('  \\begin{scope}[even odd rule]');
    for (let i = 0; i < k; i++) {
      const c = `${pt(cs[i].x, cs[i].y)} circle (${n(R)})`;
      // Inside the circle, or outside it: "outside" is the circle punched out of the
      // surrounding rectangle, which is what the even-odd rule buys.
      out.push(m & (1 << i) ? `    \\clip ${c};` : `    \\clip ${box} ${c};`);
    }
    out.push(`    \\fill[vfill${m}] ${box};`);
    out.push('  \\end{scope}');
  }

  // ── Circle borders ────────────────────────────────────────────────────────
  // Drawn after the fills and in the set's own colour, which is the only thing tying a
  // label outside the diagram to the circle it names.
  cs.forEach((c, i) => {
    out.push(`  \\draw[draw=${strokeOf(i)}, line width=0.7pt] ${pt(c.x, c.y)} circle (${n(R)});`);
    bb.addRect(c.x, c.y, 2 * R, 2 * R);
  });

  // ── Labels ────────────────────────────────────────────────────────────────
  L.setLabels.forEach((l, i) => {
    out.push(`  \\node[ftitle, text=${strokeOf(i)}] (${nid('vs', i)}) at ${pt(l.x, l.y)} {${body(l.lines)}};`);
    bb.addRect(l.x, l.y, l.w, l.h);
  });

  L.inner.forEach((l, i) => {
    out.push(`  \\node[flab, text=figink] (${nid('vr', i)}) at ${pt(l.x, l.y)} {${body(l.lines)}};`);
    bb.addRect(l.x, l.y, l.w, l.h);
  });

  // A callout is a leader with a dot at the far end: without the dot the line stops in
  // open colour and the reader has to guess which of two adjacent regions it meant.
  L.outer.forEach((l, i) => {
    out.push(`  \\draw[fbare] ${pt(l.from.x, l.from.y)} -- ${pt(l.to.x, l.to.y)};`);
    out.push(`  \\fill[figmute] ${pt(l.to.x, l.to.y)} circle (0.055);`);
    out.push(`  \\node[flab, text=figink] (${nid('vo', i)}) at ${pt(l.x, l.y)} {${body(l.lines)}};`);
    bb.addRect(l.x, l.y, l.w, l.h);
  });

  return `% form: venn\n${figure(out, bb.size)}`;
}

export const vennForm: Form<VennSpec> = {
  id: 'venn',
  title: 'Venn — overlapping sets',
  when: 'MEMBERSHIP that overlaps: two or three sets where the point is what falls in the intersection — CAP\'s CP/AP/CA corners, the CIA triad, what TCP and UDP both give you, "authenticated AND encrypted".',
  notFor: 'sides that share nothing, held apart by a boundary (use partition), options scored on the same criteria (use compare or matrix), parts of one whole that do not overlap (use budget or partition), containment where one is wholly inside another (use stack or tree), or anything with an order (use flow).',
  shape: `{"sets":[{"label":"Consistency"},{"label":"Availability"}],"regions":[{"of":[0,1],"label":"what lives in this overlap"}]}
- 2 or 3 sets, drawn as overlapping circles. 4 sets cannot be drawn — merge or split instead.
- "of" is the 0-based set indices a region belongs to AND NO OTHERS: [0] only that set, [0,1] both but not the third, [0,1,2] all three.
- "regions" is optional and sparse: name a region only when the overlap itself has a name, a rule, or an example in it.
- Set labels 1-3 words; region labels under 6 words.`,
  example: {
    sets: [
      { label: 'Consistency' },
      { label: 'Availability' },
      { label: 'Partition tolerance' },
    ],
    regions: [
      { of: [0, 1], label: 'CA: single node' },
      { of: [1, 2], label: 'AP: Cassandra' },
      { of: [0, 2], label: 'CP: etcd, HBase' },
      { of: [0, 1, 2], label: 'impossible' },
    ],
  },
  parse,
  emit,
};
