// ── bar: compared quantities, drawn as lengths ───────────────────────────────
//
// The direct fix for the failure that started this module. Asked for "p99 latency
// with p50/p95/p99 marked", the prompt-only pipeline drew four rounded boxes joined
// by arrows labelled "distribution", "long tail", "right" — a quantity redrawn as a
// flowchart, because a flowchart was the only thing it had been taught. A quantity
// has a LENGTH, and a length is the one encoding a reader compares without decoding
// anything, so here the model only says what was measured and how much of it there
// was; the lengths are arithmetic.
//
// Every coordinate comes from a measurement: the label column is as wide as its
// widest wrapped label, the right gutter is as wide as its widest value label, and
// the bars get exactly what is left over. Nothing is placed relative to anything the
// model wrote, so no two things here can land on top of each other.
//
// No node is named. Every position is computed from those measurements, so nothing
// needs to refer to anything else by name — which is also why no model string ever
// gets near a node name (`nid` exists for the forms that do need names).
import {
  BBox, body, clamp, figure, fillOf, lineWidth, pt, strokeOf, tex, textWidth, wrapCapped,
} from './kit.js';
import { type Adjustment, type Form, type ParseResult, SpecError, labelled, list, num, obj, optStr } from './types.js';

interface Bar { label: string; value: number; note: string; }
export interface BarSpec {
  /** Optional heading — what is being measured, in words. */
  title: string;
  /**
   * "ms", "GB", "req/s". Never inside a value. Printed in mute ink beside every number,
   * or once underneath when it is long enough that repeating it would eat the plot.
   */
  unit: string;
  bars: Bar[];
  /** Optional limit line: an SLO, a budget, a capacity. Bars past it are drawn as breaches. */
  threshold: { value: number; label: string } | null;
}

const MAX_BARS = 10;

// ── Layout constants, in cm ──────────────────────────────────────────────────
const LAB_GAP = 0.30;   // label column to the baseline at x=0
const BAR_H = 0.44;     // every bar the same thickness: only LENGTH carries meaning
const ROW_GAP = 0.30;
const LINE_H = 0.34;    // one line of \small
const NOTE_H = 0.30;    // one line of \scriptsize
const TARGET_W = 13.0;  // leaves margin inside CANVAS_W before fit() has to scale
// A text node is its lines PLUS its own inner sep, top and bottom. Leaving these out of
// the reported box is how a ten-row chart measured 12.38cm, drew 12.46cm, and came back
// from `fit` 0.7% over the canvas it was supposed to have been scaled into.
const PAD_S = 0.11;     // flab/fnote inner ysep=1.5pt, doubled
const PAD_T = 0.14;     // ftitle inner sep=2pt, doubled

/** Decimal places for a value of this size: 240, not 240.00; 0.35, not 0.3. */
const dpOf = (v: number) => { const a = Math.abs(v); return a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : 3; };

/**
 * Print a value the way a reader checks it against the axis, not the way JS prints it.
 *
 * Precision falls off as the number grows, values past five digits get thousands
 * separators because "1240000" is counted rather than read, and a small non-zero never
 * collapses to "0" — a bar labelled 0 that is not zero is the kind of silent lie this
 * module exists to stop.
 */
function fmt(v: number, dp = dpOf(v)): string {
  const a = Math.abs(v);
  let s = v.toFixed(dp);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (v > 0 && Number(s) === 0) s = String(Number(v.toPrecision(2)));
  if (a >= 10000) {
    const [int, frac] = s.split('.');
    s = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? `.${frac}` : '');
  }
  return s;
}

/**
 * Print `v` with enough digits to tell it apart from the other numbers on the plate.
 *
 * The default precision alone printed a bar of 100.4% — drawn red, because it HAD broken
 * the 100% budget — as "100 %", the same string as the limit right next to it. A reader
 * trusts the printed number over the length, so that reads as a bug in the chart rather
 * than as a breach. Digits are only ever added, never taken away, so a 0.0004 keeps the
 * precision it needs to not be a zero.
 */
function fmtApart(v: number, others: number[]): string {
  const base = fmt(v);
  const clash = others.filter((o) => o !== v && fmt(o) === base);
  if (!clash.length) return base;
  for (let dp = dpOf(v) + 1; dp <= 6; dp++) {
    const s = fmt(v, dp);
    if (clash.every((o) => fmt(o, dp) !== s)) return s;
  }
  return base;
}

function parse(raw: unknown): ParseResult<BarSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);
  const items = list(r.bars ?? r.items ?? r.values ?? r.data, 'bars', 2, MAX_BARS, adjustments);

  const bars = items.map((it, i) => {
    // A bare number or string carries no pairing, and guessing which is which is how a
    // chart ends up with its values in the label column. Say so instead.
    if (typeof it !== 'object' || Array.isArray(it)) {
      throw new SpecError(`"bars[${i}]" must be an object with a "label" and a numeric "value", `
        + 'e.g. {"label":"app tier","value":140}.');
    }
    const { label, rec } = labelled(it, 'bars');
    const value = num(rec.value ?? rec.amount ?? rec.count ?? rec.n, `bars[${i}].value`);
    // Undrawable, and not silently fixable: a length has no direction here, and flipping
    // the sign would state the opposite of the data.
    if (value < 0) {
      throw new SpecError(`"bars[${i}].value" is ${value}; a bar length cannot be negative. `
        + 'Send a non-negative number and put the direction in the label or note '
        + '(e.g. label "p99 regression", value 30), or choose a different form for signed change.');
    }
    return { label, value, note: optStr(rec.note ?? rec.detail ?? rec.why, 64) };
  });

  // ── Threshold ─────────────────────────────────────────────────────────────
  // Accepts {"value":200,"label":"SLO"} and a bare 200. A threshold that cannot be
  // placed is dropped, never fatal: the comparison is still worth drawing without it.
  let threshold: BarSpec['threshold'] = null;
  const thrRaw = r.threshold ?? r.limit ?? r.target ?? r.slo ?? r.budget;
  if (thrRaw !== undefined && thrRaw !== null && thrRaw !== '') {
    const trec = typeof thrRaw === 'object' ? obj(thrRaw) : {};
    const tv = num(typeof thrRaw === 'object' ? (trec.value ?? trec.at ?? trec.amount) : thrRaw,
      'threshold.value', Number.NaN);
    if (!Number.isFinite(tv)) {
      adjustments.push({ field: 'threshold', note: 'dropped — no numeric "value"' });
    } else if (tv < 0) {
      adjustments.push({ field: 'threshold.value', note: `dropped — ${tv} is negative and has no place on a length scale` });
    } else {
      threshold = { value: tv, label: optStr(trec.label ?? trec.name ?? trec.title, 26) };
    }
  }

  if (!threshold && bars.every((b) => b.value === 0)) {
    adjustments.push({ field: 'bars', note: 'every value is 0 — drawn as zero-length stubs, which compares nothing; send the real numbers or a threshold to scale against' });
  }
  // Not a change to the data, but the caller should know the picture is carrying less
  // than the numbers do: on a linear scale a 1000x spread leaves every small bar a stub,
  // and only the printed values remain readable.
  const nonZero = bars.map((b) => b.value).filter((v) => v > 0);
  if (nonZero.length > 1 && Math.max(...nonZero) / Math.min(...nonZero) > 150) {
    adjustments.push({
      field: 'bars',
      note: `largest value is ${Math.round(Math.max(...nonZero) / Math.min(...nonZero))}x the smallest — the small bars draw as stubs and only their printed values compare; consider splitting the figure or picking values of one order of magnitude`,
    });
  }

  return {
    spec: {
      title: optStr(r.title ?? r.caption ?? r.heading, 70),
      // Long enough for the units that are actually written out ("bytes/replica",
      // "connections"); past that the truncation is the honest signal, because a unit
      // longer than this is a sentence and belongs in the title.
      unit: optStr(r.unit ?? r.units ?? r.suffix, 16),
      bars,
      threshold,
    },
    adjustments,
  };
}

function emit(spec: BarSpec): string {
  const { bars, unit, title, threshold } = spec;

  // ── Measure before placing ────────────────────────────────────────────────
  // Three columns — labels, plot, value gutter — and the two text columns are measured
  // first. Sizing the plot first and hoping the labels fit is exactly how a category
  // name ends up hanging off the left edge of the plate.
  const maxLabLines = bars.length > 6 ? 2 : 3;
  const labels = bars.map((b) => wrapCapped(b.label, 3.4, maxLabLines));
  const labW = clamp(textWidth(labels.flat()), 0.8, 3.5);

  // Every number on the plate is formatted against every other one, so two different
  // quantities never print as the same string. The value label is then measured as plain
  // text; the emitted version puts the unit in mute ink so the eye lands on the number,
  // which no width function would see.
  const allVals = [...bars.map((b) => b.value), ...(threshold ? [threshold.value] : [])];
  const valNum = bars.map((b) => fmtApart(b.value, allVals));

  // A unit is only worth repeating on every row while it is short. "bytes/replica" beside
  // a 13-digit number took 4.5cm of a 11cm plate — the bars got what was left, which was
  // 2.2cm of chart and 8cm of text. So the decision is measured, not fixed: a unit that is
  // itself what is eating the plot gets stated once, underneath, and the rows keep only
  // the numbers.
  const numW = Math.max(...valNum.map(lineWidth));
  const unitW = unit ? lineWidth(` ${unit}`) : 0;
  const room = TARGET_W - labW - LAB_GAP;
  const unitInline = !!unit && (unitW <= 0.5 || numW + unitW + 0.30 <= 0.38 * room);
  const valPlain = valNum.map((s) => (unitInline ? `${s} ${unit}` : s));
  const valTex = valNum.map((s) => tex(s) + (unitInline ? `\\,\\textcolor{figmute}{${tex(unit)}}` : ''));
  const gutter = Math.max(...valPlain.map(lineWidth)) + 0.30;

  // ── The scale ─────────────────────────────────────────────────────────────
  // Bars scale to the largest value, or to the threshold when the threshold is larger —
  // a limit drawn off the edge of the plot is worse than no limit at all. The extra 8%
  // in that case keeps the line clear of the right edge instead of flush against it.
  const maxVal = Math.max(...bars.map((b) => b.value));
  let scaleMax = maxVal;
  if (threshold && threshold.value >= maxVal) scaleMax = threshold.value * 1.08;
  const empty = !(scaleMax > 0); // every value zero, nothing to scale against
  if (empty) scaleMax = 1;

  // The plot never gets more room than its content can use: three bars stretched over
  // 10cm read as a ribbon, and an all-zero chart with a 10cm empty plot is 10cm of
  // nothing with a title floating over it.
  const plotMax = empty ? 2.2 : clamp(4.2 + bars.length * 1.1, 4.2, 9.6);
  const plotW = clamp(Math.min(plotMax, TARGET_W - labW - LAB_GAP - gutter), 2.2, 9.6);
  const xRight = plotW + gutter;

  // ── Rows ──────────────────────────────────────────────────────────────────
  // A row is as tall as the taller of its bar and its wrapped label, plus its note.
  // Computed per row rather than from a global maximum, so one three-line label does
  // not pad out nine single-line rows.
  const notes = bars.map((b) => (b.note ? wrapCapped(b.note, plotW + gutter - 0.2, 1, 'scriptsize') : []));
  let y = 0;
  const rows = bars.map((_, i) => {
    const headH = Math.max(BAR_H, labels[i].length * LINE_H);
    const noteH = notes[i].length ? notes[i].length * NOTE_H + 0.04 : 0;
    const row = { top: y, cy: y - headH / 2, noteTop: y - headH };
    y -= headH + noteH + ROW_GAP;
    return row;
  });
  const yTop = 0.18;
  const yBot = y + ROW_GAP - 0.18;
  // The footer line, when the unit did not go inline. Below everything, so it cannot
  // collide with a row's note however long that note is.
  const footer = unitInline || !unit ? [] : wrapCapped(`all values in ${unit}`, room, 1, 'scriptsize');

  const out: string[] = [];
  const bb = new BBox();
  bb.add(-LAB_GAP - labW, yTop).add(xRight, yBot);

  // ── Baseline ──────────────────────────────────────────────────────────────
  // The common origin every bar starts from. Without it, bars of very different
  // lengths read as free-floating strips rather than as one scale.
  out.push(`  \\draw[frule] ${pt(0, yTop)} -- ${pt(0, yBot)};`);

  // ── Bars ──────────────────────────────────────────────────────────────────
  const breached = bars.map((b) => !!threshold && b.value > threshold.value + 1e-9);
  bars.forEach((b, i) => {
    const { cy } = rows[i];
    const exact = plotW * (b.value / scaleMax);
    // Zero, or a rounding error away from it, still gets a mark: a row with nothing in
    // it reads as missing data, and "0" is data. A too-short bar is filled with its own
    // stroke colour, because a 1mm pale rectangle with a hairline border is invisible —
    // except at exactly zero, which stays hollow so it does not look like a small
    // measurement that happens to round down.
    const stub = exact < 0.08;
    const len = Math.max(exact, b.value === 0 ? 0.12 : 0.1);
    const stroke = breached[i] ? 'figwarn' : strokeOf(0);
    const fill = b.value === 0 ? 'figpaper' : stub ? stroke : breached[i] ? 'figwarn!14!figpaper' : fillOf(0);
    out.push(`  \\draw[draw=${stroke}, fill=${fill}, line width=0.5pt] `
      + `${pt(0, cy - BAR_H / 2)} rectangle ${pt(len, cy + BAR_H / 2)};`);
    bb.addRect(len / 2, cy, len, BAR_H);
  });

  // ── Threshold line ────────────────────────────────────────────────────────
  // Drawn after the bars so it stays visible where it crosses one, and before the
  // labels, which knock it out with a paper fill where they overlap.
  let bandY = yTop;
  if (threshold) {
    const tx = plotW * (threshold.value / scaleMax);
    out.push(`  \\draw[draw=figwarn, dash pattern=on 3pt off 2pt, line width=0.6pt] `
      + `${pt(tx, yTop)} -- ${pt(tx, yBot)};`);
    const tval = fmtApart(threshold.value, allVals);
    const plain = `${threshold.label ? `${threshold.label} ` : ''}${tval}${unitInline ? ` ${unit}` : ''}`;
    const label = (threshold.label ? `${tex(threshold.label)} ` : '') + tex(tval)
      + (unitInline ? `\\,${tex(unit)}` : '');
    const tw = lineWidth(plain) * 0.8; // scriptsize
    // Centred on its own line, except where centring would push it off the plate — then
    // it hangs from the line instead, which still reads as belonging to it.
    let anchor = 'south'; let ax = tx; let x0 = tx - tw / 2;
    if (tx + tw / 2 > xRight) { anchor = 'south east'; ax = tx + 0.06; x0 = ax - tw; }
    else if (tx - tw / 2 < -LAB_GAP) { anchor = 'south west'; ax = tx - 0.06; x0 = ax; }
    out.push(`  \\node[flab, text=figwarn, anchor=${anchor}] at ${pt(ax, yTop + 0.04)} {${label}};`);
    // The band this label claims is its line PLUS the node's own inner sep, top and
    // bottom. Counting only the line under-reported the top of the figure by ~1mm, which
    // is both a bbox that lies and a title sitting on the label's ascenders.
    bb.add(x0, yTop).add(x0 + tw, yTop + 0.04 + NOTE_H + PAD_S);
    bandY = yTop + 0.04 + NOTE_H + PAD_S;
  }

  // ── Labels, values, notes ─────────────────────────────────────────────────
  bars.forEach((b, i) => {
    const { cy, noteTop } = rows[i];
    const w = textWidth(labels[i]) + PAD_S;
    out.push(`  \\node[flab, text=figink, font=\\small, align=right, anchor=east] `
      + `at ${pt(-LAB_GAP, cy)} {${body(labels[i])}};`);
    bb.addRect(-LAB_GAP - w / 2, cy, w, labels[i].length * LINE_H + PAD_S);

    // The value sits at the end of its own bar, so a reader never has to track across
    // the figure to pair a number with a length. `fill=figpaper` is what lets it cross
    // the threshold line without either of them becoming unreadable.
    const len = Math.max(plotW * (bars[i].value / scaleMax), 0.1);
    const vw = lineWidth(valPlain[i]) + PAD_S;
    out.push(`  \\node[flab, font=\\small, text=${breached[i] ? 'figwarn' : 'figink'}, `
      + `anchor=west, fill=figpaper, inner sep=1.5pt] at ${pt(len + 0.12, cy)} {${valTex[i]}};`);
    bb.addRect(len + 0.12 + vw / 2, cy, vw, LINE_H + PAD_S);

    // The note gets the same knockout: a long one runs the width of the plot, and the
    // threshold line printed straight through the middle of a sentence is exactly the
    // "arrow drawn through the label" defect this module was built to end.
    if (notes[i].length) {
      const nw = textWidth(notes[i], 'scriptsize') + PAD_S;
      const nh = notes[i].length * NOTE_H + PAD_S;
      out.push(`  \\node[fnote, fill=figpaper, inner sep=1.5pt${breached[i] ? ', text=figwarn' : ''}, anchor=north west] `
        + `at ${pt(0.04, noteTop)} {${body(notes[i])}};`);
      bb.addRect(0.04 + nw / 2, noteTop - nh / 2, nw, nh);
    }
  });

  // ── Unit footer ───────────────────────────────────────────────────────────
  // Only reached when the unit was too wide to sit beside every value. Left-aligned
  // under the plot's origin, so it reads as a note on the scale rather than on a bar.
  if (footer.length) {
    const fw = textWidth(footer, 'scriptsize') + PAD_S;
    out.push(`  \\node[fnote, anchor=north west] at ${pt(0, yBot - 0.04)} {${body(footer)}};`);
    bb.addRect(fw / 2, yBot - 0.04 - (NOTE_H + PAD_S) / 2, fw, NOTE_H + PAD_S);
  }

  // ── Title ─────────────────────────────────────────────────────────────────
  // Centred over the whole plate, above whatever band the threshold label claimed.
  if (title) {
    const lines = wrapCapped(title, Math.max(4, labW + LAB_GAP + xRight - 0.4), 2);
    const w = textWidth(lines);
    const cx = (-LAB_GAP - labW + xRight) / 2;
    const h = lines.length * LINE_H + PAD_T;
    out.push(`  \\node[ftitle, anchor=south] at ${pt(cx, bandY + 0.10)} {${body(lines)}};`);
    bb.addRect(cx, bandY + 0.10 + h / 2, w, h);
  }

  return `% form: bar\n${figure(out, bb.size)}`;
}

export const barForm: Form<BarSpec> = {
  id: 'bar',
  title: 'Bar chart — compared quantities',
  when: 'HOW MUCH of one measured quantity, across a handful of named things: latency per tier, memory per container, cost per region, attempts per algorithm — especially against a limit.',
  notFor: 'shares of one whole (use partition or budget), one quantity changing over time (use curve or timeline), the order things happen in (use flow), two options compared in words rather than numbers (use compare), or a single number with nothing to compare it to.',
  shape: `{"title":"optional heading","unit":"ms","bars":[{"label":"app tier","value":140,"note":"optional short reason"}],"threshold":{"value":200,"label":"SLO"}}
- 2 to ${MAX_BARS} bars. Every "value" is a non-negative number in the SAME unit; the unit goes in "unit" once, never inside a value.
- "threshold" is optional — an SLO, budget or capacity line. Bars past it are drawn as breaches, so use "note" to say why that one is over.
- Keep "label" to 3 words, "note" to about 6.`,
  example: {
    title: 'p99 latency by hop, checkout API',
    unit: 'ms',
    bars: [
      { label: 'edge cache', value: 12, note: '' },
      { label: 'API gateway', value: 34, note: '' },
      { label: 'auth service', value: 61, note: 'JWT verify plus a Redis lookup' },
      { label: 'app tier', value: 240, note: 'connection pool exhausted above 200 rps' },
      { label: 'primary DB', value: 95, note: '' },
    ],
    threshold: { value: 200, label: 'SLO' },
  },
  parse,
  emit,
};
