// ── quadrant: where things sit in a two-axis space ───────────────────────────
//
// This form exists because of one specific shipped figure. Asked for a "DevOps
// culture map" with a blame->learning axis and a siloed->shared axis, the old
// prompt-only pipeline drew four boxes in a row — Development, Operations,
// Collaboration, Shared Responsibility — joined by arrows labelled "Dev", "Ops" and
// "Encourages". Two axes and a handful of positions came out as a flowchart, because
// a flowchart was the only picture the prompt had ever taught it.
//
// So the model is never asked where anything goes on the page. It says WHAT sits
// WHERE in the idea — two numbers in 0..1, or the name of a quadrant — and the code
// below owns every coordinate. The rule that keeps it honest: a DOT is drawn exactly
// where the data says, always; when two labels would collide it is the LABEL that
// moves, with a leader line back to its own dot. A jittered label is a small lie
// about nothing; a label printed on top of another label is unreadable, and half the
// shipped corpus failed the readability lint that way.
import {
  BBox, body, clamp, figure, fillOf, n, nid, pt, strokeOf, tex, textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, labelled, list, obj, optStr,
} from './types.js';

/** Emphasis, not category: "this is the state you are in" / "this is the state you want". */
type Tone = 'plain' | 'good' | 'bad';
type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

interface Axis {
  /** What the axis measures: "culture", "blast radius", "cost". */
  label: string;
  /** The word for the 0 end (left / bottom) and the 1 end (right / top). */
  low: string;
  high: string;
}
interface Item { label: string; x: number; y: number; tone?: Tone }
/** An optional name for one of the four quadrants, printed in its outer corner. */
interface Zone { at: Corner; label: string }

export interface QuadrantSpec {
  x: Axis;
  y: Axis;
  items: Item[];
  zones: Zone[];
}

const MAX_ITEMS = 8;

// ── Parse ────────────────────────────────────────────────────────────────────

const CORNER_TOKENS: Record<string, Corner> = {
  topleft: 'top-left', tl: 'top-left', upperleft: 'top-left', ul: 'top-left',
  northwest: 'top-left', nw: 'top-left', lefttop: 'top-left',
  topright: 'top-right', tr: 'top-right', upperright: 'top-right', ur: 'top-right',
  northeast: 'top-right', ne: 'top-right', righttop: 'top-right',
  bottomleft: 'bottom-left', bl: 'bottom-left', lowerleft: 'bottom-left', ll: 'bottom-left',
  southwest: 'bottom-left', sw: 'bottom-left', leftbottom: 'bottom-left',
  bottomright: 'bottom-right', br: 'bottom-right', lowerright: 'bottom-right', lr: 'bottom-right',
  southeast: 'bottom-right', se: 'bottom-right', rightbottom: 'bottom-right',
};
const cornerOf = (raw: unknown): Corner | null =>
  CORNER_TOKENS[String(raw ?? '').toLowerCase().replace(/[^a-z]/g, '')] ?? null;

/** Where a quadrant token drops an item: the middle of that quadrant. */
const CORNER_XY: Record<Corner, [number, number]> = {
  'top-left': [0.25, 0.75], 'top-right': [0.75, 0.75],
  'bottom-left': [0.25, 0.25], 'bottom-right': [0.75, 0.25],
};

const TONE_TOKENS: Record<string, Tone> = {
  good: 'good', ok: 'good', target: 'good', best: 'good', goal: 'good', want: 'good',
  bad: 'bad', risk: 'bad', warn: 'bad', danger: 'bad', worst: 'bad', problem: 'bad', avoid: 'bad',
};
const toneOf = (raw: unknown): Tone | undefined =>
  TONE_TOKENS[String(raw ?? '').toLowerCase().replace(/[^a-z]/g, '')];

/**
 * One coordinate as the model actually sends it: a number, `"0.8"`, `"80%"`, nothing.
 *
 * `pct` matters more than it looks. A value written `"80%"` says its own scale, so it
 * is settled on the spot and takes no part in the guess about what scale the OTHER
 * values are on — the first cut divided `"10%"` by a hundred twice, once for the sign
 * and once because a sibling item had sent a bare `95`, and put the item in the wrong
 * quadrant with no error anywhere.
 */
function coord(raw: unknown): { v: number; pct: boolean } | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? { v: raw, pct: false } : null;
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const v = parseFloat(s.replace(/[^0-9.eE+-]/g, ''));
  return Number.isFinite(v) ? { v, pct: s.includes('%') } : null;
}

/**
 * An axis, with the alternate keys a model reaches for.
 *
 * All three parts are required and there is no sane default for any of them: an axis
 * with no poles is a line with no meaning, and guessing "low"/"high" would print a
 * word the author never wrote. Hence a SpecError — but one that shows the exact
 * object to send back.
 */
function axisOf(raw: unknown, field: 'x' | 'y'): Axis {
  const rec = obj(raw);
  const label = optStr(rec.label ?? rec.name ?? rec.title ?? rec.axis ?? rec.measure, 40);
  const low = optStr(rec.low ?? rec.left ?? rec.bottom ?? rec.start ?? rec.min ?? rec.from, 48);
  const high = optStr(rec.high ?? rec.right ?? rec.top ?? rec.end ?? rec.max ?? rec.to, 48);
  if (label && low && high) return { label, low, high };
  const ends = field === 'x' ? ['left', 'right'] : ['bottom', 'top'];
  throw new SpecError(
    `"${field}" must be {"label":"what this axis measures","low":"the ${ends[0]} end","high":"the ${ends[1]} end"}`
    + ` — all three are required, and "low"/"high" must be opposites (like "blame" vs "learning"), not steps.`,
  );
}

function parseZones(raw: unknown, adjustments: Adjustment[]): Zone[] {
  // Two shapes seen in the wild: a list of {at,label}, and an object keyed by corner.
  let entries: { at: unknown; label: unknown }[] = [];
  if (Array.isArray(raw)) {
    entries = raw.map((z) => {
      const rec = obj(z);
      return { at: rec.at ?? rec.quadrant ?? rec.corner ?? rec.where, label: rec.label ?? rec.name ?? rec.title ?? rec.text };
    });
  } else if (raw && typeof raw === 'object') {
    entries = Object.entries(obj(raw)).map(([k, v]) => ({ at: k, label: v }));
  }
  const zones: Zone[] = [];
  const seen = new Set<Corner>();
  for (const e of entries) {
    if (zones.length === 4) break;
    const at = cornerOf(e.at);
    const label = optStr(e.label, 40);
    if (!at || !label) {
      adjustments.push({ field: 'zones', note: 'dropped a zone — each one needs {"at":"top-right","label":"short name"}' });
      continue;
    }
    if (seen.has(at)) {
      adjustments.push({ field: 'zones', note: `two zones for ${at}; kept the first` });
      continue;
    }
    seen.add(at);
    zones.push({ at, label });
  }
  return zones;
}

function parse(raw: unknown): ParseResult<QuadrantSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);
  const x = axisOf(r.x ?? r.xAxis ?? r.horizontal ?? r.across, 'x');
  const y = axisOf(r.y ?? r.yAxis ?? r.vertical ?? r.up, 'y');
  const rawItems = list(r.items ?? r.points ?? r.things ?? r.entries, 'items', 2, MAX_ITEMS, adjustments);

  const read = rawItems.map((it, i) => {
    const { label, rec } = labelled(it, 'items');
    return {
      i,
      label,
      rx: coord(rec.x ?? rec.col ?? rec.horizontal),
      ry: coord(rec.y ?? rec.row ?? rec.vertical),
      corner: cornerOf(rec.quadrant ?? rec.at ?? rec.zone ?? rec.corner ?? rec.position),
      tone: toneOf(rec.tone ?? rec.mark ?? rec.status ?? rec.kind),
    };
  });

  // ── Which scale did it use? ───────────────────────────────────────────────
  // Asked for 0..1 a model will still send 80 (percent) or -0.8 (a -1..1 axis, which
  // is how these maps are drawn in half the textbooks). Both are perfectly readable
  // intent, so they are rescaled rather than rejected — but as ONE decision about the
  // whole set, because mixing 0.15 and 80 item-by-item would silently invert a map.
  const vals = read.flatMap((it) => [it.rx, it.ry])
    .filter((c): c is { v: number; pct: boolean } => c !== null && !c.pct).map((c) => c.v);
  let rescale = (c: { v: number; pct: boolean }) => (c.pct ? c.v / 100 : c.v);
  if (vals.some((v) => v < -0.001) && vals.every((v) => v >= -1.001 && v <= 1.001)) {
    rescale = (c) => (c.pct ? c.v / 100 : (c.v + 1) / 2);
    adjustments.push({ field: 'items[].x/y', note: 'read as a -1..1 scale and mapped onto 0..1 — send 0..1, where 0 is the "low" pole' });
  } else if (vals.some((v) => v > 1.001) && vals.every((v) => v >= 0 && v <= 100.001)) {
    rescale = (c) => c.v / 100;
    adjustments.push({ field: 'items[].x/y', note: 'read as percentages and divided by 100 — send 0..1' });
  }

  const items: Item[] = read.map((it) => {
    const mid = it.corner ? CORNER_XY[it.corner] : null;
    const rx = it.rx !== null ? rescale(it.rx) : mid?.[0];
    const ry = it.ry !== null ? rescale(it.ry) : mid?.[1];
    if (rx === undefined || ry === undefined) {
      throw new SpecError(
        `"items[${it.i}]" ("${it.label}") has no position. Give it "x" and "y" as numbers between 0 and 1`
        + ` (x=0 is "${x.low}", x=1 is "${x.high}"; y=0 is "${y.low}", y=1 is "${y.high}"),`
        + ` or "quadrant":"top-left" | "top-right" | "bottom-left" | "bottom-right".`,
      );
    }
    const cx = clamp(rx, 0, 1);
    const cy = clamp(ry, 0, 1);
    if (Math.abs(cx - rx) > 0.001 || Math.abs(cy - ry) > 0.001) {
      adjustments.push({ field: `items[${it.i}]`, note: 'x/y clamped onto the 0..1 square — the map has no room outside its own poles' });
    }
    return { label: it.label, x: cx, y: cy, tone: it.tone };
  });

  return { spec: { x, y, items, zones: parseZones(r.zones ?? r.quadrants ?? r.regions, adjustments) }, adjustments };
}

// ── Emit ─────────────────────────────────────────────────────────────────────

/**
 * `wrapCapped`, plus the case it cannot handle: a single word wider than the box.
 *
 * The greedy wrapper never breaks inside a word, so "internationalisation" in a 2.4cm
 * chip hangs out of its own frame. Trimming happens on the RAW word and the escaped
 * form is measured — slicing escaped text is how `\textbackslash{}` becomes
 * `\textbacksl`, which is a compile error rather than a short label.
 *
 * `hardCm` is where a word is actually cut, and it is deliberately looser than the
 * wrapping width: `maxCm` is a packing preference, so "Microservices" should widen its
 * own chip rather than arrive as "Microservi...". Only the axis lanes, whose geometry
 * is derived from the width, pass the two equal.
 *
 * Local rather than in the kit: only this form packs free text into boxes whose width
 * is fixed by geometry instead of by the text.
 */
function fitWords(raw: unknown, maxCm: number, maxLines: number, font = 'small', hardCm = maxCm): string[] {
  const words = String(raw ?? '').split(/\s+/).map((w) => {
    // Measure the word alone. Measuring `word...` instead cost "Microservices" three
    // letters it did not need to lose — the ellipsis is what the reader gets INSTEAD
    // of the tail, not something the word has to make room for up front.
    if (textWidth([tex(w)], font) <= hardCm) return w;
    let t = w;
    while (t.length > 2 && textWidth([tex(`${t}...`)], font) > hardCm) t = t.slice(0, -1);
    return `${t}...`;
  });
  return wrapCapped(words.join(' '), maxCm, maxLines, font);
}

interface XY { x: number; y: number }
interface Rect { cx: number; cy: number; w: number; h: number }

const overlap = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.cx + a.w / 2, b.cx + b.w / 2) - Math.max(a.cx - a.w / 2, b.cx - b.w / 2))
  * Math.max(0, Math.min(a.cy + a.h / 2, b.cy + b.h / 2) - Math.max(a.cy - a.h / 2, b.cy - b.h / 2));

/**
 * How much of `rect` sits on the far side of a divider from the point it labels.
 *
 * Soft, and it fades to nothing as the dot approaches the divider. Both halves matter:
 * a label that drifts across a line is read as being IN the quadrant it drifted into,
 * which is the one thing this picture is for — but a dot sitting ON the centre cross
 * has no side to be on, and charging it for every direction pushed one label 2.4cm
 * away from its own point with the leader hidden under someone else's chip.
 */
function wrongSide(rect: Rect, p: XY, S: number): number {
  const overX = p.x < S / 2 ? Math.max(0, rect.cx + rect.w / 2 - S / 2) : Math.max(0, S / 2 - (rect.cx - rect.w / 2));
  const overY = p.y < S / 2 ? Math.max(0, rect.cy + rect.h / 2 - S / 2) : Math.max(0, S / 2 - (rect.cy - rect.h / 2));
  const wx = clamp(Math.abs(p.x - S / 2) / Math.max(0.4, rect.w / 2), 0, 1);
  const wy = clamp(Math.abs(p.y - S / 2) / Math.max(0.4, rect.h / 2), 0, 1);
  return Math.min(overX, rect.w) * rect.h * wx + Math.min(overY, rect.h) * rect.w * wy;
}

/** The point where the segment from `rect`'s centre to `from` crosses `rect`'s border. */
function edgePoint(rect: Rect, from: XY): XY {
  const dx = from.x - rect.cx;
  const dy = from.y - rect.cy;
  const k = Math.max(Math.abs(dx) / (rect.w / 2), Math.abs(dy) / (rect.h / 2));
  return k <= 1 ? from : { x: rect.cx + dx / k, y: rect.cy + dy / k };
}

/**
 * Length of segment a-b that runs inside `r` (Liang-Barsky clip).
 *
 * This is what stops the worst failure this form can produce, and it is not a
 * hypothetical: with eight dots the first draft ran a leader from the "SQL injection"
 * dot underneath the "Default admin password" chip, so what a reader saw was a dot
 * with a tick pointing at the wrong label. Wrong beats ugly every time, so a leader
 * that tunnels under a chip — or a chip that lands on somebody else's leader — is
 * priced like an overlap.
 */
function segInRect(r: Rect, a: XY, b: XY): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number) => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
    return true;
  };
  const ok = clip(-dx, a.x - (r.cx - r.w / 2)) && clip(dx, r.cx + r.w / 2 - a.x)
    && clip(-dy, a.y - (r.cy - r.h / 2)) && clip(dy, r.cy + r.h / 2 - a.y);
  return ok ? Math.max(0, t1 - t0) * Math.hypot(dx, dy) : 0;
}

/** Do two leaders properly cross? Two straight ticks that intersect read as a knot. */
function segCross(p1: XY, p2: XY, p3: XY, p4: XY): boolean {
  const side = (a: XY, b: XY, c: XY) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const d1 = side(p3, p4, p1);
  const d2 = side(p3, p4, p2);
  const d3 = side(p1, p2, p3);
  const d4 = side(p1, p2, p4);
  return (d1 > 0) !== (d2 > 0) && (d3 > 0) !== (d4 > 0);
}

/**
 * One axis lane, measured ALONG the axis.
 *
 * The maths is identical for x and y — the only difference is which way the result is
 * mapped onto the page — so it is written once. `a0..a1` is the span left for the
 * arrow after both pole labels have taken their ends, and the poles are wrapped to
 * whatever is left over once the axis name has its share of the middle. That
 * subtraction is the whole reason the name never prints on top of a pole.
 */
function lane(a: Axis, S: number) {
  // Two lines for the name: "operational maturity of the deployment pipeline" on one
  // line is "operational ...", which names nothing at all.
  const nameLines = fitWords(a.label, Math.min(2.8, S * 0.34), 2);
  const nameW = textWidth(nameLines) * 1.08 + 0.3; // \bfseries runs wider than the measured table
  const poleMax = Math.max(1.25, (S - nameW - 1.7) / 2);
  const low = fitWords(a.low, poleMax, 2, 'scriptsize');
  const high = fitWords(a.high, poleMax, 2, 'scriptsize');
  const lowW = textWidth(low, 'scriptsize') + 0.12;
  const highW = textWidth(high, 'scriptsize') + 0.12;
  const a0 = lowW + 0.22;
  const a1 = S - highW - 0.22;
  return {
    nameLines, nameW, low, high, lowW, highW, a0, a1,
    mid: (a0 + a1) / 2,
    /** Across-axis extent: what the lane costs in the other direction. */
    thick: Math.max(0.34 * nameLines.length + 0.2, 0.30 * Math.max(low.length, high.length) + 0.16),
    /** With very long poles there is no room for a line; the name alone still reads. */
    drawLine: a1 - a0 > nameW + 0.5,
  };
}

/** Chip colours. Tone is emphasis, so it borrows the two palette signal colours. */
const TONE_STYLE: Record<Tone, { fill: string; stroke: string; dot: string }> = {
  plain: { fill: fillOf(0), stroke: `${strokeOf(0)}!35!figline`, dot: strokeOf(0) },
  good: { fill: 'figok!12!figpaper', stroke: 'figok!45!figline', dot: 'figok' },
  bad: { fill: 'figwarn!12!figpaper', stroke: 'figwarn!45!figline', dot: 'figwarn' },
};

/**
 * Where a label sits relative to its dot. East first because that is where a reader
 * looks for a caption; the diagonals are last because they read as "attached to
 * nothing in particular" and are only worth it to escape a collision.
 */
const DIRS: { dx: number; dy: number; cost: number }[] = [
  { dx: 1, dy: 0, cost: 0 }, { dx: -1, dy: 0, cost: 0.03 },
  { dx: 0, dy: 1, cost: 0.12 }, { dx: 0, dy: -1, cost: 0.14 },
  { dx: 1, dy: 1, cost: 0.24 }, { dx: -1, dy: 1, cost: 0.26 },
  { dx: 1, dy: -1, cost: 0.28 }, { dx: -1, dy: -1, cost: 0.30 },
];
const GAPS = [0.30, 0.52, 0.80, 1.15, 1.6, 2.2];
/** Lateral slide along the attached face, as a fraction of the chip's own size. */
const SLIDES = [0, 0.5, -0.5];

function emit(spec: QuadrantSpec): string {
  const { x: ax, y: ay, items, zones } = spec;
  const out: string[] = [];
  const bb = new BBox();

  // ── The square ────────────────────────────────────────────────────────────
  // Square on purpose: neither axis has units, so any other ratio would suggest one
  // direction matters more. The side tracks the item count in both directions — eight
  // chips fighting over 7cm is one failure, but two chips adrift in an 8cm field of
  // white is the other, and a two-item map reads as sparse-because-that-is-the-point
  // only if the square is sized like it meant it.
  const S = clamp(6.7 + 0.22 * (items.length - 2) + (zones.length ? 0.35 : 0), 6.7, 8.7);
  const INSET = 0.16;  // a dot at exactly 0 or 1 still lands inside its own frame

  const lx = lane(ax, S);
  const ly = lane(ay, S);
  const yAx = -(0.26 + lx.thick / 2);   // the x lane sits below the frame,
  const xAx = -(0.26 + ly.thick / 2);   // the y lane to its left, both clear of it

  // ── Frame and dividers ────────────────────────────────────────────────────
  // The dividers are the faintest thing in the picture. They are scaffolding: what a
  // reader should see is four regions and where the dots fell, not a plus sign.
  out.push(`  \\draw[fgrid] ${pt(S / 2, 0)} -- ${pt(S / 2, S)};`);
  out.push(`  \\draw[fgrid] ${pt(0, S / 2)} -- ${pt(S, S / 2)};`);
  out.push(`  \\draw[frule] ${pt(0, 0)} rectangle ${pt(S, S)};`);
  bb.addRect(S / 2, S / 2, S, S);

  // ── Axis furniture ────────────────────────────────────────────────────────
  // Poles outside the plot area, at the two ends of their own axis, with the axis name
  // knocked out of the middle of the arrow. The arrow points low -> high, so "which
  // way is better" is answered without reading anything.
  out.push(`  \\node[flab, anchor=west] at ${pt(0, yAx)} {${body(lx.low)}};`);
  out.push(`  \\node[flab, anchor=east] at ${pt(S, yAx)} {${body(lx.high)}};`);
  if (lx.drawLine) out.push(`  \\draw[faxis] ${pt(lx.a0, yAx)} -- ${pt(lx.a1, yAx)};`);
  out.push(`  \\node[ftitle, fill=figpaper, inner xsep=3pt] at ${pt(lx.mid, yAx)} {${body(lx.nameLines)}};`);
  bb.addRect(S / 2, yAx, S, lx.thick);

  // Rotated, so the y poles cost their line HEIGHT on the left margin instead of their
  // width — a horizontal "shared responsibility" here would push the whole square 3cm
  // to the right and shrink it for nothing.
  out.push(`  \\node[flab, rotate=90, anchor=west] at ${pt(xAx, 0)} {${body(ly.low)}};`);
  out.push(`  \\node[flab, rotate=90, anchor=east] at ${pt(xAx, S)} {${body(ly.high)}};`);
  if (ly.drawLine) out.push(`  \\draw[faxis] ${pt(xAx, ly.a0)} -- ${pt(xAx, ly.a1)};`);
  out.push(`  \\node[ftitle, rotate=90, fill=figpaper, inner xsep=3pt] at ${pt(xAx, ly.mid)} {${body(ly.nameLines)}};`);
  bb.addRect(xAx, S / 2, ly.thick, S);

  // ── Zone names ────────────────────────────────────────────────────────────
  // In the OUTER corner of each quadrant: the one place in a 2x2 that is furthest from
  // both dividers, and therefore the least likely to be where an item landed. They go
  // into `taken` regardless, so a chip is routed around one rather than over it.
  const taken: Rect[] = [];
  for (const z of zones) {
    const left = z.at === 'top-left' || z.at === 'bottom-left';
    const top = z.at === 'top-left' || z.at === 'top-right';
    const lines = fitWords(z.label, S / 2 - 0.6, 2, 'scriptsize');
    const w = textWidth(lines, 'scriptsize') + 0.14;
    const h = 0.30 * lines.length + 0.12;
    const ax0 = left ? 0.18 : S - 0.18;
    const ay0 = top ? S - 0.18 : 0.18;
    out.push(`  \\node[flab, font=\\scriptsize\\itshape, align=${left ? 'left' : 'right'}, `
      + `anchor=${top ? 'north' : 'south'} ${left ? 'west' : 'east'}] at ${pt(ax0, ay0)} {${body(lines)}};`);
    taken.push({ cx: left ? ax0 + w / 2 : ax0 - w / 2, cy: top ? ay0 - h / 2 : ay0 + h / 2, w: w + 0.4, h: h + 0.26 });
  }

  // ── Dots ──────────────────────────────────────────────────────────────────
  // The data lands here and nowhere else, except for one guarantee the reader needs
  // more than pixel fidelity: two dots closer than MINSEP are pushed apart until they
  // are distinguishable. Deterministic relaxation, and it moves both by the same
  // amount, so the pair stays centred on where the model actually put them.
  const MINSEP = 0.52;
  const P = items.map((it) => ({ x: INSET + it.x * (S - 2 * INSET), y: INSET + it.y * (S - 2 * INSET) }));
  for (let pass = 0; pass < 40; pass++) {
    let moved = false;
    for (let i = 0; i < P.length; i++) {
      for (let j = i + 1; j < P.length; j++) {
        let dx = P[j].x - P[i].x;
        let dy = P[j].y - P[i].y;
        let d = Math.hypot(dx, dy);
        if (d >= MINSEP) continue;
        if (d < 1e-6) {
          // Exactly coincident (two items with the same quadrant token). Any direction
          // will do as long as the same pair always picks the same one.
          const a = ((i * 97 + j * 131) % 360) * Math.PI / 180;
          dx = Math.cos(a); dy = Math.sin(a); d = 1;
        }
        const k = (MINSEP - d) / (2 * d);
        P[i].x -= dx * k; P[i].y -= dy * k;
        P[j].x += dx * k; P[j].y += dy * k;
        moved = true;
      }
    }
    for (const p of P) { p.x = clamp(p.x, INSET, S - INSET); p.y = clamp(p.y, INSET, S - INSET); }
    if (!moved) break;
  }
  // A chip has to keep its distance from OTHER people's dots — further than the 3mm it
  // sits from its own. A dot with a chip 1mm to its left and another 3mm to its right
  // belongs to neither as far as a reader is concerned.
  const dots: Rect[] = P.map((p) => ({ cx: p.x, cy: p.y, w: 0.58, h: 0.58 }));

  // ── Labels ────────────────────────────────────────────────────────────────
  // Narrow on purpose. A 2.5cm one-line chip packs badly — it blocks the whole row it
  // sits in, and the chip it displaces ends up a centimetre from its own dot — while
  // the same words on two lines of 2.1cm slot in beside their point. A single long
  // word is allowed past it (see `fitWords`) rather than being cut to fit.
  // The slack over that is small on purpose: it is there so a real word ("Microservices",
  // "instrumentation") keeps its letters, not so a 60-character run of escaped LaTeX can
  // claim a 3.3cm chip — six of those in one square left the placer no arrangement
  // without a graze, which the hostile-input case duly produced.
  const chipMaxW = clamp(S * 0.28, 2.15, 2.45);
  const chips = items.map((it) => {
    const lines = fitWords(it.label, chipMaxW, 2, 'small', chipMaxW + 0.45);
    return { lines, w: textWidth(lines) + 0.38, h: 0.34 * lines.length + 0.32 };
  });
  // Chips are kept inside the frame with a hair to spare: a chip whose border lands
  // exactly on the frame's border reads as a rendering accident, and at the corners
  // (an item at x=1,y=1) that is precisely where it wants to sit.
  const frame: Rect = { cx: S / 2, cy: S / 2, w: S - 0.16, h: S - 0.16 };
  const placed: (Rect & { gap: number })[] = new Array(items.length);
  /** Leaders already committed, so a later chip does not land on top of one. */
  const leaders: { a: XY; b: XY }[] = [];
  /** Chips already committed, so a later leader does not tunnel under one. */
  const chipRects: Rect[] = [];
  const order = items.map((_, i) => i)
    .sort((a, b) => Math.hypot(P[b].x - S / 2, P[b].y - S / 2) - Math.hypot(P[a].x - S / 2, P[a].y - S / 2) || a - b);

  // Each chip is tried in eight directions, at five distances, sliding along the face
  // it is attached to, and every candidate is scored; the cheapest wins. Items nearest
  // the frame edge choose first, because they have the fewest options — leaving them
  // until last is how a crowded map ends up with a label hanging off the picture.
  for (const i of order) {
    const c = chips[i];
    let best: (Rect & { gap: number }) | null = null;
    let bestCost = Infinity;
    let bestPenalty = Infinity;
    for (const gap of GAPS) {
      for (const d of DIRS) {
        // Sliding a chip along the face it is attached to is nearly free to read and
        // buys a lot of room — it is what lets two dots in the same corner both keep a
        // label instead of one being flung across the square to find space.
        for (const slide of (d.dx && d.dy ? [0] : SLIDES)) {
          const k = d.dx && d.dy ? 0.72 : 1;                  // diagonals sit closer in
          const rect: Rect = {
            cx: P[i].x + d.dx * (gap * k + c.w / 2) + (d.dx ? 0 : slide * c.w),
            cy: P[i].y + d.dy * (gap * k + c.h / 2) + (d.dy ? 0 : slide * c.h),
            w: c.w, h: c.h,
          };
          // Overlapping something and crossing the frame border are priced the same and
          // dearly: a chip half outside its own square reads as a rendering bug, and
          // walking one step further from the dot — which is what a leader line is for —
          // costs the reader nothing by comparison.
          const leader = { a: P[i], b: edgePoint(rect, P[i]) };
          // `taken` is padded, `chipRects` is what is actually drawn. Crowding a
          // neighbour is priced by area; touching one at all carries a flat surcharge
          // on top, because the damage is not proportional — a 0.003cm² clip of two
          // borders (measured, in the eight-item case) still renders as one dented box,
          // and any placement that avoids it is worth having.
          const hit = chipRects.reduce((s, t) => s + overlap(rect, t), 0);
          const penalty = hit * 60 + (hit > 1e-4 ? 3 : 0)
            + taken.reduce((s, t) => s + overlap(rect, t), 0) * 25
            + dots.reduce((s, t, j) => s + (j === i ? 0 : overlap(rect, t)), 0) * 25
            + (rect.w * rect.h - overlap(rect, frame)) * 22
            + chipRects.reduce((s, t) => s + segInRect(t, leader.a, leader.b), 0) * 8
            + leaders.reduce((s, l) => s + segInRect(rect, l.a, l.b), 0) * 8;
          // Crossings are a preference, not a penalty — they must not push a chip to a
          // wider radius (that is what `bestPenalty` gates), only decide between
          // placements that are otherwise equally clean. Six items in one corner fan
          // out either way; this is what stops the fan tying itself in a knot.
          const knots = leaders.reduce((s, l) => s + (segCross(leader.a, leader.b, l.a, l.b) ? 1 : 0), 0);
          const cost = penalty + wrongSide(rect, P[i], S) * 3
            + knots * 0.7 + d.cost + Math.abs(slide) * 0.45 + (gap - GAPS[0]) * 0.7;
          if (cost < bestCost) { bestCost = cost; bestPenalty = penalty; best = { ...rect, gap }; }
        }
      }
      if (bestPenalty < 0.01) break;   // clean at this radius — do not walk further out
    }
    placed[i] = best!;
    // Stored a little larger than it is drawn: two chips that merely fail to overlap
    // still read as one two-storey box when they touch.
    taken.push({ ...best!, w: best!.w + 0.18, h: best!.h + 0.16 });
    chipRects.push(best!);
    leaders.push({ a: P[i], b: edgePoint(best!, P[i]) });
  }

  // ── Draw: leaders under dots under chips ──────────────────────────────────
  // Every chip gets a leader, not just the ones that had to travel. At the closest
  // radius it is a 3mm tick, which is the point: with eight dots on one square, "the
  // label nearest this dot" is a guess, and the whole form is worthless if a reader
  // attaches a label to the wrong point.
  items.forEach((it, i) => {
    const e = edgePoint(placed[i], P[i]);
    // In its own colour, so the eye can follow dot -> tick -> chip in a crowd without
    // measuring which of two neighbouring chips is nearer.
    out.push(`  \\draw[fbare, draw=${TONE_STYLE[it.tone ?? 'plain'].dot}!45!figline] ${pt(P[i].x, P[i].y)} -- ${pt(e.x, e.y)};`);
  });
  items.forEach((it, i) => {
    const t = TONE_STYLE[it.tone ?? 'plain'];
    // The paper ring is what keeps a dot readable where it lands on a divider.
    out.push(`  \\filldraw[draw=figpaper, fill=${t.dot}, line width=0.7pt] ${pt(P[i].x, P[i].y)} circle (2.1pt);`);
    bb.addRect(P[i].x, P[i].y, 0.24, 0.24);
  });
  items.forEach((it, i) => {
    const t = TONE_STYLE[it.tone ?? 'plain'];
    const r = placed[i];
    out.push(`  \\node[fbox, fill=${t.fill}, draw=${t.stroke}, minimum width=${n(r.w)}cm, `
      + `minimum height=${n(r.h)}cm] (${nid('q', i)}) at ${pt(r.cx, r.cy)} {${body(chips[i].lines)}};`);
    bb.addRect(r.cx, r.cy, r.w, r.h);
  });

  return `% form: quadrant\n${figure(out, bb.size)}`;
}

export const quadrantForm: Form<QuadrantSpec> = {
  id: 'quadrant',
  title: 'Quadrant — position in a two-axis space',
  when: 'WHERE things sit against two independent axes: a 2x2 map, a trade-off (cost vs latency, effort vs impact), a maturity or culture map, a risk grid — the point of the picture is the position, and the four quadrants mean something.',
  notFor: 'one measured quantity per item (use bar), scoring several options on many criteria (use matrix or compare), overlapping membership (use venn), or anything where one item leads to the next (use flow, cycle or timeline).',
  shape: `{"x":{"label":"culture","low":"blame","high":"learning"},
 "y":{"label":"ownership","low":"siloed","high":"shared"},
 "items":[{"label":"Wall of confusion","x":0.15,"y":0.2,"tone":"bad"}],
 "zones":[{"at":"top-right","label":"where you want to be"}]}
- Each item needs x and y in 0..1 along that axis (0 = the "low" pole, 1 = the "high" pole),
  or instead "quadrant":"top-left"|"top-right"|"bottom-left"|"bottom-right".
- 2 to ${MAX_ITEMS} items, labels under 5 words. Spread them: a map where everything sits in one corner says nothing.
- "tone" (optional) is "bad" or "good" — the state to escape, the state to reach.
- "zones" (optional) names up to 4 quadrants in 1-3 words. Poles must be opposites, not steps.`,
  example: {
    x: { label: 'culture', low: 'blame', high: 'learning' },
    y: { label: 'ownership', low: 'siloed', high: 'shared' },
    items: [
      { label: 'Wall of confusion', x: 0.1, y: 0.12, tone: 'bad' },
      { label: 'Handoff by ticket', x: 0.36, y: 0.24 },
      { label: 'Root-cause witch hunt', x: 0.12, y: 0.66, tone: 'bad' },
      { label: 'Blameless postmortems', x: 0.78, y: 0.34 },
      { label: 'Shared on-call rota', x: 0.5, y: 0.86 },
      { label: 'You build it, you run it', x: 0.9, y: 0.92, tone: 'good' },
    ],
    zones: [
      { at: 'bottom-left', label: 'silos' },
      { at: 'top-right', label: 'DevOps' },
    ],
  },
  parse,
  emit,
};
