// ── budget: one quantity, spent against a total ──────────────────────────────
//
// This form exists because of one shipped figure. Asked to draw a 99.9% SLO's 43
// minutes of monthly downtime, the prompt-only pipeline returned three boxes reading
// Error Budget -> defines -> Risk Management -> ensures -> Service Availability. The
// quantity WAS the concept, and the picture did not contain a single number. Here the
// model sends two numbers and a name for each; code does the arithmetic, the scale,
// the percentage and the overspend.
//
// The layout is a stack of LANES at fixed y: title, threshold, bar, scale,
// annotations. Nothing is ever drawn in a lane it does not own, and everything whose
// width depends on model text (the label hanging off the threshold marker, the two
// annotations) is measured first and then either clamped into the bar's span or
// dropped onto a row of its own. That is the whole reason this cannot collide with
// itself, whatever the model sends.
import {
  BBox, body, clamp, figure, nid, pt, tex, textWidth, wrapCapped,
} from './kit.js';
import { type Adjustment, type Form, type ParseResult, SpecError, num, obj, optStr } from './types.js';

export interface BudgetSpec {
  title: string;
  /** Shared by both amounts — 'min', 'GB', '$', '%', or '' for a bare count. */
  unit: string;
  total: number;
  consumed: number;
  consumedLabel: string;
  remainingLabel: string;
  /** A line inside the budget where something changes: a freeze, an alert, a page. */
  threshold: { value: number; label: string } | null;
}

// ── Fixed geometry ───────────────────────────────────────────────────────────
// The bar is a constant width on purpose: every budget figure in the curriculum
// should be the same object seen with different numbers, so two of them can be
// compared across a page without the reader re-reading the scale.
const BAR_W = 11.0;
const BAR_H = 1.12;
/** An overspend wider than this is drawn torn off rather than to scale. */
const MAX_OVER_W = 1.9;
/** ...and one narrower than this is widened, or 4 minutes over 2000 would be invisible. */
const MIN_OVER_W = 0.45;
const SWATCH = 0.26;
const LINE_S = 0.34;   // one \scriptsize line
const LINE_M = 0.42;   // one \small line

// ── Number formatting ────────────────────────────────────────────────────────

/** A quantity as a reader would say it: 43.2, 31, 12.2, 4,000. */
function fmtNum(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const a = Math.abs(v);
  const dp = a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : 3;
  let s = v.toFixed(dp);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  const [i, f] = s.split('.');
  // Grouped: a budget number is read, not parsed. "4,000" beats "4000".
  return i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f ? `.${f}` : '');
}

/**
 * A percentage, with the three roundings that would otherwise lie.
 *
 * A budget with 4 seconds left must not print as 100% spent, a budget with 0.2% spent
 * must not print as 0%, and a budget 0.2% OVER must not print as a clean 100% either —
 * on an SLO figure each of those is the difference between "fine" and "page someone".
 */
function fmtPct(p: number): string {
  if (!Number.isFinite(p) || p === 0) return '0';
  if (p > 0 && p < 0.5) return '<1';
  let s = p >= 10 ? String(Math.round(p)) : fmtNum(Math.round(p * 10) / 10);
  const round = () => parseFloat(s.replace(/,/g, ''));
  if (p < 100 && round() >= 100) s = '99.9';
  if (p > 100 && round() <= 100) s = '>100';
  return s;
}

// ── Reading an amount ────────────────────────────────────────────────────────

interface Amt { value: number | null; unit: string; label: string; isPct: boolean }
const NO_AMT: Amt = { value: null, unit: '', label: '', isPct: false };

/** `43.2`, `"43.2 min"`, `"$4,000"`, `"75%"` — the three shapes a model actually sends. */
function scalarAmt(raw: unknown): Amt {
  if (raw === null || raw === undefined || raw === '') return NO_AMT;
  const s = String(raw).trim();
  const v = num(s, 'amount', NaN);
  if (!Number.isFinite(v)) return NO_AMT;
  // Whatever follows the digits is the unit, if it looks like one at all.
  const tail = s.replace(/^[^0-9+-]*[-+]?[\d.,\s]*(?:[eE][-+]?\d+)?/, '').trim();
  let unit = /^[A-Za-z%°][A-Za-z0-9%/.°]{0,9}$/.test(tail) ? tail : '';
  // Money is written in front of the number, so it never lands in the tail.
  if (!unit) { const cur = s.match(/^\s*([$£])/); if (cur) unit = cur[1]; }
  return { value: v, unit, label: '', isPct: unit === '%' };
}

/** The object form, `{value, unit, label}`, falling back to every key a model uses. */
function amount(raw: unknown): Amt {
  if (raw === null || raw === undefined || raw === '') return NO_AMT;
  if (typeof raw === 'number' || typeof raw === 'string') return scalarAmt(raw);
  const rec = obj(raw);
  const base = scalarAmt(rec.value ?? rec.amount ?? rec.v ?? rec.qty ?? rec.count);
  const unit = optStr(rec.unit ?? rec.units ?? rec.suffix, 12) || base.unit;
  let { value } = base;
  let isPct = base.isPct || unit === '%';
  const pct = rec.percent ?? rec.pct ?? rec.percentage;
  if (value === null && pct !== undefined) {
    const p = num(pct, 'percent', NaN);
    if (Number.isFinite(p)) { value = p; isPct = true; }
  }
  return {
    value,
    unit: isPct ? '%' : unit,
    label: optStr(rec.label ?? rec.note ?? rec.detail ?? rec.text ?? rec.name, 72),
    isPct,
  };
}

// ── Parse ────────────────────────────────────────────────────────────────────

function parse(raw: unknown): ParseResult<BudgetSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  const t = amount(r.total ?? r.budget ?? r.capacity ?? r.quota ?? r.allowance);
  if (t.value === null) {
    throw new SpecError('"total" is required: the size of the whole budget, as {"value":43.2,"unit":"min"}.');
  }
  if (!(t.value > 0)) {
    throw new SpecError(`"total.value" must be greater than 0 (got ${fmtNum(t.value)}) — it is the ceiling everything else is measured against.`);
  }
  const total = t.value;

  const c = amount(r.consumed ?? r.spent ?? r.used ?? r.burned ?? r.value);
  const rest = amount(r.remaining ?? r.left ?? r.unused ?? r.headroom);
  // One unit for the whole figure: a spend and its ceiling in different units is not a
  // budget, it is two numbers. Whichever amount carried one wins, then a top-level key.
  const unit = optStr(t.unit || c.unit || rest.unit || r.unit, 12);
  // A percentage is a legitimate way to state a spend; converting it costs nothing and
  // saves a round-trip that would only have asked for the same number in minutes.
  const asValue = (a: Amt, field: string): number | null => {
    if (a.value === null) return null;
    if (!a.isPct || unit === '%') return a.value;
    const v = (a.value / 100) * total;
    adjustments.push({ field, note: `given as ${fmtNum(a.value)}% — read as ${fmtNum(v)}${unit ? ` ${unit}` : ''} of the total` });
    return v;
  };

  let consumed = asValue(c, 'consumed');
  if (consumed === null) {
    const left = asValue(rest, 'remaining');
    if (left !== null) {
      consumed = total - left;
      adjustments.push({ field: 'consumed', note: 'not given — derived as total minus "remaining"' });
    }
  }
  if (consumed === null) {
    throw new SpecError('"consumed" is required: how much of the total has been used so far, in the same unit as "total", as {"value":31,"label":"what used it"}.');
  }
  if (consumed < 0) {
    adjustments.push({ field: 'consumed', note: `negative (${fmtNum(consumed)}) — clamped to 0; a budget cannot be un-spent` });
    consumed = 0;
  }
  if (consumed > total) {
    // Drawn as an overspend, never silently clamped to a full bar: "we used all of it"
    // and "we used a third more than we had" are different facts. The width IS clamped
    // at both ends, so say which end, because that is the one part of the picture that
    // is no longer to scale.
    const wanted = ((consumed - total) / total) * BAR_W;
    const how = wanted > MAX_OVER_W
      ? ', clamped in width and torn off because it is more than a fifth of the budget again'
      : wanted < MIN_OVER_W ? ', widened to stay visible because it is a rounding error next to the total' : '';
    adjustments.push({ field: 'consumed', note: `exceeds "total" — drawn as an overspend hanging past the end of the bar${how}` });
  }

  let threshold: BudgetSpec['threshold'] = null;
  const th = amount(r.threshold ?? r.marker ?? r.alertAt ?? r.line);
  if (th.value !== null) {
    let v = asValue(th, 'threshold') as number;
    if (!(v > 0)) {
      adjustments.push({ field: 'threshold', note: `${fmtNum(v)} is not inside the budget — marker dropped` });
    } else {
      if (v > total) {
        adjustments.push({ field: 'threshold', note: `above the total — moved back to the total (${fmtNum(total)})` });
        v = total;
      }
      threshold = { value: v, label: th.label || optStr(r.thresholdLabel, 72) };
    }
  }

  return {
    spec: {
      title: optStr(r.title ?? r.caption ?? r.heading, 90),
      unit,
      total,
      consumed,
      consumedLabel: c.label || optStr(r.consumedLabel ?? r.spentLabel, 72),
      remainingLabel: rest.label || optStr(r.remainingLabel ?? r.leftLabel, 72),
      threshold,
    },
    adjustments,
  };
}

// ── Emit ─────────────────────────────────────────────────────────────────────

/** A round step that lands on numbers a reader recognises: 1, 2, 2.5, 5, 10, ... */
function niceStep(span: number, target: number): number {
  const rawStep = span / Math.max(1, target);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * mag >= rawStep - 1e-9) return m * mag;
  return 10 * mag;
}

type SwatchKind = 'fill' | 'split' | 'warn' | 'pale' | 'hatch';
interface Entry { swatch: SwatchKind; value: string; prose: string; warn: boolean }

function emit(spec: BudgetSpec): string {
  const { title, unit, total, consumed, threshold } = spec;
  const out: string[] = [];
  const bb = new BBox();

  const top = BAR_H / 2, bot = -BAR_H / 2;
  const over = Math.max(0, consumed - total);
  const remaining = Math.max(0, total - consumed);
  const xc = clamp(consumed / total, 0, 1) * BAR_W;
  const xt = threshold ? clamp(threshold.value / total, 0, 1) * BAR_W : null;
  const breached = !!threshold && consumed > threshold.value;
  const pctSpent = (consumed / total) * 100;
  /** Ink for anything that describes the spend: red once the budget or the marker went. */
  const hotInk = over > 0 || breached ? 'figwarn' : 'figs0s';

  /** A value with its unit, written the way the unit wants: 43.2 min, $4,000, 75%. */
  const amt = (v: number) => {
    if (!unit) return fmtNum(v);
    if (/^[$£]/.test(unit)) return `${unit}${fmtNum(v)}`;
    if (/^[%°]/.test(unit)) return `${fmtNum(v)}${unit}`;
    return `${fmtNum(v)} ${unit}`;
  };

  // ── The bar ───────────────────────────────────────────────────────────────
  // Pale for the whole budget, then the spend painted over it from the left, so the
  // fill and the frame can never disagree about where the boundary is. Past the
  // threshold the spend turns warn: that is the marker earning its place.
  out.push(`  \\fill[figs0] ${pt(0, bot)} rectangle ${pt(BAR_W, top)};`);
  if (xc > 0) {
    if (breached && xt !== null) {
      if (xt > 0) out.push(`  \\fill[figs0s] ${pt(0, bot)} rectangle ${pt(xt, top)};`);
      out.push(`  \\fill[figwarn] ${pt(xt, bot)} rectangle ${pt(xc, top)};`);
    } else {
      out.push(`  \\fill[${over > 0 ? 'figwarn' : 'figs0s'}] ${pt(0, bot)} rectangle ${pt(xc, top)};`);
    }
  }
  bb.addRect(BAR_W / 2, 0, BAR_W, BAR_H);

  // ── Overspend ─────────────────────────────────────────────────────────────
  // Hangs past the end of the frame, hatched rather than solid: it is spend with no
  // budget behind it. Width is clamped — an 8x overspend would otherwise be four
  // canvases wide — and a clamped block is torn off on the right so the picture says
  // "this continues" instead of quietly inventing a smaller number.
  let xRight = BAR_W;
  if (over > 0) {
    const wanted = (over / total) * BAR_W;
    const w = clamp(wanted, MIN_OVER_W, MAX_OVER_W);
    const torn = wanted > MAX_OVER_W + 1e-6;
    xRight = BAR_W + w;
    out.push(`  \\fill[figwarn!10!figpaper] ${pt(BAR_W, bot)} rectangle ${pt(xRight, top)};`);
    out.push('  \\begin{scope}');
    out.push(`    \\clip ${pt(BAR_W, bot)} rectangle ${pt(xRight, top)};`);
    for (let s = 0; s <= w + BAR_H + 1e-6; s += 0.17) {
      out.push(`    \\draw[draw=figwarn, line width=0.5pt] ${pt(BAR_W + s, bot)} -- ${pt(BAR_W + s - BAR_H, top)};`);
    }
    out.push('  \\end{scope}');
    out.push(`  \\draw[draw=figwarn, line width=0.6pt] ${pt(BAR_W, bot)} -- ${pt(xRight, bot)};`);
    out.push(`  \\draw[draw=figwarn, line width=0.6pt] ${pt(BAR_W, top)} -- ${pt(xRight, top)};`);
    out.push(torn
      ? `  \\draw[draw=figwarn, line width=0.6pt, decorate, decoration={zigzag, segment length=4pt, amplitude=1.5pt}] ${pt(xRight, bot)} -- ${pt(xRight, top)};`
      : `  \\draw[draw=figwarn, line width=0.6pt] ${pt(xRight, bot)} -- ${pt(xRight, top)};`);
    bb.addRect((BAR_W + xRight) / 2, 0, w + 0.14, BAR_H + 0.1);
  }

  out.push(`  \\draw[frule] ${pt(0, bot)} rectangle ${pt(BAR_W, top)};`);

  // The level itself, drawn past both edges so it can be read against the scale —
  // unless the threshold marker is already standing on it, where two rules half a
  // millimetre apart are a smudge rather than two facts.
  if (xc > 0.03 && xc < BAR_W - 0.03 && (xt === null || Math.abs(xt - xc) > 0.07)) {
    out.push(`  \\draw[draw=${hotInk}, line width=1pt] ${pt(xc, bot - 0.13)} -- ${pt(xc, top + 0.13)};`);
    bb.addRect(xc, 0, 0.08, BAR_H + 0.26);
  }

  // ── The two percentages, inside the bar ───────────────────────────────────
  // Percentages live in the bar and raw values live under it: complementary, so
  // neither row is a repeat of the other.
  //
  // The threshold marker is a vertical rule ACROSS the bar, which makes it an obstacle
  // for everything printed inside one. The first cut of this form centred each
  // percentage in its own segment and drew the marker afterwards, which put a dashed
  // line straight through the middle of "90%" on any spec whose marker landed
  // mid-segment — the exact collision class this module exists to remove. So the bar
  // keeps a list of blocked x-intervals, each label goes in the widest FREE span, and a
  // label with nowhere to sit is not squeezed in: `spentIn`/`leftIn` stay false and the
  // annotation below picks the number up instead.
  const blocked: [number, number][] = xt === null ? [] : [[xt - 0.16, xt + 0.16]];
  /** The widest sub-interval of [l,r] that nothing blocked touches. */
  const freeSpan = (l: number, r: number): [number, number] => {
    let spans: [number, number][] = [[l, r]];
    for (const [b0, b1] of blocked) {
      const next: [number, number][] = [];
      for (const [s0, s1] of spans) {
        if (b1 <= s0 || b0 >= s1) { next.push([s0, s1]); continue; }
        if (b0 > s0) next.push([s0, b0]);
        if (b1 < s1) next.push([b1, s1]);
      }
      spans = next;
    }
    let best: [number, number] = [l, l];
    for (const s of spans) if (s[1] - s[0] > best[1] - best[0]) best = s;
    return best;
  };
  const isFree = (l: number, r: number) => blocked.every(([b0, b1]) => b1 <= l || b0 >= r);

  const spentTx = tex(`${fmtPct(pctSpent)}%`);
  const spentW = textWidth([spentTx], 'small') * 1.06;
  let spentIn = false;
  // Preferred: reversed out of the spend itself. Both fills it can land on (the strong
  // series colour, and figwarn past a breached marker) are dark, so figpaper reads.
  const inFill = freeSpan(0, xc);
  if (inFill[1] - inFill[0] >= spentW + 0.5) {
    const cx = (inFill[0] + inFill[1]) / 2;
    out.push(`  \\node[text=figpaper, font=\\small\\bfseries, inner sep=0pt] at ${pt(cx, 0)} {${spentTx}};`);
    blocked.push([cx - spentW / 2 - 0.18, cx + spentW / 2 + 0.18]);
    spentIn = true;
  } else if (BAR_W - xc >= spentW + 0.5 && isFree(xc + 0.1, xc + 0.3 + spentW)) {
    // Too little spend to write inside, so it sits just right of the level line, still
    // touching it — a "<1%" floated into the middle of the pale would name nothing.
    out.push(`  \\node[text=${hotInk}, font=\\small\\bfseries, inner sep=0pt, anchor=west] at ${pt(xc + 0.2, 0)} {${spentTx}};`);
    blocked.push([xc + 0.1, xc + 0.3 + spentW]);
    spentIn = true;
  }

  let leftIn = false;
  if (remaining > 0) {
    const leftTx = tex(`${fmtPct((remaining / total) * 100)}% left`);
    const leftW = textWidth([leftTx], 'small');
    const span = freeSpan(Math.max(xc, 0) + 0.22, BAR_W - 0.22);
    if (span[1] - span[0] >= leftW + 0.28) {
      out.push(`  \\node[text=figmute, font=\\small, inner sep=0pt] at ${pt((span[0] + span[1]) / 2, 0)} {${leftTx}};`);
      leftIn = true;
    }
  }

  // ── The scale ─────────────────────────────────────────────────────────────
  // Ticks on round numbers, 0 and the total always labelled. Intermediate labels are
  // kept only while they clear their neighbours by 0.24cm — dropping one is better
  // than the two-numbers-on-top-of-each-other that half the old corpus shipped with.
  const yTick = bot - 0.15;
  const yTickText = bot - 0.2;
  const step = niceStep(total, 5);
  const half = (s: string) => textWidth([s], 'scriptsize') / 2;
  const zeroTx = tex('0');
  const totalTx = tex(amt(total));
  const marks: { x: number; s: string }[] = [{ x: 0, s: zeroTx }];
  let lastRight = half(zeroTx);
  const totalLeft = BAR_W - half(totalTx);
  for (let k = 1; k * step < total * 0.999; k++) {
    const v = k * step;
    const x = (v / total) * BAR_W;
    const s = tex(fmtNum(v));
    out.push(`  \\draw[frule] ${pt(x, bot)} -- ${pt(x, yTick)};`);
    if (x - half(s) > lastRight + 0.24 && x + half(s) < totalLeft - 0.24) {
      marks.push({ x, s });
      lastRight = x + half(s);
    }
  }
  marks.push({ x: BAR_W, s: totalTx });
  out.push(`  \\draw[frule] ${pt(0, bot)} -- ${pt(0, yTick)};`);
  out.push(`  \\draw[frule] ${pt(BAR_W, bot)} -- ${pt(BAR_W, yTick)};`);
  for (const m of marks) out.push(`  \\node[flab, anchor=north] at ${pt(m.x, yTickText)} {${m.s}};`);
  bb.add(-half(zeroTx), yTickText - LINE_S).add(BAR_W + half(totalTx), yTick);

  // ── Threshold marker ──────────────────────────────────────────────────────
  // A halo under the dashes, because this line crosses a strong fill on one side and a
  // pale one on the other and has to stay visible on both.
  let yLane = top + 0.16;
  if (threshold && xt !== null) {
    const hot = breached ? 'figwarn' : 'figink';
    out.push(`  \\draw[draw=figpaper, line width=1.8pt] ${pt(xt, bot - 0.05)} -- ${pt(xt, top + 0.05)};`);
    out.push(`  \\draw[draw=${hot}, line width=0.7pt, dash pattern=on 2.4pt off 1.8pt] ${pt(xt, bot - 0.05)} -- ${pt(xt, top + 0.05)};`);
    out.push(`  \\fill[${hot}] ${pt(xt - 0.11, top + 0.24)} -- ${pt(xt + 0.11, top + 0.24)} -- ${pt(xt, top + 0.06)} -- cycle;`);

    const lines = [
      ...(threshold.label ? wrapCapped(threshold.label, 3.6, 2, 'scriptsize') : []),
      // The raw value and its share of the budget — except when the budget is already
      // stated in percent, where the naive version prints the same number twice: "85% (85%)".
      tex(unit === '%' ? amt(threshold.value) : `${amt(threshold.value)} (${fmtPct((threshold.value / total) * 100)}%)`),
    ];
    const w = textWidth(lines, 'scriptsize');
    // Clamped into the bar's span so a marker near either end cannot push its label off
    // the plate; the leader line puts it back on its marker when the clamp moved it.
    const cx = w >= BAR_W ? BAR_W / 2 : clamp(xt, w / 2, BAR_W - w / 2);
    const yText = top + 0.3;
    out.push(`  \\node[flab, ${breached ? 'text=figwarn, ' : ''}anchor=south] at ${pt(cx, yText)} {${body(lines)}};`);
    if (Math.abs(cx - xt) > 0.25) {
      out.push(`  \\draw[fbare] ${pt(cx, yText - 0.02)} -- ${pt(xt, top + 0.25)};`);
    }
    const h = lines.length * LINE_S + 0.06;
    bb.addRect(cx, yText + h / 2, w + 0.2, h);
    yLane = yText + h;
  }

  // ── Title ─────────────────────────────────────────────────────────────────
  if (title) {
    const lines = wrapCapped(title, BAR_W * 0.8, 2);
    const y = yLane + 0.24;
    out.push(`  \\node[ftitle, anchor=south] at ${pt(BAR_W / 2, y)} {${body(lines)}};`);
    bb.addRect(BAR_W / 2, y + (lines.length * LINE_M) / 2, textWidth(lines) * 1.08, lines.length * LINE_M);
  }

  // ── Annotations ───────────────────────────────────────────────────────────
  // The raw amounts, each keyed to the part of the bar it names. Two entries side by
  // side when both fit on one line, stacked rows when they do not — never centred
  // under their own segment, which is how a long label ends up over its neighbour.
  // A percentage the bar could not hold is rescued here — unless the unit IS a percent,
  // where "91% spent (91% of the budget)" is the figure repeating itself.
  const pctFits = spentIn || unit === '%';
  const spent: Entry = {
    swatch: breached ? 'split' : over > 0 ? 'warn' : 'fill',
    value: `${amt(consumed)} spent`,
    prose: spec.consumedLabel + (pctFits ? '' : `${spec.consumedLabel ? ' ' : ''}(${fmtPct(pctSpent)}% of the budget)`),
    warn: false,
  };
  const rest: Entry = over > 0
    ? {
      swatch: 'hatch',
      value: `over by ${amt(over)}`,
      prose: spec.remainingLabel || (unit === '%' ? 'the ceiling was passed' : `${fmtPct(pctSpent)}% of the budget — the ceiling was passed`),
      warn: true,
    }
    : {
      swatch: 'pale',
      value: `${amt(remaining)} left`,
      prose: spec.remainingLabel || (remaining === 0 ? 'the budget is exactly spent'
        : (leftIn || unit === '%' ? '' : `${fmtPct((remaining / total) * 100)}% of the budget`)),
      warn: remaining === 0,
    };

  const swatchAt = (x: number, yc: number, kind: SwatchKind) => {
    const h2 = SWATCH / 2;
    const box = `${pt(x, yc - h2)} rectangle ${pt(x + SWATCH, yc + h2)}`;
    if (kind === 'split') {
      out.push(`  \\fill[figs0s] ${pt(x, yc - h2)} rectangle ${pt(x + SWATCH / 2, yc + h2)};`);
      out.push(`  \\fill[figwarn] ${pt(x + SWATCH / 2, yc - h2)} rectangle ${pt(x + SWATCH, yc + h2)};`);
    } else if (kind === 'hatch') {
      out.push(`  \\fill[figwarn!10!figpaper] ${box};`);
      out.push('  \\begin{scope}');
      out.push(`    \\clip ${box};`);
      for (let s = 0; s <= SWATCH * 2 + 1e-6; s += 0.11) {
        out.push(`    \\draw[draw=figwarn, line width=0.4pt] ${pt(x + s, yc - h2)} -- ${pt(x + s - SWATCH, yc + h2)};`);
      }
      out.push('  \\end{scope}');
    } else {
      out.push(`  \\fill[${kind === 'pale' ? 'figs0' : kind === 'warn' ? 'figwarn' : 'figs0s'}] ${box};`);
    }
    out.push(`  \\draw[draw=${kind === 'pale' ? 'figline' : kind === 'hatch' ? 'figwarn' : 'figs0s'}, line width=0.5pt] ${box};`);
  };

  const layout = (e: Entry, availW: number, wrapProse: boolean) => {
    const vLines = [tex(e.value)];
    const vW = textWidth(vLines, 'scriptsize') * 1.14;   // bold runs wide; over-estimate it
    const textX = SWATCH + 0.16;
    const proseX = textX + vW + 0.22;
    const pLines = e.prose
      ? (wrapProse ? wrapCapped(e.prose, Math.max(2.4, availW - proseX), 2, 'scriptsize') : [tex(e.prose)])
      : [];
    const pW = pLines.length ? textWidth(pLines, 'scriptsize') : 0;
    return {
      vLines, pLines, textX, proseX,
      w: pLines.length ? proseX + pW : textX + vW,
      h: Math.max(1, pLines.length) * LINE_S + 0.06,
    };
  };

  // The prose hangs off the VALUE NODE's own east side rather than off a measured x.
  // Bold text is the one place the kit's metrics under-read, and "31 min spentburned by
  // the 2 Aug failover" is what that costs; letting TikZ measure it cannot be wrong.
  const drawEntry = (x0: number, yTop: number, i: number, e: Entry, L: ReturnType<typeof layout>) => {
    swatchAt(x0, yTop - LINE_S / 2, e.swatch);
    out.push(`  \\node[fnote, text=${e.warn ? 'figwarn' : 'figink'}, font=\\scriptsize\\bfseries, anchor=north west] (${nid('ann', i)}) at ${pt(x0 + L.textX, yTop)} {${body(L.vLines)}};`);
    if (L.pLines.length) {
      out.push(`  \\node[fnote, anchor=north west, xshift=3pt] at (${nid('ann', i)}.north east) {${body(L.pLines)}};`);
    }
    bb.addRect(x0 + L.w / 2, yTop - L.h / 2, L.w + 0.1, L.h);
  };

  const yAnn = yTickText - LINE_S - 0.3;
  const flat1 = layout(spent, BAR_W, false);
  const flat2 = layout(rest, BAR_W, false);
  // 1.2cm of slack on the one-row test, because both widths are estimates and the cost
  // of being wrong is the two annotations printed through each other.
  if (flat1.w + flat2.w + 1.2 <= BAR_W) {
    drawEntry(0, yAnn, 0, spent, flat1);
    drawEntry(BAR_W - flat2.w, yAnn, 1, rest, flat2);
  } else {
    const l1 = layout(spent, BAR_W, true);
    drawEntry(0, yAnn, 0, spent, l1);
    drawEntry(0, yAnn - l1.h - 0.1, 1, rest, layout(rest, BAR_W, true));
  }

  return `% form: budget\n${figure(out, bb.size)}`;
}

export const budgetForm: Form<BudgetSpec> = {
  id: 'budget',
  title: 'Budget — one quantity spent against a total',
  when: 'ONE quantity consumed out of a fixed ceiling: an error budget, disk or memory used of capacity, a rate limit, sprint capacity burned, spend against a monthly cloud budget.',
  notFor: 'several quantities compared with each other (use bar), a whole split into unlike categories (use partition), a value tracked over time (use curve or timeline), or a process that happens to mention a number (that is still flow).',
  shape: `{"title":"...","total":{"value":43.2,"unit":"min"},"consumed":{"value":31,"label":"what used it"},"threshold":{"value":32.4,"label":"what happens at this line"},"remaining":{"label":"what the rest is for"}}
- One quantity only. "total" is the whole budget, "consumed" the part of it already used, both in the same unit.
- "consumed" MAY exceed "total" — send the real number, it is drawn as an overspend past the end of the bar.
- "threshold" is optional: a line inside the budget where something changes (a freeze, an alert). Spend PAST it is drawn in the alert colour, so it is a ceiling to stay under, never a floor.
- Percentages are accepted anywhere a value is, as {"value":75,"unit":"%"}.`,
  example: {
    title: '30-day error budget at 99.9% availability',
    unit: 'min',
    total: 43.2,
    consumed: 31,
    consumedLabel: 'burned by the 2 Aug failover',
    remainingLabel: 'for the rest of the month',
    threshold: { value: 32.4, label: 'release freeze' },
  },
  parse,
  emit,
};
