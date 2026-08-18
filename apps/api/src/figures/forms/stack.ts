// ── stack: layers one on top of another, and what crosses each boundary ──────
//
// The picture a protocol stack, a kernel/user split or a cache hierarchy actually
// wants: full-width bands touching edge to edge, so the reader sees ONE object made
// of layers rather than five unrelated boxes. Drawn as a flow it reads as "physical
// happens, then link happens", which is the opposite of the idea — the layers all
// exist at once, and the only thing that moves is what crosses the boundaries.
//
// Two conventions are load-bearing and both are enforced here rather than trusted:
//  - `layers` is BOTTOM FIRST. A model sends top-first roughly half the time and the
//    data cannot tell you which it meant, so the convention is stated loudly in
//    `shape` and honoured literally: layers[0] is drawn at the bottom, always.
//  - boundary annotations live in a column to the RIGHT of the stack. Put them inside
//    the bands and they collide with the layer's own label, which is exactly the
//    "labels printed on top of each other" failure this module exists to end.
import {
  BBox, body, figure, fillOf, n, nid, pt, textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, clip, labelled, list, obj, optStr,
} from './types.js';

interface Layer { label: string; note: string; }
/** What crosses one boundary. `label` may be '' — that boundary is simply not annotated. */
interface Boundary { label: string; }

export interface StackSpec {
  /** BOTTOM FIRST: layers[0] is drawn at the bottom of the stack. */
  layers: Layer[];
  /** Exactly `layers.length - 1` entries; boundaries[i] sits between layers[i] and layers[i+1]. */
  boundaries: Boundary[];
  /** Optional name for the UPWARD direction, drawn as an arrow up the left edge. */
  axis: string;
}

const MAX_LAYERS = 7;

// Width corrections on the kit's metrics, measured (\sbox + \the\wd) rather than guessed:
// the kit's char widths are dead on for \small regular — 3.264cm actual vs 3.267cm
// predicted — but `ftitle` is BOLD, which runs 15-17% wider, and the kit's scriptsize
// factor is ~8% optimistic on lowercase-heavy text. Uncorrected, the two errors ate the
// whole gutter and printed a layer's note against its label.
const BOLD = 1.18;
const SCRIPT = 1.1;

/**
 * The axis label, wrapped to at most two lines AND guaranteed to fit `maxCm`.
 *
 * The guarantee is the point. `wrap` never breaks inside a word, so a single 44-character
 * token ("increasing-abstraction-distance-from-silicon") comes back as one 6.3cm line
 * whatever budget it is given — and since the arrow is sized to the label, that drew a
 * 5.9cm axis arrow beside a 2.5cm stack, with the stack floating in the middle of its own
 * figure. When a line cannot be broken it has to be cut, so cut it here: clip the source
 * in proportion to the overflow and re-wrap.
 */
function axisLabel(raw: string, maxCm: number): string[] {
  const lines = wrapCapped(raw, maxCm / SCRIPT, 2, 'scriptsize');
  const w = textWidth(lines, 'scriptsize') * SCRIPT;
  if (!lines.length || w <= maxCm + 0.02) return lines;
  const keep = Math.max(6, Math.floor(raw.length * (maxCm / w) * 0.95));
  return keep >= raw.length ? lines : wrapCapped(clip(raw, keep), maxCm / SCRIPT, 2, 'scriptsize');
}

/**
 * A crossing label, from any of the three shapes a model sends it in: `"frames"`,
 * `{label:"frames"}`, or `["frames","MAC addresses"]` when it read "list of what
 * crosses" literally. The list is joined rather than rejected — it is the right
 * content in the wrong container.
 */
function crossLabel(raw: unknown): string {
  if (Array.isArray(raw)) {
    return optStr(raw.map((x) => crossLabel(x)).filter(Boolean).join(', '), 48);
  }
  if (raw && typeof raw === 'object') {
    const rec = obj(raw);
    return optStr(rec.label ?? rec.name ?? rec.text ?? rec.unit ?? rec.pdu, 48);
  }
  return optStr(raw, 48);
}

function parse(raw: unknown): ParseResult<StackSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  // Pre-checked before `list` so the message can name the alternative form: "needs at
  // least 2" tells the model the rule, not what to do instead, and a round-trip that
  // teaches nothing is the expensive kind.
  const rawLayers = r.layers ?? r.levels ?? r.bands ?? r.tiers;
  const given = Array.isArray(rawLayers) ? rawLayers.filter((x) => x !== null && x !== undefined && x !== '') : [];
  if (given.length < 2) {
    throw new SpecError(`"layers" needs 2 to ${MAX_LAYERS} items and got ${given.length}. Send them BOTTOM FIRST`
      + ' (layers[0] = the lowest/hardware layer). One layer is not a stack — use "flow" or "compare" instead.');
  }
  const items = list(given, 'layers', 2, MAX_LAYERS, adjustments);
  if (given.length > MAX_LAYERS) {
    adjustments.push({
      field: 'layers',
      note: 'the list is bottom-first, so the dropped ones were the TOP layers — merge layers if the top is the point',
    });
  }

  const layers: Layer[] = items.map((it) => {
    const { label, rec } = labelled(it, 'layers');
    return { label: clip(label, 52), note: optStr(rec.note ?? rec.detail ?? rec.sub ?? rec.examples, 64) };
  });

  // One fewer boundary than layers, indexed by the layer BELOW it. Over-long lists are
  // trimmed rather than shifted: guessing which end the extra entry belongs to would
  // silently re-label every boundary in the figure.
  const nB = layers.length - 1;
  const boundaries: Boundary[] = Array.from({ length: nB }, () => ({ label: '' }));
  const rawB = r.boundaries ?? r.crossings ?? r.between ?? r.interfaces;
  if (Array.isArray(rawB)) {
    if (rawB.length > nB) {
      adjustments.push({
        field: 'boundaries',
        note: `kept the first ${nB} of ${rawB.length} — ${layers.length} layers have only ${nB} boundaries between them`,
      });
    }
    rawB.slice(0, nB).forEach((b, i) => { boundaries[i] = { label: crossLabel(b) }; });
  }
  // Also accept the crossing hung off the layer it leaves, which is where a model puts
  // it when it thinks of the boundary as a property of the layer.
  items.forEach((it, i) => {
    const rec = obj(it);
    const v = crossLabel(rec.crosses ?? rec.up ?? rec.boundary ?? rec.carries);
    if (!v) return;
    if (i >= nB) {
      adjustments.push({ field: `layers[${i}].crosses`, note: 'dropped — nothing sits above the top layer' });
      return;
    }
    if (!boundaries[i].label) boundaries[i] = { label: v };
  });

  return { spec: { layers, boundaries, axis: optStr(r.axis ?? r.direction ?? r.upward, 48) }, adjustments };
}

function emit(spec: StackSpec): string {
  const { layers, boundaries, axis } = spec;

  // ── Measure before placing ────────────────────────────────────────────────
  // Every band is the same width — that is what makes the set read as one stack
  // instead of a staircase — so the width is the widest label plus the widest note,
  // never a per-band fit.
  //
  // The BOLD/SCRIPT corrections above are measured, not guessed.
  //
  // Equal wrap budgets, which after the two corrections gives the LABEL the wider
  // column of the two: it is the content, the note is the gloss.
  const labels = layers.map((l) => wrapCapped(l.label, 3.4, 2));
  const notes = layers.map((l) => (l.note ? wrapCapped(l.note, 3.4, 2, 'scriptsize') : []));
  // Asked of the WRAPPED notes, not the raw strings: `tex()` drops anything outside
  // Latin-1, so a note of "🚀" is a non-empty string that renders as nothing. Testing the
  // raw value reserved a note column, and shunted every label to the left edge, for text
  // that was never going to be drawn — half a band of white space, per band.
  const anyNote = notes.some((ln) => ln.length);
  const labW = Math.max(...labels.map((ln) => textWidth(ln))) * BOLD;
  const noteW = Math.max(0, ...notes.map((ln) => textWidth(ln, 'scriptsize'))) * SCRIPT;
  const PAD = 0.34;                 // band edge to text
  const MID = anyNote ? 0.62 : 0;   // guaranteed gutter between a label and its note
  // The floor is generous on purpose: two one-word layers sized to their text render a
  // 3cm postage stamp that reads as a mistake next to every other figure on the page.
  const bandW = Math.max(4.2, labW + MID + noteW + 2 * PAD);

  // Band height answers to three things at once: the tallest label, the tallest note,
  // and the boundary annotation — consecutive boundaries are exactly one band apart,
  // so a two-line crossing label in a short band would print into its neighbour.
  const bLines = boundaries.map((b) => (b.label ? wrapCapped(b.label, 2.8, 2, 'scriptsize') : []));
  const contentLines = Math.max(...layers.map((_, i) => Math.max(labels[i].length, notes[i].length)));
  const maxBL = Math.max(0, ...bLines.map((ln) => ln.length));
  const bandH = Math.max(0.82, 0.34 * contentLines + 0.44, 0.34 * maxBL + 0.32);

  const xL = -bandW / 2;
  const xR = bandW / 2;
  const yOf = (i: number) => i * bandH;                       // layer 0 at the BOTTOM
  const yBot = -bandH / 2;
  const yTop = yOf(layers.length - 1) + bandH / 2;

  const out: string[] = [];
  const bb = new BBox();

  // ── Bands ─────────────────────────────────────────────────────────────────
  // Filled with no stroke, then ruled in one pass below: bands share their edges, and
  // letting each one draw its own border paints every internal line twice in two
  // different colours.
  layers.forEach((_, i) => {
    const y = yOf(i);
    out.push(`  \\node[fplain, draw=none, fill=${fillOf(i)}, minimum width=${n(bandW)}cm, `
      + `minimum height=${n(bandH)}cm, inner sep=0pt] (${nid('l', i)}) at ${pt(0, y)} {};`);
    bb.addRect(0, y, bandW, bandH);
    if (anyNote) {
      // Label hard left, note hard right: two aligned columns, so a reader scans layer
      // names down one edge without the notes shunting them around.
      out.push(`  \\node[ftitle, align=left, anchor=west] at ${pt(xL + PAD, y)} {${body(labels[i])}};`);
      if (notes[i].length) {
        out.push(`  \\node[fnote, align=right, anchor=east] at ${pt(xR - PAD, y)} {${body(notes[i])}};`);
      }
    } else {
      // Nothing to sit beside: centring the labels kills the dead half-band.
      out.push(`  \\node[ftitle] at ${pt(0, y)} {${body(labels[i])}};`);
    }
  });

  // ── Rules ─────────────────────────────────────────────────────────────────
  for (let i = 1; i < layers.length; i++) {
    const y = yOf(i) - bandH / 2;
    out.push(`  \\draw[frule] ${pt(xL, y)} -- ${pt(xR, y)};`);
  }
  out.push(`  \\draw[frule] ${pt(xL, yBot)} rectangle ${pt(xR, yTop)};`);

  // ── What crosses each boundary ────────────────────────────────────────────
  // A leader out of the stack edge, then an up/down pair — the crossing goes both ways,
  // which is the whole point of a layer interface — then the name. Grey arrows, ink
  // label: the arrows are punctuation, the name is the content.
  const xLead = xR + 0.36;
  const xUp = xLead + 0.16;
  const xDn = xUp + 0.26;
  const xLab = xDn + 0.22;
  const ah = Math.min(0.3, bandH * 0.32);
  bLines.forEach((ln, i) => {
    if (!ln.length) return;
    const y = yOf(i + 1) - bandH / 2;   // the shared edge between layer i and layer i+1
    out.push(`  \\draw[fbare] ${pt(xR, y)} -- ${pt(xLead, y)};`);
    out.push(`  \\draw[faxis] ${pt(xUp, y - ah)} -- ${pt(xUp, y + ah)};`);
    out.push(`  \\draw[faxis] ${pt(xDn, y + ah)} -- ${pt(xDn, y - ah)};`);
    out.push(`  \\node[fnote, text=figink, anchor=west] at ${pt(xLab, y)} {${body(ln)}};`);
    const halfH = Math.max(ah, 0.17 * ln.length + 0.06);
    bb.add(xLab + textWidth(ln, 'scriptsize') * SCRIPT + 0.1, y + halfH).add(xLead, y - halfH);
  });

  // ── Which way is up ───────────────────────────────────────────────────────
  // Optional, and deliberately outside the stack on the left: it names the axis the
  // bands are ordered along, which is the one thing the bands themselves cannot say.
  // The ARROW is sized to the label rather than the label truncated to the stack: a
  // two-band stack is 2cm tall, and clipping "slower and bigger as you go up the
  // hierarchy" to "slower and bigger ..." to fit that lost the half of the phrase that
  // carried the meaning.
  //
  // But the budget the label is wrapped to must NOT shrink with the stack, or the same
  // beheading comes back on every short stack — an axis is a whole phrase, and two bands
  // give it 1.5cm. So: a fixed floor wide enough for the 48-character cap over two lines,
  // growing to the stack height once the stack is the taller of the two. The arrow then
  // overhangs a short stack by about half a band, which reads as deliberate, instead of
  // by 1.7cm at each end, which read as a misplaced arrow.
  const stackH = layers.length * bandH;
  const axisLines = axis ? axisLabel(axis, Math.max(3.6, stackH - 0.4)) : [];
  if (axisLines.length) {
    const yMid = (yBot + yTop) / 2;
    const xA = xL - 0.4;
    const w = textWidth(axisLines, 'scriptsize') * SCRIPT;
    const half = Math.max(stackH / 2 - 0.12, w / 2 + 0.12);
    out.push(`  \\draw[faxis] ${pt(xA, yMid - half)} -- ${pt(xA, yMid + half)};`);
    // rotate=90 sends the node body in -x from the anchor, so it reads bottom-to-top
    // and grows leftwards — away from the stack, never into it. Its extent in -x is the
    // node's HEIGHT, so a second line pushes it further left and the box has to follow.
    out.push(`  \\node[flab, rotate=90, anchor=south] at ${pt(xA - 0.12, yMid)} {${body(axisLines)}};`);
    bb.add(xA - 0.26 - 0.34 * axisLines.length, yMid - half).add(xA, yMid + half);
  }

  return `% form: stack\n${figure(out, bb.size)}`;
}

export const stackForm: Form<StackSpec> = {
  id: 'stack',
  title: 'Stack — layers one on top of another',
  when: 'things that exist AT THE SAME TIME in a fixed vertical order, where each level rests on the one below: a protocol stack, kernel vs user space, a cache/memory hierarchy, an abstraction ladder — and what crosses each boundary.',
  notFor: 'steps that happen one after another in time (use flow, timeline or sequence), parts of one whole shown side by side (use partition or venn), a hierarchy that branches downward (use tree), or bands whose HEIGHT is a quantity (use bar or budget).',
  shape: `{"layers":[{"label":"Data link","note":"optional 3-6 word detail"}],"boundaries":[{"label":"frames"}],"axis":"optional name for the upward direction"}
- "layers" IS BOTTOM FIRST: layers[0] is DRAWN AT THE BOTTOM (hardware, physical, lowest), the LAST one at the top. 2 to ${MAX_LAYERS} layers.
- "boundaries" has exactly one fewer entry than "layers", same bottom-first order: boundaries[i] names what crosses between layers[i] and layers[i+1]. Use {"label":""} for a boundary with nothing to name.
- Labels 1-3 words. Do not number the layers; the picture shows the order.`,
  example: {
    layers: [
      { label: 'Physical', note: 'copper, fibre, radio' },
      { label: 'Link', note: 'one hop, MAC addresses' },
      { label: 'Internet', note: 'addressing and routing' },
      { label: 'Transport', note: 'ports, retransmit, flow control' },
      { label: 'Application', note: 'HTTP, DNS, TLS' },
    ],
    boundaries: [
      { label: 'bits on the wire' },
      { label: 'IP datagrams' },
      { label: 'TCP segments' },
      { label: 'HTTP messages' },
    ],
    axis: 'further from the wire',
  },
  parse,
  emit,
};
