// ── timeline: ordered events on one clock ────────────────────────────────────
//
// The question this picture answers is "when, and how far apart?", so the axis is the
// load-bearing part: a marker sits at its real value and the gaps between markers are
// to scale. That is the whole difference from `flow`, which draws the same events as
// equal boxes in a row and throws the timing away.
//
// The labels are deliberately NOT pinned to their markers. A label wide enough to read
// is almost always wider than the gap it belongs to, and pinning it is exactly how the
// figures this module replaces ended up printing "detected" across "mitigated". Here
// the markers keep their true positions, the labels are packed into a row per side, and
// a leader joins the two back up. Because the boxes are packed in marker order the
// leaders can never cross, and because the diagonal part of a leader lives strictly
// above (or below) the tick row it can never strike a value either. Neither of those is
// a lint rule the model has to remember; both are properties of the geometry.
import {
  BBox, body, clamp, figure, fillOf, n, nid, pt, strokeOf, tex, textWidth, wrapCapped,
} from './kit.js';
import { type Adjustment, type Form, type ParseResult, clip, labelled, list, obj, optStr } from './types.js';

export interface TimelineEvent {
  label: string;
  note: string;
  /** Where it sits: a number, a short tick string like "T+0", or null for "space evenly". */
  at: number | string | null;
}
export interface TimelinePhase { label: string; from: number; to: number; }
export interface TimelineSpec {
  /** Names the axis: "elapsed" + "min" prints as `elapsed (min)` past the arrowhead. */
  axis: { label: string; unit: string };
  events: TimelineEvent[];
  /** Pale spans behind the axis. `from`/`to` are on the same scale as `at`. */
  phases: TimelinePhase[];
}

const MAX_EVENTS = 8;
const MAX_PHASES = 5;
/** Widest a row of labels may get before the whole picture starts shrinking to fit. */
const ROW_BUDGET = 13.5;
/** Height of the row that holds the tick values, either side of the axis. */
const TICK_H = 0.32;

// ── Parse ────────────────────────────────────────────────────────────────────

const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Tick text for a numeric value: short enough to read under a marker. */
function fmt(v: number): string {
  const a = Math.abs(v);
  const s = Number.isInteger(v) || a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : v.toFixed(2);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/** `at` as it arrived: a number, a short tick string, or nothing at all. */
function readAt(rec: Record<string, unknown>): number | string | null {
  const v = rec.at ?? rec.time ?? rec.t ?? rec.when ?? rec.pos ?? rec.offset;
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (!s) return null;
  // A JSON-mode model sends 12 as "12" often enough that treating it as text — and
  // silently losing the spacing — would be the wrong call.
  return NUMERIC.test(s) ? parseFloat(s) : clip(s, 12);
}

/**
 * Fill the events that carry no `at` by interpolating between the ones that do.
 *
 * The model usually knows two or three real timestamps and is guessing at the rest, so
 * demanding all of them costs a round-trip for no extra information.
 */
function interpolate(vals: (number | null)[]): number[] {
  const known = vals.map((x, i) => ({ x, i })).filter((k): k is { x: number; i: number } => k.x !== null);
  if (!known.length) return vals.map((_, i) => i);
  const out = vals.slice();
  for (let k = 0; k < known.length - 1; k++) {
    const L = known[k], R = known[k + 1];
    for (let i = L.i + 1; i < R.i; i++) out[i] = L.x + ((R.x - L.x) * (i - L.i)) / (R.i - L.i);
  }
  const first = known[0], last = known[known.length - 1];
  const span = last.i - first.i;
  const step = span > 0 && Math.abs(last.x - first.x) > 1e-9 ? (last.x - first.x) / span : 1;
  for (let i = first.i - 1; i >= 0; i--) out[i] = (out[i + 1] as number) - step;
  for (let i = last.i + 1; i < out.length; i++) out[i] = (out[i - 1] as number) + step;
  return out as number[];
}

function parse(raw: unknown): ParseResult<TimelineSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  const ax = obj(r.axis ?? r.scale);
  const axis = {
    label: optStr(ax.label ?? ax.name ?? ax.title ?? r.axisLabel, 26),
    unit: optStr(ax.unit ?? ax.units ?? r.unit, 12),
  };

  const items = list(r.events ?? r.items ?? r.points ?? r.milestones, 'events', 2, MAX_EVENTS, adjustments);
  const events: TimelineEvent[] = items.map((it) => {
    const { label, rec } = labelled(it, 'events');
    return { label: clip(label, 52), note: optStr(rec.note ?? rec.detail ?? rec.sub, 44), at: readAt(rec) };
  });

  // ── One kind of position for the whole axis ───────────────────────────────
  // Mixing "4" and "after lunch" on one scale is not drawable, so the axis picks a
  // single mode: real numbers get real spacing, anything else gets even spacing with
  // the string printed as the tick.
  const missing = events.filter((e) => e.at === null).length;
  const nNum = events.filter((e) => typeof e.at === 'number').length;
  const nTxt = events.filter((e) => typeof e.at === 'string').length;

  if (nNum && !nTxt) {
    const filled = interpolate(events.map((e) => e.at as number | null));
    if (missing) {
      adjustments.push({ field: 'events[].at', note: `${missing} event(s) had no "at" — interpolated between the ones that did` });
    }
    events.forEach((e, i) => { e.at = filled[i]; });
    const order = events.map((_, i) => i).sort((a, b) => (events[a].at as number) - (events[b].at as number));
    if (order.some((v, i) => v !== i)) {
      const sorted = order.map((i) => events[i]);
      events.length = 0;
      events.push(...sorted);
      adjustments.push({ field: 'events', note: 'reordered by "at" — a timeline reads left to right in time' });
    }
  } else if (nTxt) {
    if (nNum) {
      adjustments.push({ field: 'events[].at', note: 'some "at" values are text — spaced the events evenly and printed "at" as the tick label' });
    }
    events.forEach((e) => { e.at = e.at === null ? '' : typeof e.at === 'number' ? fmt(e.at) : e.at; });
  } else {
    events.forEach((e) => { e.at = null; });
  }

  // Positions phases are measured against: the numeric value, or the event index.
  const pos = events.map((e, i) => (typeof e.at === 'number' ? e.at : i));
  const pMin = pos[0], pMax = pos[pos.length - 1];

  // ── Phases ────────────────────────────────────────────────────────────────
  const src = [r.phases, r.spans, r.bands, r.periods].find((v) => Array.isArray(v)) as unknown[] | undefined;
  let rawPhases = (src ?? []).filter((x) => x !== null && x !== undefined && x !== '');
  if (rawPhases.length > MAX_PHASES) {
    adjustments.push({ field: 'phases', note: `kept the first ${MAX_PHASES} of ${rawPhases.length} — past five bands a reader stops reading them` });
    rawPhases = rawPhases.slice(0, MAX_PHASES);
  }

  // `from`/`to` may name an event instead of a value; a model that wrote
  // "from":"alert fires" meant the moment that event happens, and it is cheap to honour.
  const resolve = (v: unknown): number | null => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const s = String(v ?? '').trim();
    if (!s) return null;
    if (NUMERIC.test(s)) return parseFloat(s);
    const hit = events.findIndex((e) => e.label.toLowerCase() === s.toLowerCase());
    return hit >= 0 ? pos[hit] : null;
  };

  const phases: TimelinePhase[] = [];
  rawPhases.forEach((p, i) => {
    const rec = obj(p);
    const label = optStr(rec.label ?? rec.name ?? rec.title ?? rec.phase, 26);
    const from = resolve(rec.from ?? rec.start ?? rec.begin);
    const to = resolve(rec.to ?? rec.end ?? rec.until);
    if (!label || from === null || to === null) {
      adjustments.push({ field: `phases[${i}]`, note: 'dropped — a phase needs "label", "from" and "to", on the same scale as "at"' });
      return;
    }
    if (from > to) adjustments.push({ field: `phases[${i}]`, note: 'swapped "from" and "to" — they arrived reversed' });
    const a = clamp(Math.min(from, to), pMin, pMax);
    const b = clamp(Math.max(from, to), pMin, pMax);
    if (b - a <= 1e-9) {
      adjustments.push({ field: `phases[${i}]`, note: 'dropped — leaves no span inside the range the events cover' });
      return;
    }
    phases.push({ label, from: a, to: b });
  });

  // Two fills and two labels on the same stretch of axis is unreadable, so a later
  // phase yields to the one before it rather than being drawn on top of it.
  phases.sort((x, y) => x.from - y.from || x.to - y.to);
  const kept: TimelinePhase[] = [];
  for (const p of phases) {
    const prev = kept[kept.length - 1];
    if (prev && p.from < prev.to - 1e-9) {
      adjustments.push({ field: `phases["${p.label}"]`, note: 'trimmed to start where the previous phase ends — phases may not overlap' });
      p.from = prev.to;
    }
    if (p.to - p.from > 1e-9) kept.push(p);
    else adjustments.push({ field: `phases["${p.label}"]`, note: 'dropped — the phase before it already covered the whole span' });
  }

  return { spec: { axis, events, phases: kept }, adjustments };
}

// ── Layout helpers ───────────────────────────────────────────────────────────

/**
 * Wrap to at most `maxLines`, then hard-truncate anything still too wide.
 *
 * A one-word phase name in a narrow band has nowhere to break, and `wrapCapped` hands
 * back the whole word. Shortening happens on the RAW string and re-escapes, so a
 * multi-character escape like `\textgreater{}` can never be cut in half.
 *
 * The loop can fail to converge, and the fallback is the un-truncated text on purpose.
 * `lineWidth` measures `\textbackslash\{\}` — what `tex` makes of one backslash — as
 * about 2.3cm of glyphs rather than the 0.15cm it really prints, so any label with a
 * backslash in it looks unfittable at any length. That is the ONLY way to get here, and
 * in that case the text really does fit; dropping it would blank the label for the sake
 * of a measurement that is wrong.
 */
function fitLines(raw: string, maxCm: number, maxLines: number, font: string): string[] {
  const lines = wrapCapped(raw, maxCm, maxLines, font);
  if (textWidth(lines, font) <= maxCm) return lines;
  let s = raw.trim();
  while (s.length > 1) {
    s = s.slice(0, -1);
    const cand = wrapCapped(`${s.replace(/[\s,;:.-]+$/, '')}...`, maxCm, maxLines, font);
    if (textWidth(cand, font) <= maxCm) return cand;
  }
  return lines;
}

/**
 * Value → x, keeping the gaps proportional but never letting two markers get closer
 * than the tick values hanging off them are wide.
 *
 * Pure proportion breaks on the shape real incident data has — 0, 1, 2, then 50 — where
 * three of the four markers land inside half a centimetre. The right-to-left pass then
 * pulls everything back inside the axis; because the axis was sized to at least the sum
 * of the minima it always converges with x[0] >= 0.
 */
function place(vals: number[], sep: number[], len: number): number[] {
  const span = vals[vals.length - 1] - vals[0];
  const x = span > 1e-9
    ? vals.map((v) => ((v - vals[0]) / span) * len)
    : vals.map((_, i) => (i / Math.max(1, vals.length - 1)) * len);
  for (let i = 1; i < x.length; i++) x[i] = Math.max(x[i], x[i - 1] + sep[i - 1]);
  if (x[x.length - 1] > len) {
    x[x.length - 1] = len;
    for (let i = x.length - 2; i >= 0; i--) x[i] = Math.min(x[i], x[i + 1] - sep[i]);
    if (x[0] < 0) { const d = -x[0]; for (let i = 0; i < x.length; i++) x[i] += d; }
  }
  return x;
}

/**
 * Slide a row of label boxes off their markers just far enough to stop overlapping,
 * keeping them in marker order — which is what guarantees the leaders do not cross.
 */
function pack(idx: number[], want: number[], w: number[], lo: number, hi: number, gap: number): number[] {
  const c = idx.map((i) => want[i]);
  for (let k = 0; k < c.length; k++) {
    const left = k === 0 ? lo + w[idx[k]] / 2 : c[k - 1] + w[idx[k - 1]] / 2 + gap + w[idx[k]] / 2;
    c[k] = Math.max(c[k], left);
  }
  for (let k = c.length - 1; k >= 0; k--) {
    const right = k === c.length - 1 ? hi - w[idx[k]] / 2 : c[k + 1] - w[idx[k + 1]] / 2 - gap - w[idx[k]] / 2;
    c[k] = Math.min(c[k], right);
  }
  return c;
}

// ── Emit ─────────────────────────────────────────────────────────────────────

function emit(spec: TimelineSpec): string {
  const { axis, events, phases } = spec;
  const nE = events.length;

  const vals = events.map((e, i) => (typeof e.at === 'number' ? e.at : i));
  const ticks = events.map((e) =>
    typeof e.at === 'number' ? tex(fmt(e.at)) : typeof e.at === 'string' ? tex(e.at) : '');
  const tickW = ticks.map((t) => (t ? textWidth([t], 'scriptsize') : 0));

  // One minimum per gap, wide enough for BOTH tick values even when they end up on the
  // same side of the axis. It is deliberately not side-aware: the same number also keeps
  // a leader clear of the neighbouring value it passes, and one rule that is provably
  // safe beats three that each cover a case.
  const sep: number[] = [];
  for (let i = 0; i < nE - 1; i++) sep.push(Math.max(0.52, (tickW[i] + tickW[i + 1]) / 2 + 0.16));
  const sepTotal = sep.reduce((a, b) => a + b, 0);

  // ── Measure, then decide how many rows of labels are needed ───────────────
  // `fitLines` rather than `wrapCapped`: one unbreakable token — a path, a URL, a stack
  // frame — has no space to wrap at, and a box sized to hold it whole is wider than the
  // canvas. Bounding the width here is what keeps the row arithmetic below honest.
  const measure = (w: number) => events.map((e) => {
    const label = fitLines(e.label, w, 3, 'small');
    const note = e.note ? fitLines(e.note, w + 0.2, 2, 'scriptsize') : [];
    // The upper clamp only ever binds when `fitLines` fell through on a mis-measured
    // string, and then the box is still wider than the text truly is. Without it one
    // label carrying a Windows path stretches the whole picture off the canvas.
    return { label, note, w: clamp(Math.max(textWidth(label), textWidth(note, 'scriptsize')) + 0.42, 1.45, w + 0.62) };
  });
  const rowW = (idx: number[], b: { w: number }[]) =>
    idx.reduce((s, i) => s + b[i].w, 0) + 0.26 * Math.max(0, idx.length - 1);

  const all = events.map((_, i) => i);
  let wrapW = 3.0;
  let boxes = measure(wrapW);
  let sides = all.map(() => 0);
  let need = 0;
  for (;;) {
    // One side reads best — every label at the same height, the axis clean underneath.
    // Only crowding buys the alternating layout, which halves the width per label.
    sides = rowW(all, boxes) <= ROW_BUDGET ? all.map(() => 0) : all.map((i) => i % 2);
    need = Math.max(rowW(all.filter((i) => sides[i] === 0), boxes), rowW(all.filter((i) => sides[i] === 1), boxes));
    if (need <= ROW_BUDGET || wrapW <= 1.65) break;
    wrapW -= 0.3;
    boxes = measure(wrapW);
  }

  // A band narrower than its own name is the one thing the axis length can still fix.
  const phaseFloor = phases.reduce((s, p) => s + textWidth(wrapCapped(p.label, 4, 1, 'scriptsize'), 'scriptsize') + 0.36, 0);
  // Past ROW_BUDGET the figure is going to be scaled down by `fit` anyway; letting the
  // axis grow with it keeps the labels from being crushed instead.
  const cap = clamp(need - 0.6, 12.6, 16.5);
  const axisLen = clamp(Math.max(4.2, 1.75 * (nE - 1), sepTotal, need - 0.6, phaseFloor), 3.6, cap);

  const X = place(vals, sep, axisLen);
  const xL = -0.45, xR = axisLen + 0.45;
  // Boxes are packed inside the axis extent, not past it, so a shifted end label never
  // hangs off the phase band it belongs to.
  const bx = new Array<number>(nE).fill(0);
  for (const side of [0, 1]) {
    const idx = all.filter((i) => sides[i] === side);
    if (!idx.length) continue;
    pack(idx, X, boxes.map((b) => b.w), xL, xR, 0.26).forEach((c, k) => { bx[idx[k]] = c; });
  }

  // ── Vertical bands ────────────────────────────────────────────────────────
  // A tick value goes on the side OPPOSITE its own label, so the row it sits in never
  // holds the leader that belongs to it.
  const anyAbove = sides.some((s) => s === 0), anyBelow = sides.some((s) => s === 1);
  const tickUp = sides.some((s, i) => s === 1 && ticks[i]);
  const tickDn = sides.some((s, i) => s === 0 && ticks[i]);
  const gUp = tickUp ? 0.16 + TICK_H + 0.08 : 0.18;
  const gDn = -(tickDn ? 0.16 + TICK_H + 0.08 : 0.18);
  const labLines = Math.max(...boxes.map((b) => b.label.length));
  const noteLines = Math.max(0, ...boxes.map((b) => b.note.length));
  const boxH = 0.4 * (labLines + noteLines) + 0.36;
  const yUp = gUp + 0.4 + boxH / 2;
  const yDn = gDn - 0.4 - boxH / 2;

  const out: string[] = [];
  const bb = new BBox().add(xL, 0).add(xR, 0);

  // ── Phase bands, behind everything ────────────────────────────────────────
  const px = (v: number) => {
    if (v <= vals[0]) return xL;
    if (v >= vals[nE - 1]) return xR;
    for (let i = 0; i < nE - 1; i++) {
      if (v <= vals[i + 1]) {
        const d = vals[i + 1] - vals[i];
        return d > 1e-9 ? X[i] + ((X[i + 1] - X[i]) * (v - vals[i])) / d : X[i];
      }
    }
    return xR;
  };
  const topContent = anyAbove ? yUp + boxH / 2 : tickUp ? 0.16 + TICK_H : 0.14;
  const botContent = anyBelow ? yDn - boxH / 2 : tickDn ? -(0.16 + TICK_H) : -0.14;

  if (phases.length) {
    const spans = phases.map((p) => ({ p, x0: px(p.from), x1: px(p.to) }));
    // The name sits INSIDE the band at its top, so a reader never has to work out which
    // header goes with which stripe.
    const heads = spans.map(({ p, x0, x1 }) => {
      // Unlike a label box, a band cannot widen to hold its own name, so this is the one
      // place `fitLines` falling through is not good enough: a name that still does not
      // fit would print into the next band, and two names on top of each other is the
      // exact defect this whole module exists to remove. No name beats the wrong name.
      const room = Math.max(0.6, x1 - x0 - 0.22);
      const h = fitLines(p.label, room, 2, 'scriptsize');
      return textWidth(h, 'scriptsize') <= room ? h : [];
    });
    const headH = heads.some((h) => h.length) ? 0.3 * Math.max(...heads.map((h) => h.length)) + 0.08 : 0;
    const yHead = topContent + 0.14 + headH / 2;
    const bandTop = yHead + headH / 2 + 0.1;
    const bandBot = botContent - 0.14;
    spans.forEach(({ x0, x1 }, i) => {
      out.push(`  \\fill[${fillOf(i)}] ${pt(x0, bandBot)} rectangle ${pt(x1, bandTop)};`);
      bb.add(x0, bandBot).add(x1, bandTop);
    });
    spans.forEach(({ x0, x1 }, i) => {
      if (!heads[i].length) return;
      out.push(`  \\node[flab, text=${strokeOf(i)}, font=\\scriptsize\\bfseries] at ${pt((x0 + x1) / 2, yHead)} {${body(heads[i])}};`);
    });
  }

  // ── The axis itself ───────────────────────────────────────────────────────
  out.push(`  \\draw[faxis] ${pt(xL, 0)} -- ${pt(xR, 0)};`);
  const axRaw = axis.label && axis.unit ? `${axis.label} (${axis.unit})`
    : axis.label || axis.unit || '';
  if (axRaw) {
    // Wrapped, not run out flat: a long axis name printed on one line past the arrowhead
    // stretches the bounding box by centimetres of empty paper, and `figure` then scales
    // the whole picture down to make room for it.
    const axL = fitLines(axRaw, 2.6, 2, 'scriptsize');
    out.push(`  \\node[fnote, anchor=west] at ${pt(xR + 0.12, 0)} {${body(axL)}};`);
    const w = textWidth(axL, 'scriptsize');
    bb.addRect(xR + 0.14 + w / 2, 0, w + 0.04, 0.3 * axL.length + 0.1);
  }

  // ── Label boxes, then the leaders back to their markers ───────────────────
  // Boxes first because a leader ends on a node anchor, which needs the node to exist;
  // drawing the leader second also lets it stop exactly on the border it meets.
  events.forEach((_, i) => {
    const y = sides[i] === 0 ? yUp : yDn;
    // The note lines are styled one at a time. `\textcolor` leads rather than a bare
    // group because a `{` immediately after the `\\` row break reads as an escaped brace
    // to anything scanning the source for balance — including our own test.
    const lines = [...boxes[i].label, ...boxes[i].note.map((l) => `\\textcolor{figmute}{\\scriptsize ${l}}`)];
    out.push(`  \\node[fbox, fill=figpaper, draw=figline, minimum width=${n(boxes[i].w)}cm, `
      + `minimum height=${n(boxH)}cm] (${nid('ev', i)}) at ${pt(bx[i], y)} {${body(lines)}};`);
    bb.addRect(bx[i], y, boxes[i].w, boxH);
  });
  events.forEach((_, i) => {
    const up = sides[i] === 0;
    out.push(`  \\draw[fbare] ${pt(X[i], up ? 0.09 : -0.09)} -- ${pt(X[i], up ? gUp : gDn)} -- (${nid('ev', i)}.${up ? 'south' : 'north'});`);
  });

  // ── Markers and their values ──────────────────────────────────────────────
  // The marker takes the colour of the phase it OPENS — half-open on purpose, so the
  // event on a boundary is coloured by the phase it starts rather than the one it ends.
  // That is the only cue tying an event to a band without drawing another line.
  events.forEach((_, i) => {
    const half = phases.findIndex((p) => vals[i] >= p.from - 1e-9 && vals[i] < p.to - 1e-9);
    const ph = half >= 0 ? half : phases.findIndex((p) => vals[i] <= p.to + 1e-9);
    out.push(`  \\fill[${strokeOf(ph >= 0 ? ph : 0)}] ${pt(X[i], 0)} circle (0.085);`);
    if (!ticks[i]) return;
    const up = sides[i] === 1;
    out.push(`  \\node[flab, anchor=${up ? 'south' : 'north'}] at ${pt(X[i], up ? 0.16 : -0.16)} {${ticks[i]}};`);
    bb.addRect(X[i], up ? 0.16 + TICK_H / 2 : -(0.16 + TICK_H / 2), tickW[i], TICK_H);
  });

  return `% form: timeline\n${figure(out, bb.size)}`;
}

export const timelineForm: Form<TimelineSpec> = {
  id: 'timeline',
  title: 'Timeline — ordered events on an axis',
  when: 'events at points on one shared clock where the GAPS matter: an incident, a release train, a course schedule, the history of a protocol or a CVE.',
  notFor: 'steps whose order matters but whose timing does not (use flow), messages passing between two parties (use sequence), a loop with no beginning (use cycle), or a quantity changing over time (use curve).',
  shape: `{"axis":{"label":"elapsed","unit":"min"},"events":[{"label":"Alert fires","at":4,"note":"optional short detail"}],"phases":[{"label":"detect","from":0,"to":4}]}
- 2 to ${MAX_EVENTS} events, in time order. "at" is the position on the axis: a number, or a short string like "T+0" or "day 2". Omit "at" on every event to space them evenly; omit it on some and they are interpolated.
- "phases" are optional named spans drawn behind the axis; "from"/"to" use the same scale as "at" (or the 0-based event index when "at" is absent). Max ${MAX_PHASES}, no overlaps.
- Keep "label" under 4 words and "note" under 6. "unit" is the unit of "at", not a sentence.`,
  example: {
    axis: { label: 'elapsed', unit: 'min' },
    events: [
      { label: 'Error rate spikes', note: '5xx hits 12%', at: 0 },
      { label: 'Alert fires', note: 'burn-rate page', at: 4 },
      { label: 'Bad deploy found', note: 'canary diff', at: 11 },
      { label: 'Rollback starts', note: 'previous image', at: 14 },
      { label: 'Errors normal', note: '5xx back to 0.2%', at: 23 },
      { label: 'Postmortem filed', note: 'actions owned', at: 40 },
    ],
    phases: [
      { label: 'detect', from: 0, to: 4 },
      { label: 'diagnose', from: 4, to: 14 },
      { label: 'recover', from: 14, to: 23 },
      { label: 'learn', from: 23, to: 40 },
    ],
  },
  parse,
  emit,
};
