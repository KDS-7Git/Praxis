// ── Auditing the figures that already shipped ────────────────────────────────
//
// `lintTikz` only ever ran at generation time, so nothing has ever looked at the
// figures already sitting in content/tracks/*.json. When something finally did, half
// of them were broken — and not subtly:
//
//   · 390 of 787 fail the readability lint outright (labels printed over each other,
//     arrows drawn through boxes, nodes pinned onto other nodes);
//   · the ones that PASS are mostly the blandest, because the lint rewards the
//     four-boxes-in-a-row template and has nothing to say about a figure that is
//     simply the wrong picture. "Error Budget Visualization" is three boxes reading
//     Error Budget -> defines -> Risk Management -> ensures -> Service Availability.
//     It lints clean. It tells the reader nothing about a budget.
//
// So this file checks three separate things, because they fail independently:
//   valid   — does LaTeX accept it at all (optional, it forks a compile per figure)
//   legible — does it survive lintTikz
//   apt     — does the picture's SHAPE match what its caption promises
//
// The third is the one nothing had ever measured, and it is the one the reader
// notices. It is a heuristic and it says so: it reports a SUSPICION with the evidence
// that raised it, for a human or a repair pass to judge.
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintTikz } from '../ai/diagrams.js';
import { renderFigure } from './render.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TRACKS = join(HERE, '../../../..', 'content', 'tracks');

export interface StoredFigure {
  track: string;
  domain: string;
  lesson: string;
  lessonTitle: string;
  caption: string;
  /** The heading the figure sits under, for grounding a redraw. */
  heading: string;
  /** The prose the figure illustrates: the section's paragraphs before it, up to ~1400 chars. */
  lead: string;
  tikz: string;
  /** Byte offsets of the fence body within the lesson body, so a repair can splice. */
  at: { start: number; end: number };
}

export interface FigureVerdict {
  fig: StoredFigure;
  lint: string | null;
  compiles?: boolean;
  compileError?: string;
  /** Heuristic shape diagnosis: why this looks like the wrong picture. '' when it looks fine. */
  suspicion: string;
  /** The form it probably should have been. '' when we have no opinion. */
  suggest: string;
  /** True when the figure has real defects — lint, compile, or a strong shape suspicion. */
  broken: boolean;
}

const FENCE = /```tikz\s*\n([\s\S]*?)```/g;
const CAPTION = /\*\*Figure\s*(?:\d+\s*)?[—:-]\s*(.+?)\*\*/gi;

/** How much prose a redraw is given about a figure. Enough to be specific, short enough for a 7B. */
const LEAD_BUDGET = 1400;

/**
 * The prose a figure illustrates: its own section, read outward from the figure.
 *
 * Reading BOTH ways is the point. The obvious version — "the paragraph before the fence" —
 * is empty for 399 of the 787 stored figures, because a figure placed directly under its
 * heading has nothing before it and all of its explanation after it. It also picks up the
 * sentence that merely *introduces* the picture rather than the one carrying the facts that
 * belong in it, which is how a redraw ends up drawing plausible boxes with invented labels.
 *
 * Scoped to the section so a figure never inherits the previous topic, and code fences are
 * dropped: a listing is not a description of a picture, and it would eat the whole budget.
 */
export function sectionProse(body: string, figStart: number, figEnd: number): string {
  const heads = [...body.matchAll(/^#{2,4}[ \t]+.+$/gm)];
  const openAt = heads.filter((h) => h.index! < figStart).pop();
  const from = openAt ? openAt.index! + openAt[0].length : 0;
  const to = heads.find((h) => h.index! > figEnd)?.index ?? body.length;

  const clean = (s: string) => s
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !/^[#`>|]/.test(p) && !/^\*\*Figure\b/i.test(p));

  const above = clean(body.slice(from, figStart));
  const belowParas = clean(body.slice(figEnd, to));

  // Nearest-first from above, then top up from below — the paragraph touching the figure is
  // the one most likely to name what is in it, whichever side it sits on.
  const kept: string[] = [];
  let budget = LEAD_BUDGET;
  for (let i = above.length - 1; i >= 0 && budget > 0; i--) { kept.unshift(above[i]); budget -= above[i].length; }
  for (const p of belowParas) { if (budget <= 0) break; kept.push(p); budget -= p.length; }
  return kept.join(' ').replace(/\s+/g, ' ').trim().slice(0, LEAD_BUDGET);
}

/** Every ```tikz fence in every track, with the context a redraw would need. */
export async function readCorpus(dir = TRACKS): Promise<StoredFigure[]> {
  const out: StoredFigure[] = [];
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.json')).sort()) {
    const track = JSON.parse(await readFile(join(dir, file), 'utf8'));
    for (const lesson of track.lessons ?? []) {
      const body: string = lesson.body ?? '';
      for (const m of body.matchAll(FENCE)) {
        const before = body.slice(0, m.index!);
        const caps = [...before.matchAll(CAPTION)];
        // The heading this figure lives under, and the last real paragraph before it —
        // together they are what a redraw needs in order to be ABOUT something.
        const heads = [...before.matchAll(/^#{2,4}[ \t]+(.+)$/gm)];
        const lead = sectionProse(body, m.index!, m.index! + m[0].length);
        out.push({
          track: track.slug,
          domain: track.domain ?? '',
          lesson: lesson.slug,
          lessonTitle: lesson.title,
          caption: caps.length ? caps[caps.length - 1][1].trim() : '',
          heading: heads.length ? heads[heads.length - 1][1].trim() : '',
          lead,
          tikz: m[1].trim(),
          at: { start: m.index! + m[0].indexOf('\n') + 1, end: m.index! + m[0].lastIndexOf('```') },
        });
      }
    }
  }
  return out;
}

// ── Shape diagnosis ──────────────────────────────────────────────────────────
// Each rule is "the caption promises X, the drawing is plainly not X". They fire on
// the caption and the lesson title together, because a figure captioned "Overview"
// inside a lesson called "TCP handshake" is still a handshake.
const PROMISES: { re: RegExp; form: string; want: (t: string) => boolean; why: string }[] = [
  // The `want` predicates are deliberately generous: a false positive costs a needless
  // redraw of a legacy figure that was already fine, and there is no way to be exact about
  // hand-written TikZ. They are "is there any sign at all that this was attempted".
  {
    re: /\b(map|quadrant|landscape|matrix of|spectrum|positioning)\b/i, form: 'quadrant',
    want: (t) => /\baxis\b|->\s*\(0,|\(0,0\)\s*--|\bfaxis\b|\bxlabel\b/.test(t),
    why: 'the caption promises a MAP or a position in a space, but the drawing has no axes',
  },
  // Before `curve`, deliberately. "Error Budget Visualization" matches both, and it is a
  // budget that happens to be visualised, not a distribution — first match wins, so the
  // more specific noun has to be tested first.
  {
    re: /\b(budget|utili[sz]ation|capacity|consumed|remaining|quota|headroom)\b/i, form: 'budget',
    want: (t) => /\bfill\b.*rectangle|\brectangle\b/.test(t),
    why: 'the caption promises an amount SPENT against a total, but nothing is drawn to scale',
  },
  {
    re: /\b(visuali[sz]ation|distribution|curve|percentile|growth|scal(?:ing|es)|complexity|throughput|latency over|histogram|trend)\b/i,
    form: 'curve',
    want: (t) => /\bplot\b|\bplot coordinates\b|\bsin\b|\bcos\b|\bdomain=/.test(t),
    why: 'the caption promises a plotted QUANTITY, but nothing is plotted',
  },
  {
    re: /\b(timeline|over time|evolution|history|chronolog|phases)\b/i, form: 'timeline',
    want: (t) => /,\s*0\)\s*--\s*\(/.test(t) || /\bfore(?:ach)\b|\bfaxis\b|\baxis\b/.test(t),
    why: 'the caption promises a TIMELINE, but there is no time axis',
  },
  {
    re: /\b(handshake|exchange|round.?trip|request.?(?:and.?)?response|protocol flow|negotiation|three.?way)\b/i,
    form: 'sequence',
    want: (t) => (t.match(/\\draw/g) ?? []).length >= 3 && /below|yshift|\(\d,\s*-/.test(t),
    why: 'the caption promises MESSAGES BETWEEN two parties, which needs one row per message',
  },
  {
    re: /\b(layers?|layered|stack(?:ed)?|osi|tiers of)\b/i, form: 'stack',
    want: (t) => /\bbelow=/.test(t) || /\brectangle\b/.test(t),
    why: 'the caption promises LAYERS, but nothing is stacked',
  },
  // An explicit "A vs B" is a comparison, and there is no arrangement of arrows that makes a
  // flowchart into one — so this never passes. Caught in the wild: "Continuous Delivery vs
  // Continuous Deployment" had been redrawn as a six-stage pipeline, which is not a contrast
  // between two things, it is one of them. Redrawing a figure that was already fine costs one
  // model call; leaving a comparison drawn as a flow costs the reader the whole point.
  // Figures the emitters produce carry a `% form:` header and never reach here.
  {
    re: /\b(vs\.?|versus|difference between)\b/i, form: 'compare',
    want: () => false,
    why: 'the caption contrasts two named things, which needs two panels judged on the same criteria',
  },
  {
    re: /\b(compare|comparison|trade.?offs?)\b/i, form: 'compare',
    want: (t) => (t.match(/\\node/g) ?? []).length >= 4,
    why: 'the caption promises a COMPARISON, which needs two panels side by side',
  },
  {
    re: /\b(wall|silo|barrier|divide|separation|hand.?off|throw(?:n)? over)\b/i, form: 'partition',
    want: (t) => /\bfill\b|\bpattern\b|\bdouble\b/.test(t),
    why: 'the caption promises a BARRIER between two sides, but no barrier is drawn',
  },
  {
    re: /\b(header|packet|datagram|frame format|segment format|wire format|field layout)\b/i, form: 'packet',
    want: (t) => /\bfore(?:ach)\b|\brectangle\b/.test(t),
    why: 'the caption promises a WIRE FORMAT, which needs fields drawn to their real widths',
  },
];

/** Node texts, roughly — enough to spot a node captioned with the figure's own title. */
const nodeTexts = (t: string) => [...t.matchAll(/\\node\b[^;{]*\{([^{}]+)\}/g)].map((m) => m[1].trim());

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Did an emitter draw this?
 *
 * Everything in `src/figures/forms` tags its output with a form comment, and that tag is what
 * separates "TikZ some model wrote" from "TikZ our code computed". The distinction matters
 * because every heuristic in this file — the shape rules below AND `lintTikz` — is a
 * pattern-match written against hand-authored flowcharts, and computed geometry breaks all of
 * them in ways that are correct:
 *
 *   state   a self-loop is what a state machine IS; the lint calls it "an arrow back to itself"
 *   bar     a note under a bar is free-standing text, not an over-long label inside a box
 *   budget  `at (ann0.north)` is a computed anchor, not a node pinned onto another node
 *   curve   the caption line under a plot is, again, not a label that overflowed its box
 *
 * Left unchecked this is an infinite loop, not a cosmetic wart: `figures:redraw` asks what is
 * broken, redraws it, and is told the same figures are broken. Emitter output is guarded
 * instead by an actual compile (`--compile`) and by the unit tests.
 */
const isEmitted = (tikz: string) => /^%\s*form:\s*[a-z]+/.test(tikz);

export function diagnose(fig: StoredFigure): { suspicion: string; suggest: string; strong: boolean } {
  const t = fig.tikz;
  if (isEmitted(t)) return { suspicion: '', suggest: '', strong: false };

  const subject = `${fig.caption} ${fig.lessonTitle}`;
  const reasons: string[] = [];
  let suggest = '';
  let strong = false;

  // A node whose text IS the caption. That is a title card, not a picture — and it is
  // usually attached to nothing, which is how "The Wall of Confusion" shipped as a box
  // floating under two other boxes with the wall nowhere in sight.
  const cap = norm(fig.caption);
  if (cap.length > 6) {
    const title = nodeTexts(t).find((x) => norm(x) === cap || (norm(x).length > 8 && cap.includes(norm(x)) && norm(x).split(' ').length >= 3));
    if (title) { reasons.push(`a node just repeats the caption ("${title}") — a title card, not a drawing`); strong = true; }
  }

  // The template: every node a plain box, every edge a straight arrow, nothing else on
  // the canvas. Not wrong by itself — but it is what EVERY figure collapsed into, so it
  // is the signal that the form was never chosen.
  const nodes = (t.match(/\\node/g) ?? []).length;
  const plain = !/\b(circle|ellipse|cylinder|diamond|trapezium|regular polygon|arc|plot|grid|pattern|fill=)\b/.test(t)
    && !/\bfore(?:ach)\b/.test(t);
  const onlyStraight = !/\bbend\b|\bcontrols\b|\bout=/.test(t);
  const boxy = plain && onlyStraight && nodes > 0 && nodes <= 6;

  for (const p of PROMISES) {
    if (!p.re.test(subject)) continue;
    if (p.want(t)) continue;
    reasons.push(p.why);
    suggest ||= p.form;
    strong = true;
    break;
  }

  if (!reasons.length && boxy) {
    reasons.push('plain boxes and straight arrows only — the default template, whatever the subject was');
  }
  return { suspicion: reasons.join('; '), suggest, strong };
}

export interface AuditOptions {
  /** Also fork a LaTeX compile per figure. Slow (seconds each) but the only truth about validity. */
  compile?: boolean;
  /** Restrict to one track slug. */
  track?: string;
  dir?: string;
}

export async function auditCorpus(opts: AuditOptions = {}): Promise<FigureVerdict[]> {
  const figs = (await readCorpus(opts.dir)).filter((f) => !opts.track || f.track === opts.track);
  const out: FigureVerdict[] = [];
  for (const fig of figs) {
    // See isEmitted: the lint is a freehand-TikZ check and reports false positives on
    // computed geometry, which would put the redraw tool in a loop.
    const lint = isEmitted(fig.tikz) ? null : lintTikz(fig.tikz);
    const { suspicion, suggest, strong } = diagnose(fig);
    const v: FigureVerdict = { fig, lint, suspicion, suggest, broken: Boolean(lint) || strong };
    if (opts.compile) {
      const r = await renderFigure({ kind: 'tikz', source: fig.tikz });
      v.compiles = r.ok;
      if (!r.ok) { v.compileError = r.error; v.broken = true; }
    }
    out.push(v);
  }
  return out;
}

// ── CLI ──────────────────────────────────────────────────────────────────────
// tsx src/figures/audit.ts [--compile] [--track devops-cloud] [--json out.json]
async function main() {
  const argv = process.argv.slice(2);
  const flag = (name: string) => argv.includes(`--${name}`);
  const val = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

  const verdicts = await auditCorpus({ compile: flag('compile'), track: val('track') });
  const n = verdicts.length;
  const lintBad = verdicts.filter((v) => v.lint).length;
  const shapeBad = verdicts.filter((v) => v.suspicion).length;
  const compileBad = verdicts.filter((v) => v.compiles === false).length;
  const broken = verdicts.filter((v) => v.broken).length;

  const pc = (k: number) => `${k} (${n ? Math.round((100 * k) / n) : 0}%)`;
  console.log(`\n${n} stored figures\n`);
  if (flag('compile')) console.log(`  will not compile      ${pc(compileBad)}`);
  console.log(`  fail the lint         ${pc(lintBad)}`);
  console.log(`  wrong shape (suspect) ${pc(shapeBad)}`);
  console.log(`  ---------------------------------`);
  console.log(`  need redrawing        ${pc(broken)}\n`);

  const byTrack = new Map<string, { n: number; bad: number }>();
  for (const v of verdicts) {
    const e = byTrack.get(v.fig.track) ?? { n: 0, bad: 0 };
    e.n++; if (v.broken) e.bad++;
    byTrack.set(v.fig.track, e);
  }
  console.log('worst tracks:');
  for (const [track, e] of [...byTrack].sort((a, b) => b[1].bad / b[1].n - a[1].bad / a[1].n).slice(0, 10)) {
    console.log(`  ${String(Math.round((100 * e.bad) / e.n)).padStart(3)}%  ${String(e.bad).padStart(3)}/${String(e.n).padEnd(3)}  ${track}`);
  }

  const suggested = new Map<string, number>();
  for (const v of verdicts) if (v.suggest) suggested.set(v.suggest, (suggested.get(v.suggest) ?? 0) + 1);
  if (suggested.size) {
    console.log('\nshapes these should have been:');
    for (const [form, k] of [...suggested].sort((a, b) => b[1] - a[1])) console.log(`  ${String(k).padStart(4)}  ${form}`);
  }

  const jsonAt = val('json');
  if (jsonAt) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(jsonAt, JSON.stringify(verdicts, null, 2));
    console.log(`\nfull report -> ${jsonAt}`);
  } else {
    console.log('\nexamples:');
    for (const v of verdicts.filter((x) => x.broken).slice(0, 12)) {
      console.log(`  [${v.fig.track}] ${v.fig.caption || '(no caption)'}\n      ${v.lint ? `lint: ${v.lint.replace(/\s+/g, ' ').slice(0, 110)}` : `shape: ${v.suspicion.slice(0, 110)}`}`);
    }
  }
}

if (process.argv[1] && /audit\.[tj]s$/.test(process.argv[1])) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
