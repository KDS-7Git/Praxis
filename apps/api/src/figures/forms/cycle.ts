// ── cycle: a loop of stages with no start ────────────────────────────────────
//
// The picture a flowchart cannot make. Drawn as a row of boxes, plan → code →
// build → test → release → monitor reads as a pipeline that happens to have a
// loop-back arrow bolted on, and the reader's eye stops at the rightmost box —
// which is the opposite of the idea. On a ring there is no leftmost box to start
// at, so the shape itself carries the claim: this never ends, and monitoring is
// where the next plan comes from.
//
// The whole layout is one number, the ring radius R. Boxes sit ON the ring, arcs
// run along it through the gaps between them, notes hang radially outside, and the
// loop's name goes in the hole in the middle. R is then GROWN until every rectangle
// the figure will draw is provably disjoint from every other one (`fits`). That is a
// loop of a few dozen cheap iterations, and it is deliberately preferred to an
// analytic radius: an exact formula is easy to write for the worked example and one
// long note away from printing a caption across an arrowhead, whereas the grow-until-
// clean loop is checking the actual rectangles it is about to emit.
import {
  BBox, body, figure, fillOf, n, nid, pt, strokeOf, tex, textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, clip, labelled, list, obj, optStr,
} from './types.js';

interface Stage {
  label: string;
  note: string;
  /** Label for the arrow LEAVING this stage — what it hands to the next one. */
  edge: string;
}
export interface CycleSpec {
  /** Optional name for the loop as a whole, printed in the hole in the middle. */
  center: string;
  stages: Stage[];
}

// Three is the floor because two boxes on a ring read as a pair with a start and an
// end, not as a cycle. Six is the ceiling because the seventh box turns the ring into
// a clock face nobody reads — and a seven-stage "cycle" is nearly always two nested
// loops that should be two figures.
const MIN_STAGES = 3;
const MAX_STAGES = 6;

// Text budgets, in cm. Every box, note and edge label is bounded by these, which is
// what keeps R bounded no matter what the model sends.
const LABEL_W = 2.4, LABEL_LINES = 3;
const NOTE_W = 2.5, NOTE_LINES = 2;
const EDGE_W = 1.95, EDGE_LINES = 2;
const CENTER_W = 3.0, CENTER_LINES = 3;

/** Clear space between a box and its own note, radially. */
const NOTE_GAP = 0.16;
/**
 * The shortest an unlabelled arc may be.
 *
 * Set by looking at the picture, not by arithmetic. At 0.62cm a six-stage ring with no
 * edge labels came out as six boxes joined by dashes — the arrowheads were there and the
 * shafts were not, so the ring read as a hexagon of boxes rather than as motion. These
 * are also the rings with the most slack: nothing else is competing for the canvas, so
 * buying a longer arc costs radius the figure was not using.
 */
const MIN_ARC = 0.95;
/**
 * Clear space between the centre label's corner and the nearest box's inward face.
 *
 * Bigger than the 0.18 two ordinary rectangles get, because the centre is not another
 * item in the ring — it names the whole loop, and it only reads that way if it is
 * floating in a hole. At 0.35 a four-stage ring with a two-line centre put the title 3mm
 * from the boxes at nine and three o'clock, and the three of them read as a ROW of three
 * labels sitting inside a circle, which says the opposite of what the figure means.
 */
const CENTER_CLEAR = 0.55;
/** How far inside the ring an edge label is pulled, clear of the arc it names. */
const EDGE_GAP = 0.2;
/**
 * Line showing past either end of an edge label, along the arc.
 *
 * The first build put the labels in a white knockout ON the arcs. It compiled and it
 * was wrong: the caption ate the middle of a 2.5cm arc and left two 4mm stubs, so the
 * ring came out as a dotted line of words, and a cycle whose circle is not continuous
 * stops looking like a cycle. Labels now sit inside the ring and the arcs are whole.
 */
const STUB = 0.25;

const DEG = Math.PI / 180;

function parse(raw: unknown): ParseResult<CycleSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);
  const src = r.stages ?? r.steps ?? r.phases ?? r.nodes ?? r.items;
  const arr = Array.isArray(src) ? src.filter((x) => x !== null && x !== undefined && x !== '') : [];
  // `list` would throw here too, but its message says only "needs at least 3". A
  // model that sent two stages is not going to invent a third out of nothing, so the
  // message has to name the form that draws what it actually has.
  if (arr.length < MIN_STAGES) {
    throw new SpecError(
      `"stages" needs at least ${MIN_STAGES} entries; got ${arr.length}. Two boxes on a ring still `
      + `read as a start and an end. Send ${MIN_STAGES}-${MAX_STAGES} stages, or use form "flow" `
      + `with a "feedback" label for a short sequence that loops back.`,
    );
  }
  const items = list(arr, 'stages', MIN_STAGES, MAX_STAGES, adjustments);
  const stages = items.map((it, i) => {
    const { label, rec } = labelled(it, 'stages');
    // `tex()` drops everything outside Latin-1, because the figure font has no glyph for
    // it. A label of "実行" survives `labelled` (it is a non-empty string) and comes out
    // of `tex()` as nothing at all, which draws a stage as a blank rounded rectangle with
    // a note pointing at it — a worse figure than no figure. There is nothing to clamp to:
    // the stage's only name is gone, so the model has to send another one.
    if (!tex(label)) {
      throw new SpecError(
        `"stages[${i}].label" is "${label}", which is empty once the characters this figure's font `
        + `cannot set are removed. Send the label in plain ASCII (a romanisation, or the English term).`,
      );
    }
    return {
      label: clip(label, 48),
      note: optStr(rec.note ?? rec.detail ?? rec.sub ?? rec.desc, 44),
      edge: optStr(rec.edge ?? rec.via ?? rec.arrow ?? rec.next ?? rec.transition ?? rec.hands, 28),
    };
  });
  // The centre is optional, so the same loss is a clamp rather than an error — but a
  // silent one is how "the middle of the ring is empty" becomes nobody's bug.
  const center = optStr(r.center ?? r.middle ?? r.loop ?? r.hub ?? r.title, 40);
  if (center && !tex(center)) {
    adjustments.push({ field: 'center', note: 'dropped — nothing left of it in the figure font' });
  }
  return { spec: { center, stages }, adjustments };
}

// ── Geometry ─────────────────────────────────────────────────────────────────

type Kind = 'box' | 'note' | 'edge' | 'center';
/** `own` is the stage a rect belongs to, so a stage's own note is not tested against it. */
interface Rect { x: number; y: number; w: number; h: number; kind: Kind; own: number; }

/**
 * The angular half-width of a box as seen from the centre of the ring, in degrees.
 *
 * The arcs have to start and stop OUTSIDE this wedge or they are drawn underneath the
 * boxes they connect — which is precisely the "arrow through the box" the readability
 * lint keeps flagging in the corpus this module replaces. Measured from the corners,
 * because the widest point of a rectangle seen from off-centre is never its edge.
 */
function halfAngle(cx: number, cy: number, w: number, h: number): number {
  const base = Math.atan2(cy, cx);
  let m = 0;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      let d = Math.atan2(cy + (sy * h) / 2, cx + (sx * w) / 2) - base;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      m = Math.max(m, Math.abs(d));
    }
  }
  return m / DEG;
}

/**
 * Which side of its box a note hangs off, from the box's outward radial direction.
 *
 * Snapped to a whole side rather than followed exactly. Placing the note on the true
 * radius and anchoring it at a corner looks right on paper and is not: for a box in
 * the upper right the note starts a hair above the box's own top edge and reaches back
 * across it, an overlap no amount of extra radius can undo — the first build of this
 * form grew the ring to 14.9cm chasing it. Clearing a whole axis cannot do that.
 */
const sideOf = (ux: number, uy: number): 'north' | 'south' | 'east' | 'west' =>
  (Math.abs(uy) >= Math.abs(ux) ? (uy >= 0 ? 'north' : 'south') : (ux >= 0 ? 'east' : 'west'));

/**
 * Clearance between two rectangles.
 *
 * An edge label sits just inside the ring beside the arc it names, which puts it a few
 * millimetres from the arrowhead at the end of that arc — so it needs more room from a
 * box than two boxes need from each other, or the arrowhead lands under the caption.
 * The centre gets more still, from CENTER_CLEAR, because it is a title and not an item.
 */
const padFor = (a: Kind, b: Kind) => ((a === 'edge') !== (b === 'edge') ? 0.22 : 0.18);

/**
 * Gap between two rectangles: 0 if they intersect.
 *
 * The obvious test — "clear on x OR clear on y by `pad`" — is the one a ring layout
 * must not use. Almost every neighbouring pair here is diagonal, and that test inflates
 * both rectangles on both axes, so it calls two corners that are 3mm apart a collision
 * and the grow loop answers by pushing the ring out another centimetre. This is the
 * real distance, and it bought back 5mm of radius across the board.
 */
const gapBetween = (a: Rect, b: Rect) => Math.hypot(
  Math.max(0, Math.abs(a.x - b.x) - (a.w + b.w) / 2),
  Math.max(0, Math.abs(a.y - b.y) - (a.h + b.h) / 2),
);

function emit(spec: CycleSpec): string {
  const { stages, center } = spec;
  const k = stages.length;

  // ── Measure before placing ────────────────────────────────────────────────
  const labels = stages.map((s) => wrapCapped(s.label, LABEL_W, LABEL_LINES));
  const notes = stages.map((s) => (s.note ? wrapCapped(s.note, NOTE_W, NOTE_LINES, 'scriptsize') : []));
  const edges = stages.map((s) => (s.edge ? wrapCapped(s.edge, EDGE_W, EDGE_LINES, 'scriptsize') : []));
  const centerLines = center ? wrapCapped(center, CENTER_W, CENTER_LINES) : [];

  // One size for every box. Unequal boxes on a ring read as a ranking, and a cycle is
  // the one shape that must not suggest one stage outranks another.
  // The 2.1cm floor is flow's, deliberately: a stage box should be the same object in
  // both forms, so a reader coming from a pipeline figure recognises the ring as the
  // same pipeline bent round.
  const boxW = Math.max(2.1, Math.max(...labels.map((l) => textWidth(l))) + 0.52);
  const boxH = Math.max(0.8, 0.34 * Math.max(...labels.map((l) => l.length)) + 0.46);
  const noteBox = notes.map((l) => (l.length ? { w: textWidth(l, 'scriptsize') + 0.14, h: 0.3 * l.length + 0.14 } : null));
  const edgeBox = edges.map((l) => (l.length ? { w: textWidth(l, 'scriptsize') + 0.22, h: 0.3 * l.length + 0.2 } : null));
  // \bfseries is wider than the metrics, which are taken at \small roman.
  const centerBox = centerLines.length
    ? { w: textWidth(centerLines) * 1.08 + 0.2, h: 0.36 * centerLines.length + 0.14 }
    : null;

  // Stage 0 at twelve o'clock, running clockwise — the direction every reader already
  // expects a cycle to turn.
  const angOf = (i: number) => 90 - (360 * i) / k;

  // ── Place everything, for a candidate radius ──────────────────────────────
  const place = (R: number) => {
    const rects: Rect[] = [];
    const boxes = stages.map((_, i) => {
      const a = angOf(i) * DEG;
      const p = { x: R * Math.cos(a), y: R * Math.sin(a) };
      rects.push({ x: p.x, y: p.y, w: boxW, h: boxH, kind: 'box', own: i });
      return p;
    });

    // Notes hang off the OUTWARD side of their box, so a note is always on the far
    // side of the ring from the centre and can never land inside it on top of an arc.
    const noteAt = stages.map((_, i) => {
      const nb = noteBox[i];
      if (!nb) return null;
      const a = angOf(i) * DEG;
      const side = sideOf(Math.cos(a), Math.sin(a));
      const b = boxes[i];
      // Anchored on the box's own edge, so the whole note sits clear of that edge.
      const at = {
        x: b.x + (side === 'east' ? boxW / 2 + NOTE_GAP : side === 'west' ? -boxW / 2 - NOTE_GAP : 0),
        y: b.y + (side === 'north' ? boxH / 2 + NOTE_GAP : side === 'south' ? -boxH / 2 - NOTE_GAP : 0),
      };
      const anchor = { north: 'south', south: 'north', east: 'west', west: 'east' }[side];
      const rect = {
        x: at.x + (side === 'east' ? nb.w / 2 : side === 'west' ? -nb.w / 2 : 0),
        y: at.y + (side === 'north' ? nb.h / 2 : side === 'south' ? -nb.h / 2 : 0),
        w: nb.w, h: nb.h, kind: 'note' as const, own: i,
      };
      rects.push(rect);
      return { ...at, anchor };
    });

    // One arc per stage, from the trailing corner of this box to the leading corner of
    // the next. A constant 1.6mm of visual breathing room at either end, converted to
    // degrees for whatever R turns out to be.
    const arcs = stages.map((_, i) => {
      const j = (i + 1) % k;
      const pad = 0.16 / R / DEG;
      const a1 = angOf(i) - halfAngle(boxes[i].x, boxes[i].y, boxW, boxH) - pad;
      const a2 = angOf(i) - 360 / k + halfAngle(boxes[j].x, boxes[j].y, boxW, boxH) + pad;
      const mid = (a1 + a2) / 2;
      return {
        a1, a2, mid,
        span: a1 - a2,
        x1: R * Math.cos(a1 * DEG), y1: R * Math.sin(a1 * DEG),
      };
    });

    // The edge label goes just INSIDE the ring, beside the midpoint of the arc it
    // belongs to. Pulled in until all four of its corners clear the circle, because a
    // label parked on the ring at a diagonal pokes back out over the arc — the circle
    // curves away from the label's flat top faster than the eye expects.
    const edgeAt = arcs.map((arc, i) => {
      const eb = edgeBox[i];
      if (!eb) return null;
      const u = { x: Math.cos(arc.mid * DEG), y: Math.sin(arc.mid * DEG) };
      const lim = R - EDGE_GAP;
      let r = lim;
      for (const cx of [-eb.w / 2, eb.w / 2]) {
        for (const cy of [-eb.h / 2, eb.h / 2]) {
          const d = u.x * cx + u.y * cy;
          r = Math.min(r, -d + Math.sqrt(Math.max(0, d * d - (cx * cx + cy * cy) + lim * lim)));
        }
      }
      const at = { x: r * u.x, y: r * u.y };
      rects.push({ x: at.x, y: at.y, w: eb.w, h: eb.h, kind: 'edge', own: -1 });
      return at;
    });
    if (centerBox) rects.push({ x: 0, y: 0, w: centerBox.w, h: centerBox.h, kind: 'center', own: -1 });

    return { R, boxes, noteAt, arcs, edgeAt, rects };
  };

  /** Is this radius big enough that nothing touches anything else? */
  const fits = (L: ReturnType<typeof place>) => {
    for (let i = 0; i < L.rects.length; i++) {
      for (let j = i + 1; j < L.rects.length; j++) {
        const a = L.rects[i], b = L.rects[j];
        // A stage and its own note are placed touching on purpose. Their distance does
        // not depend on R either, so testing that one pair could only ever spin the
        // grow loop forever.
        if (a.own >= 0 && a.own === b.own) continue;
        if (gapBetween(a, b) < padFor(a.kind, b.kind)) return false;
      }
    }
    // An arc has to read as an arrow, and a labelled one has to be long enough that
    // its caption sits beside a stretch of line rather than beside a corner.
    return L.arcs.every((arc, i) => {
      const eb = edgeBox[i];
      const t = { x: -Math.sin(arc.mid * DEG), y: Math.cos(arc.mid * DEG) };
      const along = eb ? Math.abs(t.x) * eb.w + Math.abs(t.y) * eb.h + 2 * STUB : MIN_ARC;
      return arc.span * DEG * L.R >= along;
    });
  };

  // ── Grow the ring until it is clean ───────────────────────────────────────
  // Every distance in the picture is monotonic in R and every rectangle has a fixed
  // size, so this terminates; the guard is belt-and-braces against a future edit
  // breaking that. The seed is the chord that two adjacent boxes need, which lands
  // within a step or two of the answer for ordinary content.
  //
  // The second term is the only constraint `fits` cannot check: the centre label has to
  // stay in the HOLE, and nothing else in the layout would stop it reaching out past a
  // gap in the ring where no box happens to sit. So it is the seed's job, and the seed is
  // the one number the grow loop can never take back — an over-generous one is permanent.
  // `inward` is how far a box reaches back into the hole ALONG ITS OWN RADIUS: half its
  // height at twelve o'clock, half its width at three. The first build used half the
  // widest side in every direction, which made the ring for a long single-word centre a
  // fifth wider than it needed to be, all of it empty.
  const inward = Math.max(...stages.map((_, i) => {
    const a = angOf(i) * DEG;
    const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    return Math.min(c > 1e-6 ? boxW / (2 * c) : Infinity, s > 1e-6 ? boxH / (2 * s) : Infinity);
  }));
  let R = Math.max(
    (Math.max(boxW, boxH) + 0.55) / (2 * Math.sin(Math.PI / k)),
    (centerBox ? Math.hypot(centerBox.w, centerBox.h) / 2 : 0) + inward + CENTER_CLEAR,
  );
  let L = place(R);
  for (let guard = 0; guard < 140 && !fits(L); guard++) {
    R += 0.09;
    L = place(R);
  }

  // ── Emit ──────────────────────────────────────────────────────────────────
  const out: string[] = [];
  const bb = new BBox();

  // Arcs first: a box drawn afterwards covers the last hair of the arc that reaches
  // it, so the join is clean even where the pad rounds the wrong way.
  L.arcs.forEach((arc) => {
    out.push(`  \\draw[fedge] ${pt(arc.x1, arc.y1)} arc[start angle=${n(arc.a1)}, `
      + `end angle=${n(arc.a2)}, radius=${n(L.R)}];`);
  });

  // `align=center` is already in flab, fbox and ftitle, so repeating it changes nothing
  // about the picture. It is written out anyway because `lintTikz` — which audits every
  // stored figure, including these — reads the node's own option list as TEXT and cannot
  // see into the \tikzset. Without it, any multi-line label over 34 characters is reported
  // as "too long to fit its box" forever, and a lint that cries wolf on correct output is
  // how the 390 genuinely broken figures went unnoticed for so long.
  const ALIGN = 'align=center';

  // Placed as its own node rather than with `pos=` on the arc, because the coordinate
  // is already computed — and a computed coordinate is one that can be bound-checked.
  L.edgeAt.forEach((at, i) => {
    if (at) out.push(`  \\node[flab, ${ALIGN}] at ${pt(at.x, at.y)} {${body(edges[i])}};`);
  });

  // One fill for every stage. Flow colours its first and last box to show where the
  // sequence starts and stops; here there is no first and no last, and colouring one
  // box differently would invent one.
  stages.forEach((_, i) => {
    out.push(`  \\node[fbox, fill=${fillOf(0)}, draw=${strokeOf(0)}!35!figline, ${ALIGN}, `
      + `minimum width=${n(boxW)}cm, minimum height=${n(boxH)}cm] (${nid('c', i)}) `
      + `at ${pt(L.boxes[i].x, L.boxes[i].y)} {${body(labels[i])}};`);
  });

  L.noteAt.forEach((na, i) => {
    if (!na) return;
    out.push(`  \\node[flab, ${ALIGN}, anchor=${na.anchor}] at ${pt(na.x, na.y)} {${body(notes[i])}};`);
  });

  if (centerLines.length) out.push(`  \\node[ftitle, ${ALIGN}] at ${pt(0, 0)} {${body(centerLines)}};`);

  // The arcs sweep the whole ring, so the ring itself is part of what was drawn — plus
  // a hair for the arrowheads, which stick out sideways from the path.
  bb.addRect(0, 0, 2 * L.R + 0.24, 2 * L.R + 0.24);
  for (const r of L.rects) bb.addRect(r.x, r.y, r.w, r.h);

  return `% form: cycle\n${figure(out, bb.size)}`;
}

export const cycleForm: Form<CycleSpec> = {
  id: 'cycle',
  title: 'Cycle — a loop of stages with no start',
  when: 'a loop with NO beginning: plan-code-build-test-release-monitor, OODA, an incident review that feeds the next sprint, a control/feedback loop where the last stage is what triggers the first.',
  notFor: 'a sequence that does begin and end, even if it repeats (use flow, which has its own feedback arrow), states you sit in one at a time with conditional transitions (use state), the same loop observed over dates (use timeline), or a back-and-forth between two parties (use sequence).',
  shape: `{"center":"optional name of the loop, shown in the middle","stages":[{"label":"Plan","note":"optional 1-line detail, printed outside the ring","edge":"optional label for the arrow LEAVING this stage"}]}
- ${MIN_STAGES} to ${MAX_STAGES} stages, drawn on a circle and read clockwise.
- No stage is first: the arrow off the last one returns to the first, so pick stages where that is true.
- "label" 1-3 words, "note" under 6 words, "edge" under 3 words.`,
  example: {
    center: 'DevOps',
    stages: [
      { label: 'Plan', note: 'backlog, design docs', edge: 'tickets' },
      { label: 'Code', note: 'feature branch', edge: 'pull request' },
      { label: 'Build', note: 'compile, package image', edge: 'artifact' },
      { label: 'Test', note: 'unit, integration, e2e', edge: 'green build' },
      { label: 'Release', note: 'canary to 5% of traffic', edge: 'signed tag' },
      { label: 'Monitor', note: 'SLO dashboards, alerts', edge: 'incidents' },
    ],
  },
  parse,
  emit,
};
