// ── state: states, and the labelled events that move between them ────────────
//
// What a state machine needs that a flow cannot express: a way back, a transition
// that lands where it started, the state you begin in, and the states you are allowed
// to stop in. Drawn as a flow all four are lost — the pod lifecycle below came out of
// the old pipeline as four boxes in a row with the crash loop silently deleted,
// because a row of arrows has nowhere to put an edge that returns.
//
// Every geometric decision is made here, never by the model:
//  - 2-3 states sit in a row, 4-6 on a ring, so a transition never has to cross a
//    state to reach the one it wants;
//  - a pair that runs BOTH ways bows each arc to the left of its own direction of
//    travel, which puts the two on opposite sides of their chord and their labels on
//    opposite sides of the pair, for free. A one-way arc is free to bow either way and
//    takes whichever side is emptier;
//  - a self-loop leaves straight out of the ring, away from the centre;
//  - a transition label sits ON its own line, knocked out of it, whenever the line is
//    long enough to survive that — the one placement a reader cannot mis-attach. Only
//    when it is not does the label step off to one side;
//  - anything that would still land on a box, on another arc, or on a label already
//    placed, is pushed to the next candidate position until it is clear. Placement is
//    greedy and every placed label becomes an obstacle for the next one, which is what
//    stops the label pile-up that half the stored corpus fails the readability lint for.
import {
  BBox, body, figure, fillOf, n, nid, pt, strokeOf, textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, bool, clip, labelled, list, obj, optStr,
} from './types.js';

interface State {
  label: string;
  /** The one state the machine starts in — drawn with the UML entry dot. */
  initial: boolean;
  /** A state you are allowed to stop in — drawn with a second, inner border. */
  accepting: boolean;
}
interface Transition { from: number; to: number; label: string; }
export interface StateSpec { states: State[]; transitions: Transition[]; }

const MAX_STATES = 6;
const MAX_TRANSITIONS = 12;

// ── Parse ────────────────────────────────────────────────────────────────────

/** Loose key for matching a transition's from/to against a state's label. */
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

function parse(raw: unknown): ParseResult<StateSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  const items = list(r.states ?? r.nodes, 'states', 2, MAX_STATES, adjustments);
  const states: State[] = items.map((it) => {
    const { label, rec } = labelled(it, 'states');
    return {
      label: clip(label, 34),
      initial: bool(rec.initial ?? rec.start ?? rec.isInitial),
      accepting: bool(rec.accepting ?? rec.final ?? rec.terminal ?? rec.isAccepting ?? rec.end),
    };
  });

  // Exactly one entry point. Models either forget the flag or set it on two states
  // ("both are entry points"); neither is worth a round-trip, and a machine with no
  // start reads as a bag of boxes.
  const marked = states.map((s, i) => (s.initial ? i : -1)).filter((i) => i >= 0);
  if (!marked.length) {
    states[0].initial = true;
    adjustments.push({ field: 'states[].initial', note: `no state was marked initial — marked "${states[0].label}"` });
  } else if (marked.length > 1) {
    for (const i of marked.slice(1)) states[i].initial = false;
    adjustments.push({ field: 'states[].initial', note: `${marked.length} states were marked initial — kept "${states[marked[0]].label}"` });
  }

  const rawEdges = r.transitions ?? r.edges ?? r.arrows ?? r.events;
  if (!Array.isArray(rawEdges) || !rawEdges.length) {
    throw new SpecError('"transitions" is required: a list of {"from","to","label"}. "from" and "to" must copy a state\'s "label" exactly'
      + ` (one of: ${states.map((s) => `"${s.label}"`).join(', ')}); the same label twice makes a self-loop.`);
  }
  const edges = list(rawEdges, 'transitions', 1, MAX_TRANSITIONS, adjustments);

  const byKey = new Map<string, number>();
  states.forEach((s, i) => { if (!byKey.has(key(s.label))) byKey.set(key(s.label), i); });
  /** Resolve one from/to. Accepts the exact label, an index, or an unambiguous prefix. */
  const resolve = (v: unknown): number => {
    const s = String(v ?? '').trim();
    if (!s) return -1;
    const k = key(s);
    if (byKey.has(k)) return byKey.get(k) as number;
    if (/^\d+$/.test(s)) {
      const i = parseInt(s, 10);
      if (i >= 0 && i < states.length) return i;          // 0-based, as written
      if (i - 1 >= 0 && i - 1 < states.length) return i - 1; // 1-based, as counted
    }
    if (k.length >= 3) {
      const hits = [...byKey.entries()].filter(([kk]) => kk.startsWith(k) || k.startsWith(kk));
      if (hits.length === 1) return hits[0][1];
    }
    return -1;
  };

  // Two transitions in the SAME direction between the same pair become one arrow
  // carrying both labels — that is the automata convention ("a, b" on one edge), and
  // drawing them as two arrows would put one exactly on top of the other.
  const merged = new Map<string, Transition>();
  const dropped: string[] = [];
  let mergedCount = 0;
  for (const it of edges) {
    const rec = obj(it);
    const from = resolve(rec.from ?? rec.source ?? rec.start ?? rec.state);
    const to = resolve(rec.to ?? rec.target ?? rec.dest ?? rec.next);
    if (from < 0 || to < 0) {
      dropped.push(`${String(rec.from ?? rec.source ?? '?')} -> ${String(rec.to ?? rec.target ?? '?')}`);
      continue;
    }
    const label = optStr(rec.label ?? rec.on ?? rec.event ?? rec.trigger ?? rec.condition ?? rec.guard, 44);
    const at = `${from}>${to}`;
    const prev = merged.get(at);
    if (!prev) merged.set(at, { from, to, label });
    else if (label && !prev.label.split(', ').includes(label)) {
      prev.label = clip(prev.label ? `${prev.label}, ${label}` : label, 48);
      mergedCount++;
    } else mergedCount++;
  }
  if (mergedCount) {
    adjustments.push({ field: 'transitions', note: `${mergedCount} transition(s) repeated a from/to pair — merged onto one arrow` });
  }
  if (dropped.length) {
    adjustments.push({ field: 'transitions', note: `dropped ${dropped.length} (${dropped.slice(0, 3).join('; ')}) — no state has that label` });
  }
  if (!merged.size) {
    throw new SpecError('No transition matched a state. "from" and "to" must copy a state\'s "label" exactly, one of: '
      + `${states.map((s) => `"${s.label}"`).join(', ')}.`);
  }

  return { spec: { states, transitions: [...merged.values()] }, adjustments };
}

// ── Geometry helpers ─────────────────────────────────────────────────────────
// Local to this form on purpose: they are the bookkeeping for "does this arc pass
// through something", which no other form needs and which must not drift.

interface Pt { x: number; y: number; }
/** Centre + full extents, matching BBox.addRect. */
interface Rect { x: number; y: number; w: number; h: number; }

const RAD = Math.PI / 180;
const dist = (a: Pt, b: Pt) => Math.hypot(b.x - a.x, b.y - a.y);
const inRect = (r: Rect, p: Pt, pad = 0) =>
  Math.abs(p.x - r.x) <= r.w / 2 + pad && Math.abs(p.y - r.y) <= r.h / 2 + pad;
const rectsOverlap = (a: Rect, b: Rect, pad = 0) =>
  Math.abs(a.x - b.x) < (a.w + b.w) / 2 + pad && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + pad;
const pathLen = (pts: Pt[]) => { let L = 0; for (let i = 1; i < pts.length; i++) L += dist(pts[i - 1], pts[i]); return L; };

/**
 * Do the two segments properly cross? Exact, rather than "are these two sampled paths
 * ever close" — proximity called every arc arriving at a busy state a tangle, and this
 * does not.
 */
function segCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const side = (p: Pt, q: Pt, r: Pt) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  const [d1, d2, d3, d4] = [side(c, d, a), side(c, d, b), side(a, b, c), side(a, b, d)];
  return d1 !== d2 && d3 !== d4 && !!d1 && !!d2 && !!d3 && !!d4;
}

/** How many times one traced path crosses another. */
function crossings(p: Pt[], q: Pt[]): number {
  let k = 0;
  for (let i = 1; i < p.length; i++) for (let j = 1; j < q.length; j++) if (segCross(p[i - 1], p[i], q[j - 1], q[j])) k++;
  return k;
}

/**
 * Does a traced path enter this rectangle?
 *
 * Tested against the rectangle's four sides rather than by asking whether any SAMPLE
 * lands inside it: a long arc is sampled every ~0.4cm and a label is 0.4cm tall, so
 * sampling alone let a line pass clean through a label and report no contact.
 */
function hitsRect(pts: Pt[], r: Rect, pad = 0): boolean {
  const x0 = r.x - r.w / 2 - pad, x1 = r.x + r.w / 2 + pad;
  const y0 = r.y - r.h / 2 - pad, y1 = r.y + r.h / 2 + pad;
  const corner = [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1) return true;
    if (i && corner.some((c, k) => segCross(pts[i - 1], p, c, corner[(k + 1) % 4]))) return true;
  }
  return false;
}

/** Points along a cubic Bezier — the clearance test and the bounding box both read these. */
function curve(p0: Pt, c1: Pt, c2: Pt, p3: Pt, steps = 20): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push({ x: a * p0.x + b * c1.x + c * c2.x + d * p3.x, y: a * p0.y + b * c1.y + c * c2.y + d * p3.y });
  }
  return out;
}

/** Where the ray leaving a box's centre at `deg` crosses its border — i.e. where an arrow lands. */
function border(r: Rect, deg: number): Pt {
  const a = deg * RAD, c = Math.cos(a), s = Math.sin(a);
  const t = Math.min(
    Math.abs(c) < 1e-9 ? Infinity : (r.w / 2) / Math.abs(c),
    Math.abs(s) < 1e-9 ? Infinity : (r.h / 2) / Math.abs(s),
  );
  return { x: r.x + t * c, y: r.y + t * s };
}

/** TikZ angle anchor, normalised to [0,360) so `(q1.-30)` never reaches the source. */
const anchor = (deg: number) => n(((Math.round(deg) % 360) + 360) % 360);

/** Unit normal to the left of travel at sample `i` of a traced path. */
function normalAt(pts: Pt[], i: number): Pt {
  const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
  const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
  return { x: -dy / L, y: dx / L };
}

/** Every permutation of 0..n-1, in lexicographic order so the model's own order is tried first. */
function permutations(n: number): number[][] {
  if (n <= 1) return [[0]];
  const out: number[][] = [];
  const walk = (left: number[], acc: number[]) => {
    if (!left.length) { out.push(acc); return; }
    left.forEach((v, i) => walk([...left.slice(0, i), ...left.slice(i + 1)], [...acc, v]));
  };
  walk([...Array(n)].map((_, i) => i), []);
  return out;
}

/**
 * How far a label's own box reaches in direction (px,py) — its support function.
 *
 * Offsetting a label by half its HEIGHT is right above a horizontal arc and badly
 * wrong beside a vertical one, where half its WIDTH is what has to clear the line.
 */
const reach = (px: number, py: number, w: number, h: number) =>
  (Math.abs(px) * w + Math.abs(py) * h) / 2;

// ── Emit ─────────────────────────────────────────────────────────────────────

function emit(spec: StateSpec): string {
  const { states, transitions } = spec;
  const N = states.length;

  // ── Measure ───────────────────────────────────────────────────────────────
  // One size for every state box. Boxes of different widths read as a hierarchy, and
  // a state machine has none — every state is just a state.
  const wrapped = states.map((s) => wrapCapped(s.label, 3.0, 2));
  const boxW = Math.max(1.9, Math.max(...wrapped.map((l) => textWidth(l))) + 0.62);
  const boxH = Math.max(0.82, 0.34 * Math.max(...wrapped.map((l) => l.length)) + 0.5);

  // 3.0cm over two lines is what `parse`'s 44-character clip actually needs. At 2.7cm
  // it did not fit: "200 with a Cache-Control max-age" wrapped to three lines and the
  // cap printed "Cache-Control..." — a silent content cut on a label the model had
  // every right to send.
  const lab = transitions.map((t) => wrapCapped(t.label, 3.0, 2, 'scriptsize'));
  const labW = lab.map((l) => (l.length ? textWidth(l, 'scriptsize') + 0.12 : 0));
  const labH = lab.map((l) => (l.length ? 0.31 * l.length + 0.1 : 0));

  // ── Place the states ──────────────────────────────────────────────────────
  const P: Pt[] = [];
  if (N <= 3) {
    // A row. The gap holds the widest label of any hop between neighbours, so the
    // common case — one straight arrow, label sitting in the gap — needs no dodging.
    let gapX = 1.15;
    transitions.forEach((t, i) => {
      if (Math.abs(t.from - t.to) === 1) gapX = Math.max(gapX, Math.min(2.5, labW[i] + 0.5));
    });
    for (let i = 0; i < N; i++) P.push({ x: i * (boxW + gapX), y: 0 });
  } else {
    // A ring, clockwise from the top (from the top-LEFT at four, where a square reads
    // better than a diamond for boxes that are wider than they are tall). Grown until
    // no two boxes are within reach of each other in x or in y — solving for the
    // radius instead of hardcoding one is what keeps a 6-state ring of long labels
    // from stacking its boxes.
    const start = N === 4 ? 135 : 90;
    const ang = states.map((_, i) => start - (i * 360) / N);
    const AX = 1.55, AY = 1.0; // wider than tall: the canvas is 14 x 10
    // The ring has to hold the LABELS, not just the boxes. Sized to the boxes alone,
    // four wide states came out 0.75cm apart and every transition label had to be
    // parked on top of a box. Bounded, though — a 2.7cm label must not buy itself a
    // 2.7cm channel, or one wordy transition doubles the width of the figure.
    const needX = boxW + Math.min(1.65, 0.6 * Math.max(0, ...labW) + 0.5);
    const needY = boxH + Math.min(1.15, Math.max(0, ...labH) + 0.45);
    const clearAt = (k: number) => {
      const q = ang.map((a) => ({ x: AX * k * Math.cos(a * RAD), y: AY * k * Math.sin(a * RAD) }));
      for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
        if (Math.abs(q[i].x - q[j].x) < needX && Math.abs(q[i].y - q[j].y) < needY) return false;
      }
      return true;
    };
    let k = 1.0;
    while (k < 14 && !clearAt(k)) k += 0.05;
    const ringPt = ang.map((a) => ({ x: AX * k * Math.cos(a * RAD), y: AY * k * Math.sin(a * RAD) }));

    // WHICH state sits at which ring position is a real decision, not the array order.
    // A transition between neighbours is a short clean hop; one across the ring is a
    // chord that has to dodge whatever is in the way. With at most 6 states the whole
    // permutation space is 720 arrangements, so it is searched rather than guessed:
    // fewest long transitions wins, the start state is nudged to the top, and ties go
    // to the order the model wrote (permutations are generated from the identity).
    const ringDist = (a: number, b: number) => { const d = Math.abs(a - b); return Math.min(d, N - d); };
    let bestOrder = states.map((_, i) => i), bestCost = Infinity;
    for (const perm of permutations(N)) {
      const posOf: number[] = [];
      perm.forEach((s, slot) => { posOf[s] = slot; });
      let cost = 0;
      for (const t of transitions) if (t.from !== t.to) cost += (ringDist(posOf[t.from], posOf[t.to]) - 1) * 4;
      if (!states[perm[0]].initial) cost += 3;
      perm.forEach((s, slot) => { cost += Math.abs(s - slot) * 0.01; });
      if (cost < bestCost) { bestCost = cost; bestOrder = perm; }
    }
    for (let i = 0; i < N; i++) P.push(ringPt[bestOrder.indexOf(i)]);
  }

  const boxes: Rect[] = P.map((p) => ({ x: p.x, y: p.y, w: boxW, h: boxH }));
  /** Direction a self-loop, or the entry marker, prefers to leave in: out of the ring. */
  const outward = (i: number) => (N <= 3 ? 90 : Math.atan2(P[i].y, P[i].x) / RAD);

  const out: string[] = [];
  const arcs: string[] = [];
  const marks: string[] = [];   // labels, drawn last so no line lands on top of one
  const bb = new BBox();
  // Everything already drawn that a later arc or label has to keep off. Labels and
  // self-loops join it as they are placed — that is the whole collision story.
  const soft: Rect[] = [];

  // ── The state boxes ───────────────────────────────────────────────────────
  states.forEach((s, i) => {
    out.push(`  \\node[fbox, fill=${fillOf(0)}, draw=${strokeOf(0)}!40!figline, `
      + `minimum width=${n(boxW)}cm, minimum height=${n(boxH)}cm] (${nid('q', i)}) at ${pt(P[i].x, P[i].y)} {${body(wrapped[i])}};`);
    bb.addRect(P[i].x, P[i].y, boxW, boxH);
    // Accepting: the second border, drawn inside the first. Inset by 0.11cm, which is
    // under the node's own 4pt inner ysep, so it can never touch the label.
    if (s.accepting) {
      out.push(`  \\draw[draw=${strokeOf(0)}!55!figline, line width=0.5pt, rounded corners=1pt] `
        + `${pt(P[i].x - boxW / 2 + 0.11, P[i].y - boxH / 2 + 0.11)} rectangle ${pt(P[i].x + boxW / 2 - 0.11, P[i].y + boxH / 2 - 0.11)};`);
    }
  });

  // ── Scoring ───────────────────────────────────────────────────────────────
  // One rule for every candidate position: crossing a state box is nearly fatal,
  // covering a label is bad, running a line under one is merely untidy. The first
  // candidate that scores zero wins; if none does, the least-bad one is drawn, which
  // is how this degrades on a spec that simply asks for too much.
  /**
   * The open-air part of a traced path: the middle, with the ends that TikZ clips away
   * inside the two boxes trimmed off.
   *
   * Trimmed from the ends rather than filtered, so what is left is still a contiguous
   * polyline. It matters because two arcs meeting at the same state are not crossing,
   * they are converging — without this every arrow into a busy state scored itself as
   * a tangle and bent away from a route that was fine.
   */
  const openAir = (pts: Pt[]): Pt[] => {
    const inside = (p: Pt) => boxes.some((b) => inRect(b, p, 0.06));
    let i = 0, j = pts.length - 1;
    while (i < j && inside(pts[i])) i++;
    while (j > i && inside(pts[j])) j--;
    const seg = pts.slice(i, j + 1);
    if (!seg.length) return seg;
    // Then put back the fraction of a step that the sampling threw away. Trimming at
    // whole samples reported an arc up to 0.6cm shorter than it is, and the label
    // placement believes that number: it refused to sit on a 3.5cm line because it had
    // been told the line was 3.0cm, and went and stood on a state box instead.
    const edge = (from: Pt, toward: Pt): Pt => {
      let lo = 0, hi = 1;
      for (let k = 0; k < 12; k++) {
        const m = (lo + hi) / 2;
        const p = { x: from.x + (toward.x - from.x) * m, y: from.y + (toward.y - from.y) * m };
        if (inside(p)) hi = m; else lo = m;
      }
      return { x: from.x + (toward.x - from.x) * lo, y: from.y + (toward.y - from.y) * lo };
    };
    if (i > 0) seg.unshift(edge(seg[0], pts[i - 1]));
    if (j < pts.length - 1) seg.push(edge(seg[seg.length - 1], pts[j + 1]));
    return seg;
  };
  /** Every arc already emitted, as its open-air polyline. */
  const drawn: Pt[][] = [];

  const scoreCurve = (pts: Pt[], skip: number[]) => {
    let bad = 0;
    boxes.forEach((b, k) => { if (!skip.includes(k) && pts.some((p) => inRect(b, p, 0.12))) bad += 12; });
    for (const s of soft) if (pts.some((p) => inRect(s, p, 0.02))) bad += 2;
    // A crossing is legible, just untidy — cheaper than a box and dearer than a label,
    // so an arc takes the crossing rather than cut a corner off a state, and takes the
    // long way round rather than cross if the long way is otherwise clear.
    const free = openAir(pts);
    for (const d of drawn) bad += 3 * Math.min(2, crossings(free, d));
    return bad;
  };
  /** `own` is the arc this label belongs to — a label is allowed to sit on its own line. */
  const scoreLabel = (r: Rect, own?: Pt[]) => {
    let bad = 0;
    for (const b of boxes) if (rectsOverlap(r, b, 0.1)) bad += 8;
    for (const s of soft) if (rectsOverlap(r, s, 0.04)) bad += 8;
    for (const d of drawn) if (d !== own && hitsRect(d, r, 0.03)) bad += 4;
    return bad;
  };
  const keep = (r: Rect) => { soft.push(r); bb.addRect(r.x, r.y, r.w, r.h); };
  const trace = (pts: Pt[]) => { for (const p of pts) bb.add(p.x, p.y); };

  /**
   * Hang a label off a path that is already drawn.
   *
   * Deliberately separate from choosing the arc. Bending the arc harder to make room
   * for its label is what sent a two-line label — and the whole transition with it —
   * on a detour across the middle of the figure. The arc takes the shortest route it
   * can, and the label then walks along it until it finds air.
   *
   * First choice is ON the line, knocked out of it, which is the automata convention
   * and the only placement where a reader cannot mis-attach the label: standing off to
   * one side, "back-off elapsed" ended up nearer a different arc than its own. It is
   * only offered when the visible run of line is longer than the label, or the knockout
   * would erase the arrow it is naming. After that the search steps out to one side —
   * `prefer` first, which puts an A<->B pair's two labels on opposite sides of the
   * chord — and then further out, which is what a short hop between two wide boxes
   * needs: the gap between them is nowhere near wide enough, and the only free air is
   * above both boxes.
   *
   * `t` stays inside 0.26..0.74 because the ends of the traced curve are the part TikZ
   * clips away inside the two boxes.
   */
  const hang = (pts: Pt[], w: number, h: number, prefer: number, onLine = true) => {
    const along = [0.5, 0.36, 0.64, 0.26, 0.74];
    const run = pathLen(openAir(pts));
    const spots = [
      ...(onLine && run > w + 0.7 ? along.map((t) => ({ t, side: 0, extra: 0 })) : []),
      ...[0, 0.42, 0.9].flatMap((extra) => [
        ...along.map((t) => ({ t, side: prefer, extra })),
        ...along.map((t) => ({ t, side: -prefer, extra })),
      ]),
    ];
    let best: { at: Pt; bad: number } | null = null;
    for (const { t, side, extra } of spots) {
      const i = Math.round(t * (pts.length - 1));
      const nrm = normalAt(pts, i);
      const off = side === 0 ? 0 : 0.15 + extra + reach(nrm.x, nrm.y, w, h);
      const at = { x: pts[i].x + side * off * nrm.x, y: pts[i].y + side * off * nrm.y };
      const bad = scoreLabel({ x: at.x, y: at.y, w, h }, pts);
      if (!best || bad < best.bad) best = { at, bad };
      if (!bad) break;
    }
    const b = best as NonNullable<typeof best>;
    // Last resort: keep the text, lose the knockout. A white patch that erases part of
    // a state's border is worse than a label with a line running behind it.
    const clean = boxes.every((r) => !rectsOverlap({ x: b.at.x, y: b.at.y, w, h }, r, 0.04));
    return { at: b.at, fill: clean };
  };

  // ── Order of placement ────────────────────────────────────────────────────
  // Self-loops first: they have exactly one good home (straight out of the ring) and
  // no room to negotiate. Then the short chords, which take the obvious route, and
  // the long ones route around whatever is already there.
  const order = transitions.map((_, i) => i).sort((a, b) => {
    const sa = transitions[a].from === transitions[a].to ? 0 : 1;
    const sb = transitions[b].from === transitions[b].to ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return dist(P[transitions[a].from], P[transitions[a].to]) - dist(P[transitions[b].from], P[transitions[b].to]);
  });
  const pairs = new Set(transitions.map((t) => `${t.from}>${t.to}`));

  // ── Self-loops ────────────────────────────────────────────────────────────
  for (const i of order) {
    const t = transitions[i];
    if (t.from !== t.to) continue;
    const b = boxes[t.from];
    const base = outward(t.from);
    let best: { pts: Pt[]; a1: number; a2: number; c1: Pt; c2: Pt; bad: number } | null = null;
    for (const turn of [0, 40, -40, 90, -90, 140, -140, 180]) {
      const phi = base + turn;
      const dx = Math.cos(phi * RAD), dy = Math.sin(phi * RAD);
      const p1 = border(b, phi + 42), p2 = border(b, phi - 42);
      const c1 = { x: p1.x + 0.95 * dx - 0.44 * dy, y: p1.y + 0.95 * dy + 0.44 * dx };
      const c2 = { x: p2.x + 0.95 * dx + 0.44 * dy, y: p2.y + 0.95 * dy - 0.44 * dx };
      const pts = curve(p1, c1, c2, p2);
      const bad = scoreCurve(pts, [t.from]);
      if (!best || bad < best.bad) best = { pts, a1: phi + 42, a2: phi - 42, c1, c2, bad };
      if (bad === 0) break;
    }
    const s = best as NonNullable<typeof best>;
    arcs.push(`  \\draw[fedge] (${nid('q', t.from)}.${anchor(s.a1)}) .. controls ${pt(s.c1.x, s.c1.y)} and ${pt(s.c2.x, s.c2.y)} .. (${nid('q', t.from)}.${anchor(s.a2)});`);
    trace(s.pts);
    // The loop's own swept area blocks later arcs — cheaply, by its bounding box.
    const xs = s.pts.map((p) => p.x), ys = s.pts.map((p) => p.y);
    soft.push({ x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2,
      w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) });
    const loopPath = openAir(s.pts);
    drawn.push(loopPath);
    if (labW[i]) {
      // At the top of the loop the outward direction IS the left normal, so the plain
      // label search puts this straight out past the apex — on the axis the loop left
      // on, which is the one direction guaranteed to be as empty as the loop itself.
      // Never ON the line here: a loop is a 1cm curl and a label knocked out of it
      // would erase the whole loop rather than break it.
      const l = hang(loopPath, labW[i], labH[i], 1, false);
      marks.push(`  \\node[flab${l.fill ? ', fill=figpaper' : ''}] at ${pt(l.at.x, l.at.y)} {${body(lab[i])}};`);
      keep({ x: l.at.x, y: l.at.y, w: labW[i], h: labH[i] });
    }
  }

  // ── The initial marker ────────────────────────────────────────────────────
  // UML's entry pseudostate: a filled dot with a short arrow into the state. Drawn
  // before the transitions so they route around it, and in ink rather than the edge
  // colour because it is not a transition — nothing happened to get here.
  const init = states.findIndex((s) => s.initial);
  if (init >= 0) {
    const b = boxes[init];
    const base = N <= 3 ? (init === 0 ? 180 : init === N - 1 ? 0 : 270) : outward(init);
    const tw = textWidth(['start'], 'scriptsize') + 0.12, th = 0.4;
    let best: { psi: number; tail: Pt; tip: Pt; lc: Pt; bad: number } | null = null;
    for (const turn of [0, -45, 45, -90, 90, 180]) {
      const psi = base + turn;
      const dx = Math.cos(psi * RAD), dy = Math.sin(psi * RAD);
      const edge = border(b, psi);
      const tip = { x: edge.x + 0.05 * dx, y: edge.y + 0.05 * dy };
      const tail = { x: edge.x + 0.78 * dx, y: edge.y + 0.78 * dy };
      const lc = { x: tail.x + (0.16 + reach(dx, dy, tw, th)) * dx, y: tail.y + (0.16 + reach(dx, dy, tw, th)) * dy };
      const bad = scoreCurve([tip, tail, lc], [init])
        + scoreLabel({ x: (tip.x + tail.x) / 2, y: (tip.y + tail.y) / 2, w: 0.2, h: 0.2 });
      if (!best || bad < best.bad) best = { psi, tail, tip, lc, bad };
      if (bad === 0) break;
    }
    const m = best as NonNullable<typeof best>;
    out.push(`  \\fill[figink] ${pt(m.tail.x, m.tail.y)} circle (1.05pt);`);
    out.push(`  \\draw[fedge, draw=figink] ${pt(m.tail.x, m.tail.y)} -- ${pt(m.tip.x, m.tip.y)};`);
    bb.add(m.tail.x, m.tail.y).add(m.tip.x, m.tip.y);
    const stem = [m.tail, m.tip];
    drawn.push(stem);
    // The word is worth its space: a bare arrow out of nowhere reads as an edge whose
    // source got clipped off the plate. Dropped rather than overlapped if it will not fit.
    const lr: Rect = { x: m.lc.x, y: m.lc.y, w: tw, h: th };
    if (scoreLabel(lr, stem) === 0) {
      marks.push(`  \\node[flab] at ${pt(m.lc.x, m.lc.y)} {start};`);
      keep(lr);
    }
  }

  // ── Transitions ───────────────────────────────────────────────────────────
  for (const i of order) {
    const t = transitions[i];
    if (t.from === t.to) continue;
    const a = boxes[t.from], b = boxes[t.to];
    const L = dist(a, b) || 1;
    const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
    const px = -uy, py = ux; // left of travel
    // A pair that runs both ways gets a floor on the bend, so the two arcs are two
    // visibly separate routes rather than one thick line with two labels on it. Both
    // bend to their own left, which puts them on opposite sides of the chord.
    const twoWay = pairs.has(`${t.to}>${t.from}`);
    const mags = [0, 0.3, 0.55, 0.85, 1.2].filter((m) => m >= (twoWay ? 0.34 : 0) && m <= 0.55 * L);
    if (!mags.length) mags.push(Math.min(0.34, 0.4 * L));
    const cands = twoWay ? mags : mags.flatMap((m) => (m === 0 ? [0] : [m, -m]));

    let best: { s: number; c1: Pt; c2: Pt; pts: Pt[]; bad: number } | null = null;
    for (const s of cands) {
      const h = (4 / 3) * s; // control offset that lands the apex exactly `s` off the chord
      const c1 = { x: a.x + 0.3 * L * ux + h * px, y: a.y + 0.3 * L * uy + h * py };
      const c2 = { x: b.x - 0.3 * L * ux + h * px, y: b.y - 0.3 * L * uy + h * py };
      const pts = curve(a, c1, c2, b);
      const bad = scoreCurve(pts, [t.from, t.to]);
      if (!best || bad < best.bad) best = { s, c1, c2, pts, bad };
      if (bad === 0) break;
    }
    const e = best as NonNullable<typeof best>;
    const A = nid('q', t.from), B = nid('q', t.to);
    arcs.push(e.s === 0
      ? `  \\draw[fedge] (${A}) -- (${B});`
      : `  \\draw[fedge] (${A}) .. controls ${pt(e.c1.x, e.c1.y)} and ${pt(e.c2.x, e.c2.y)} .. (${B});`);
    trace(e.pts);
    const path = openAir(e.pts);
    drawn.push(path);
    if (labW[i]) {
      // Outside of the bend first: on a ring that is the empty air beyond it, and on
      // an A<->B pair it is what puts the two labels on opposite sides of the chord.
      const l = hang(path, labW[i], labH[i], e.s < 0 ? -1 : 1);
      marks.push(`  \\node[flab${l.fill ? ', fill=figpaper' : ''}] at ${pt(l.at.x, l.at.y)} {${body(lab[i])}};`);
      keep({ x: l.at.x, y: l.at.y, w: labW[i], h: labH[i] });
    }
  }

  return `% form: state\n${figure([...out, ...arcs, ...marks], bb.size)}`;
}

export const stateForm: Form<StateSpec> = {
  id: 'state',
  title: 'State machine — states and labelled transitions',
  when: 'a thing that SITS in one named state until an event moves it: a pod or TCP lifecycle, a retry/back-off machine, a lock, an order, a regex or parser automaton — anywhere a state can be returned to or re-entered, and there is a state you start in.',
  notFor: 'a one-way sequence that never returns (use flow), a fixed repeating loop with no events or branches (use cycle), messages between two parties (use sequence), dated events (use timeline), or a hierarchy of parts (use tree).',
  shape: `{"states":[{"label":"Pending","initial":true},{"label":"Running"},{"label":"Succeeded","accepting":true}],"transitions":[{"from":"Pending","to":"Running","label":"scheduled"}]}
- 2 to ${MAX_STATES} states, 1 to ${MAX_TRANSITIONS} transitions.
- Exactly one state has "initial"; any number have "accepting" (a state the machine may stop in).
- "from"/"to" must copy a state's "label" exactly. from == to draws a self-loop.
- "label" is the event or condition that fires the transition: under 5 words, no punctuation needed.`,
  example: {
    states: [
      { label: 'Pending', initial: true, accepting: false },
      { label: 'Running', initial: false, accepting: false },
      { label: 'CrashLoopBackOff', initial: false, accepting: false },
      { label: 'Succeeded', initial: false, accepting: true },
      { label: 'Failed', initial: false, accepting: true },
    ],
    transitions: [
      { from: 'Pending', to: 'Running', label: 'image pulled' },
      { from: 'Pending', to: 'Failed', label: 'image pull error' },
      { from: 'Running', to: 'CrashLoopBackOff', label: 'exit != 0, restartPolicy Always' },
      { from: 'CrashLoopBackOff', to: 'Running', label: 'back-off elapsed' },
      { from: 'CrashLoopBackOff', to: 'CrashLoopBackOff', label: 'back-off doubles to 5 min' },
      { from: 'Running', to: 'Succeeded', label: 'exit 0' },
    ],
  },
  parse,
  emit,
};
