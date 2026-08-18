// ── flow: ordered stages, with what passes between them ──────────────────────
//
// The reference emitter. Every other form in this directory follows its shape, so
// changes here are a pattern change everywhere: parse → measure → lay out on a grid
// computed from the measurements → emit.
//
// This is also the form the old prompt-only pipeline collapsed onto for everything,
// which is why it is deliberately the *narrow* one: `when` says "the order things
// happen in", and `notFor` names the four cases that used to be drawn as a flow and
// should not be.
import {
  BBox, CANVAS_W, body, figure, fillOf, lineWidth, n, nid, pt, strokeOf, textWidth, wrapCapped,
} from './kit.js';
import { type Adjustment, type Form, type ParseResult, labelled, list, obj, optStr } from './types.js';

interface Step { label: string; note: string; edge: string; }
export interface FlowSpec {
  steps: Step[];
  /** Optional edge from the last step back to the first: a retry, a feedback loop. */
  feedback: string;
}

const MAX_STEPS = 8;

function parse(raw: unknown): ParseResult<FlowSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);
  const items = list(r.steps ?? r.stages ?? r.nodes, 'steps', 2, MAX_STEPS, adjustments);
  const steps = items.map((it, i) => {
    const { label, rec } = labelled(it, 'steps');
    return {
      label,
      note: optStr(rec.note ?? rec.detail ?? rec.sub, 60),
      // The label on the arrow arriving AT this step. The first step has no arrow in,
      // so a model that helpfully labelled it is quietly corrected rather than failed.
      edge: i === 0 ? '' : optStr(rec.edge ?? rec.via ?? rec.transition, 28),
    };
  });
  if (items[0] && optStr(obj(items[0]).edge)) {
    adjustments.push({ field: 'steps[0].edge', note: 'dropped — nothing arrives at the first step' });
  }
  // The feedback label gets the whole bottom channel to itself, so it can be a phrase.
  return { spec: { steps, feedback: optStr(r.feedback ?? r.loop ?? r.loopBack, 56) }, adjustments };
}

function emit(spec: FlowSpec): string {
  const { steps, feedback } = spec;

  // ── Measure before placing ────────────────────────────────────────────────
  // One width for every box, so the row reads as a sequence of equal stages rather
  // than a ransom note. 2.9cm of text per line is the widest that still leaves room
  // for four boxes across the canvas.
  const wrapped = steps.map((s) => wrapCapped(s.label, 2.9, 3));
  const notes = steps.map((s) => (s.note ? wrapCapped(s.note, 3.1, 2, 'scriptsize') : []));
  const boxW = Math.max(2.1, Math.min(4.0, Math.max(...wrapped.map((l) => textWidth(l))) + 0.55));
  const lines = Math.max(...wrapped.map((l) => l.length));
  const boxH = Math.max(0.8, 0.34 * lines + 0.46);

  // The gap has to hold the longest edge label, or the label prints over a box. This
  // is the bookkeeping the model kept getting wrong: it wrote node[above] on vertical
  // arrows and node[right] on horizontal ones, 90 times across the shipped corpus.
  const edgeW = Math.max(0, ...steps.map((s) => lineWidth(s.edge) * 0.8));
  const gapX = Math.max(1.05, edgeW + 0.45);

  // ── Wrap into rows that fit ───────────────────────────────────────────────
  const perRow = Math.max(1, Math.min(steps.length, Math.floor((CANVAS_W + gapX) / (boxW + gapX))));
  const rows: number[][] = [];
  for (let i = 0; i < steps.length; i += perRow) rows.push(steps.map((_, k) => k).slice(i, i + perRow));
  const noteH = notes.some((ln) => ln.length) ? 0.34 * Math.max(...notes.map((ln) => ln.length)) + 0.12 : 0;
  const gapY = Math.max(1.0, noteH + 0.75);

  const out: string[] = [];
  const bb = new BBox();
  const at = (idx: number) => {
    const r = rows.findIndex((row) => row.includes(idx));
    const c = rows[r].indexOf(idx);
    return { x: c * (boxW + gapX), y: -r * (boxH + gapY) };
  };

  // ── Boxes ─────────────────────────────────────────────────────────────────
  steps.forEach((s, i) => {
    const p = at(i);
    // First and last carry their own colour: a reader should see where the sequence
    // starts and ends without reading a word.
    const slot = i === 0 ? 1 : i === steps.length - 1 ? 2 : 0;
    out.push(`  \\node[fbox, fill=${fillOf(slot)}, draw=${strokeOf(slot)}!35!figline, `
      + `minimum width=${n(boxW)}cm, minimum height=${n(boxH)}cm] (${nid('s', i)}) at ${pt(p.x, p.y)} {${body(wrapped[i])}};`);
    bb.addRect(p.x, p.y, boxW, boxH);
    if (notes[i].length) {
      out.push(`  \\node[flab, below=1.5pt of ${nid('s', i)}] {${body(notes[i])}};`);
      bb.addRect(p.x, p.y - boxH / 2 - 0.05 - noteH / 2, boxW + 0.6, noteH);
    }
  });

  // ── Arrows ────────────────────────────────────────────────────────────────
  // Within a row the arrow is horizontal, so its label goes above it. Between rows it
  // is a routed elbow, so the label goes beside the vertical leg. Neither decision is
  // ever left to a language model again.
  steps.forEach((s, i) => {
    if (i === 0) return;
    const prev = at(i - 1), here = at(i);
    const a = nid('s', i - 1), b = nid('s', i);
    if (prev.y === here.y) {
      out.push(`  \\draw[fedge] (${a}) -- ${s.edge ? `node[flab, above=0.5pt] {${wrapCapped(s.edge, 2.6, 2, 'scriptsize').join('\\\\')}} ` : ''}(${b});`);
    } else {
      // Row wrap: down out of the last box, across the gutter, into the first box of
      // the next row. Drawn as an explicit elbow so it never crosses a box.
      const midY = (prev.y - boxH / 2 + here.y + boxH / 2) / 2;
      out.push(`  \\draw[fedge] (${a}.south) -- ${pt(prev.x, midY)} -- ${pt(here.x, midY)}`
        + `${s.edge ? ` node[flab, above=0.5pt, pos=0.5] {${wrapCapped(s.edge, 3.4, 1, 'scriptsize').join('')}}` : ''} -- (${b}.north);`);
    }
  });

  // ── Feedback edge ─────────────────────────────────────────────────────────
  // Routed all the way AROUND the outside — right, down under everything, left, then
  // back up into the first box's west face. The obvious short route (last.south
  // straight across to first.south) drew a line through the notes on a single row and
  // straight through two whole boxes as soon as the steps wrapped onto three rows.
  // There is no cheap test for that; it is just geometry, so the geometry is explicit.
  if (feedback) {
    const cols = Math.max(...rows.map((r) => r.length));
    const last = at(steps.length - 1), first = at(0);
    const xR = (cols - 1) * (boxW + gapX) + boxW / 2 + 0.45;
    const xL = -boxW / 2 - 0.45;
    const yBot = -(rows.length - 1) * (boxH + gapY) - boxH / 2 - noteH - 0.55;
    const label = wrapCapped(feedback, Math.max(3, xR - xL - 1.2), 1, 'scriptsize').join('');
    out.push(`  \\draw[fedgeq] (${nid('s', steps.length - 1)}.east) -- ${pt(xR, last.y)} -- ${pt(xR, yBot)}`
      + ` -- ${pt(xL, yBot)} node[flab, above=1pt, pos=0.5] {${label}}`
      + ` -- ${pt(xL, first.y)} -- (${nid('s', 0)}.west);`);
    bb.add(xR, yBot).add(xL, yBot - 0.34).add(xR, first.y);
  }

  return `% form: flow\n${figure(out, bb.size)}`;
}

export const flowForm: Form<FlowSpec> = {
  id: 'flow',
  title: 'Flow — ordered stages',
  when: 'the ORDER things happen in: a pipeline, a request path, a build, the steps of an algorithm at the level of "what happens next".',
  notFor: 'a quantity (use bar/budget), a position in a space (use quadrant), messages between two parties over time (use sequence), things stacked on top of each other (use stack), or a shape that has no order at all (use compare, matrix or venn).',
  shape: `{"steps":[{"label":"Request","note":"optional 1-line detail","edge":"label on the arrow INTO this step"}],"feedback":"optional label for an arrow from the last step back to the first"}
- 2 to ${MAX_STEPS} steps. "edge" is omitted on the first step. Keep labels under 4 words and "edge" under 3.`,
  example: {
    steps: [
      { label: 'Commit', note: 'git push', edge: '' },
      { label: 'Build', note: 'compile + unit tests', edge: 'webhook' },
      { label: 'Staging', note: 'smoke tests', edge: 'artifact' },
      { label: 'Production', note: 'canary, then full', edge: 'approval' },
    ],
    feedback: 'rollback on error budget breach',
  },
  parse,
  emit,
};
