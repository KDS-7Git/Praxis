// ── AI-authored figures ──────────────────────────────────────────────────────
// One generator, three callers: Studio content generation (a new article is born
// with figures), the reader's "add a diagram" button, and the bulk backfill over
// content/tracks/*.json.
//
// ── What changed, and why ────────────────────────────────────────────────────
// This module used to hand a local 7B model a page of TikZ rules and ask it to draw.
// It could not, and the failure was not random — it was a collapse onto ONE picture.
// Measured before the rewrite, on the shipped corpus and on fresh generations:
//
//   · 8 of 8 fresh figures copied the same rounded-box-and-arrow template, whatever
//     was asked for. "A latency distribution with p50/p95/p99 marked" came back as
//     four boxes reading Latency -> p50 -> p95 -> p99, arrows labelled
//     "distribution", "long tail", "right". A "DevOps culture map" (two named axes!)
//     came back as four boxes. An error budget came back as four boxes.
//   · 390 of 787 stored figures (50%) fail this file's own readability lint — labels
//     printed over each other, arrows drawn through boxes, nodes pinned onto nodes.
//   · Only 3 of 8 first attempts survived lint at all, so nearly every figure cost a
//     repair round. That is the "it always fails the first time" everyone noticed.
//
// The rules were not too weak — they were the cause. Every layout rule pushed toward
// boxes and arrows, and one of them ("every node must be connected to another by an
// arrow") made a plot, a timeline, a legend and a quadrant literally illegal.
//
// So the job is split at the seam where each side is competent. The model chooses a
// FORM and fills in small JSON — semantics, which it is good at. Code owns every
// coordinate — geometry, which it is not. See src/figures/forms/: 18 forms, each a
// deterministic emitter that cannot draw two boxes on top of each other because it
// computes where they go.
//
// The freehand path survives as the `custom` form, for the picture no form fits. It
// keeps the old rules and `lintTikz`, and it is a last resort, not the default.
import { renderFigure } from '../figures/render.js';
import {
  FORM_IDS, SpecError, draw, formBrief, formMenu, getForm,
} from '../figures/forms/index.js';
import { generate } from './provider.js';

/** The libraries the figure sandbox preloads. Mirrors TIKZ_LIBS in figures/render.ts. */
const ALLOWED_LIBS = 'arrows.meta, positioning, calc, shapes.geometric, patterns, decorations.pathreplacing,'
  + ' fit, backgrounds, matrix, chains, shapes.misc, shapes.symbols, decorations.pathmorphing,'
  + ' decorations.markings, plotmarks, intersections';

export interface DiagramPlan {
  /** Short figure caption, shown as the paragraph introducing it. */
  caption: string;
  /** What the picture must actually show — the drawing brief, not the caption. */
  concept: string;
  /** Verbatim prefix of the markdown heading this figure belongs under, or ''. */
  anchor: string;
  /** Which form the picture takes. '' means "decide while drawing". */
  form?: string;
}

export interface Diagram extends DiagramPlan {
  /** A bare tikzpicture environment, already proven to compile. */
  tikz: string;
  /** Compiles-clean SVG URL, so a caller can show it without a second render. */
  url: string;
  /** True when the first attempt failed and the repair pass rescued it. */
  repaired: boolean;
  /** The form actually drawn. Recorded so the corpus can be audited by form later. */
  form: string;
}

// ── The freehand rules (form: custom) ────────────────────────────────────────
// Kept verbatim in spirit, minus the rule that made every non-flowchart illegal.
// This path is now reached only when no form fits, so its job is no longer to
// produce the house style — it is to produce something valid at all.
const RULES = `HARD REQUIREMENTS for the TikZ you write:
- Output ONLY a single \\begin{tikzpicture}[...] ... \\end{tikzpicture}. Nothing before or after it.
- NO \\documentclass, NO \\usepackage, NO \\usetikzlibrary, NO \\begin{document}. The harness supplies all of that.
- These TikZ libraries are already loaded and are the ONLY ones available: ${ALLOWED_LIBS}.
- Never use \\input, \\include, \\includegraphics, \\write, \\csname, \\catcode, or \\immediate.
- Keep it under about 40 lines and inside roughly a 14cm x 10cm area so it is readable on a phone.
- Escape text properly: _ and % and & and # must be written \\_ \\% \\& \\# inside node text.
- Use \\\\ for line breaks inside a node only when that node has align=center (or align=left).
- CRITICAL: you may only write (name) in a path if that exact name was declared earlier by a
  \\node[...] (name) {...}; or \\coordinate (name);. Inventing a name you never declared is the
  single most common way these figures fail. Declare every node first, then draw the arrows.

LAYOUT RULES — these decide whether the picture is READABLE, and they are not optional.
A figure that compiles but overlaps itself is worse than no figure, so:
- Give every labelled box a minimum width and align=center, or it will be smaller than its own
  text and collide with its neighbour.
- PLACE NODES WITH THE positioning LIBRARY, never by pinning one node onto another:
  RIGHT: \\node[box, right=of a] (b) {Server};
  FORBIDDEN: \\node[box] (b) at (a.east) {Server};   <- centres b ON a's edge; they overlap by half
  FORBIDDEN: \\node[box] (b) at (a) {Server};        <- draws b directly on top of a
  Absolute \\node ... at (x,y) is fine for a grid you compute yourself (an array of cells, a plot,
  an axis); keep centres at least 2.4cm apart horizontally and 1.0cm apart vertically.
- CONNECT NODES BY NAME AND LET TikZ CLIP THE LINE: \\draw[->] (a) -- (b);
  Do NOT write anchors like (a.east) -- (b.west) yourself. If a is ABOVE b, an east-to-west
  arrow travels sideways and crosses the picture diagonally.
- NEVER put two arrows on the SAME path between the same pair of nodes — their labels print on
  top of each other. Give each message its own row instead.
- Do not connect two nodes that have another node sitting BETWEEN them: the line crosses that box
  and its label lands inside it. Step along the chain, or bend around with to[bend left=25].
- Put an arrow's label BESIDE the arrow, never along it: a horizontal arrow takes node[above]{…}
  or node[below]{…}; a vertical arrow takes node[right]{…} or node[left]{…}.
- Write < and > as maths: $<$ and $>$. Bare < and > in node text are typeset as ¡ and ¿.
- Text longer than ~18 characters needs text width=2.6cm (or more) plus align=center.`;

/** A worked example is worth more than another paragraph of rules to a small local model. */
const GOOD_EXAMPLE = `Here is a CORRECT figure — a style block, named nodes placed with the
positioning library, arrows drawn between names:

\\begin{tikzpicture}[>=Stealth, node distance=1.2cm and 2.8cm, font=\\small,
  box/.style={draw, rounded corners=2pt, minimum width=2.3cm, minimum height=0.85cm,
              align=center, inner sep=4pt, fill=gray!8}]
  \\node[box] (req) {Request};
  \\node[box, right=of req] (cache) {Cache};
  \\node[box, right=of cache] (db) {Database};
  \\node[box, below=of cache] (resp) {Response};
  \\draw[->] (req) -- node[above]{lookup} (cache);
  \\draw[->] (cache) -- node[above]{miss} (db);
  \\draw[->] (db) to[bend right=18] node[below]{row} (resp);
  \\draw[->] (cache) -- node[right]{hit} (resp);
\\end{tikzpicture}`;

/** Ask for a small JSON plan first: which pictures are worth drawing, and in which form. */
export async function planDiagrams(
  lesson: { title: string; body: string; trackTitle?: string; domain?: string },
  count: number,
  existing: string[] = [],
): Promise<DiagramPlan[]> {
  const headings = [...lesson.body.matchAll(/^#{2,4}\s+(.+)$/gm)].map((m) => m[1].trim()).slice(0, 14);
  const avoid = existing.length
    ? `\nThis lesson ALREADY has these figures — propose genuinely different ones, do not restate them:\n`
      + existing.map((c) => `- ${c}`).join('\n')
    : '';
  const raw = await generate(
    `You are a technical illustrator for a programming curriculum. You choose which ideas in a`
    + ` lesson are best understood as a picture, and WHICH SHAPE of picture each one needs.`
    + ` Domain: ${lesson.domain ?? 'computer science'}.`,
    `Lesson: "${lesson.title}"${lesson.trackTitle ? ` (track: ${lesson.trackTitle})` : ''}\n`
    + (headings.length ? `Its sections:\n${headings.map((h) => `- ${h}`).join('\n')}\n` : '')
    + `\nExcerpt:\n${lesson.body.slice(0, 2600)}\n`
    + avoid
    + `\nPropose the ${count} MOST useful diagrams for this lesson — the ones that carry an idea the`
    + ` prose has to work hard to describe.\n\n`
    + `These are the shapes of picture available. Pick the one that MATCHES the idea; do not default`
    + ` to "flow" — a quantity is not a flow, a position in a space is not a flow, and a protocol`
    + ` exchange is not a flow:\n${formMenu()}\n\n`
    + `For each figure give:\n`
    + `- "caption": short, no "Figure" prefix\n`
    + `- "form": one id from the list above\n`
    + `- "concept": exactly what the picture shows — the things in it, their labels, what is compared\n`
    + `- "anchor": the exact text of the section heading it belongs under (or "" for the top)\n`
    + `JSON: {"figures":[{"caption":"...","form":"...","concept":"...","anchor":"..."}]}`,
    { json: true, maxTokens: 1600, temperature: 0.4 },
  );
  let parsed: { figures?: DiagramPlan[] };
  try { parsed = JSON.parse(raw); } catch { throw new Error('diagram planning returned invalid JSON'); }
  const figs = Array.isArray(parsed.figures) ? parsed.figures : [];
  return figs
    .filter((f) => f && typeof f.caption === 'string' && typeof f.concept === 'string' && f.concept.trim().length > 12)
    .slice(0, count)
    .map((f) => ({
      caption: f.caption.trim().slice(0, 160),
      concept: f.concept.trim().slice(0, 600),
      anchor: typeof f.anchor === 'string' ? f.anchor.trim().slice(0, 160) : '',
      form: normaliseForm(f.form),
    }));
}

/** A form id we recognise, or '' — never a hallucinated one. */
function normaliseForm(raw: unknown): string {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'custom') return 'custom';
  return FORM_IDS.find((id) => id === s) ?? '';
}

/**
 * Choose a form for a concept when the planner did not, or when its first choice failed.
 *
 * One cheap call with the menu and nothing else — the planner is doing three jobs at once
 * and drops this field often enough to matter, and picking badly here is the difference
 * between a picture and four boxes in a row.
 */
async function pickForm(plan: DiagramPlan, exclude: string[] = []): Promise<string> {
  const menu = formMenu();
  try {
    const raw = await generate(
      'You choose the SHAPE of an explanatory diagram. You answer with JSON only.',
      `The figure is captioned "${plan.caption}" and must show:\n${plan.concept.slice(0, 500)}\n\n`
      + `Available shapes:\n${menu}\n\n`
      + (exclude.length ? `Do NOT choose: ${exclude.join(', ')} (already tried and it did not fit).\n` : '')
      + `Which one fits? Answer with its id, or "custom" if genuinely none of them do.\n`
      + `JSON: {"form":"..."}`,
      { json: true, maxTokens: 120, temperature: 0.1 },
    );
    const id = normaliseForm((JSON.parse(raw) as { form?: unknown }).form);
    if (id && !exclude.includes(id)) return id;
  } catch { /* fall through */ }
  return exclude.includes('flow') ? 'custom' : 'flow';
}

/** Strip fences/preamble a model wraps around JSON or a picture despite being told not to. */
export function cleanTikz(text: string): string {
  let s = String(text ?? '').trim();
  const fence = s.match(/```(?:tikz|latex|tex)?\s*\n([\s\S]*?)```/i);
  if (fence) s = fence[1];
  const pic = s.match(/\\begin\{tikzpicture\}[\s\S]*\\end\{tikzpicture\}/);
  if (pic) s = pic[0];
  return s.trim();
}

/** Pull the JSON object out of a reply, tolerating a fence or a sentence around it. */
function cleanJson(text: string): string {
  let s = String(text ?? '').trim();
  const fence = s.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  return first >= 0 && last > first ? s.slice(first, last + 1) : s;
}

// ── Readability lint (form: custom only) ─────────────────────────────────────
/**
 * Catch what a compile cannot: a picture that builds perfectly and is still unreadable.
 *
 * `renderFigure` only answers "is this valid LaTeX". It has nothing to say about two boxes drawn
 * on top of each other, or three arrows sharing one line with their labels printed into a smudge —
 * and those were the actual defects in generated figures, not syntax errors. Every rule below was
 * written against a real failing specimen, and each returns the sentence handed to the repair pass,
 * so the model is told which line to fix rather than being asked to try again.
 *
 * Now scoped to the freehand path. It is also what `figures/audit.ts` runs over the stored corpus,
 * which is how we know half of it is broken.
 *
 * Deliberately conservative: rules that cannot be decided statically return nothing. A false
 * positive costs a real figure (we drop it after the repair budget), which is worse than letting
 * the compiler have the last word.
 */
export function lintTikz(source: string): string | null {
  const declared = new Set<string>();
  for (const m of source.matchAll(/\\(?:node|coordinate)\b[^;]*?\(\s*([A-Za-z][\w\- ]*?)\s*\)/g)) declared.add(m[1].trim());

  // ── Placement: pinning a node onto another node's anchor ───────────────────
  // `\node (b) at (a.east) {…}` centres b ON that point, so b overlaps a by half its own width.
  // A chain of these (`at (a1.east)`, `at (a2.east)`, …) is how a ten-cell array renders as one
  // illegible smear. This is the single most damaging thing a model does here, and it always
  // compiles cleanly, so nothing downstream would ever have caught it.
  const pinned = source.match(/\\node\b[^;]*?\bat\s*\(\s*([A-Za-z][\w\-]*)\s*(?:\.\s*[\w ]+)?\s*\)/);
  if (pinned && declared.has(pinned[1])) {
    return `You placed a node with "at (${pinned[1]}${/\./.test(pinned[0]) ? '.<anchor>' : ''})", which centres it on `
      + `"${pinned[1]}" so the two boxes overlap. Place it with the positioning library instead — `
      + `right=of ${pinned[1]} or below=of ${pinned[1]} — and set node distance in the tikzpicture options.`;
  }

  // Two nodes given the SAME `at (…)` argument sit exactly on top of each other. Models reach
  // for this when several things belong "in" one container — three chained entries all placed at
  // ($(b.west)!0.5!(b.east)$) — and the result is one blob with the last label winning. Compared
  // as normalised text because the expression, not its geometry, is what was duplicated.
  //
  // Coordinates containing a macro are exempt: `at (0.65*\i,0.35)` inside two \foreach loops is
  // the same TEXT but a different point on every iteration, and it is also how the house style
  // overdraws a row of cells to recolour them. Flagging that rejected some of the best figures
  // in the curriculum, which is the exact failure this lint exists to avoid causing.
  const placements = new Map<string, number>();
  for (const m of source.matchAll(/\\node\b[^;]*?\bat\s*(\([^;]*?\))\s*\{/g)) {
    const at = m[1].replace(/\s+/g, '');
    if (/\\[A-Za-z]/.test(at)) continue;
    const n = (placements.get(at) ?? 0) + 1;
    placements.set(at, n);
    if (n > 1) {
      return `Two or more nodes are placed at exactly the same point "${at}", so they are drawn on top `
        + `of each other. Give each one its own position — chain them with right=of / below=of, or space `
        + `their coordinates apart by at least 2.4cm horizontally.`;
    }
  }

  // `below of=x` is the pre-2010 syntax. It ignores `node distance` as set for the positioning
  // library and places nodes centre-to-centre, so boxes with any height overlap. The modern
  // `below=of x` is what the rest of the prompt asks for, and mixing the two silently is how a
  // figure ends up half-spaced and half-stacked.
  const legacy = source.match(/\b(above|below|left|right)\s+of\s*=/);
  if (legacy) {
    return `You used the obsolete "${legacy[1]} of=" syntax, which positions centre-to-centre and makes `
      + `boxes overlap. Write "${legacy[1]}=of <node>" instead (note the equals sign before "of").`;
  }

  // ── Text that cannot fit the box it is in ──────────────────────────────────
  // A node with no minimum width is sized to its content, but a long string still overruns the
  // shape when the author fixed a width elsewhere; either way, unwrapped long text is the
  // "everything overlaps" symptom at the label level.
  for (const m of source.matchAll(/\\node\b([^;{]*)\{([^{}]{34,})\}/g)) {
    const opts = m[1];
    if (!/text width|align\s*=/.test(opts)) {
      return `The node text "${m[2].slice(0, 40).trim()}…" is too long to fit its box. Add `
        + `text width=2.8cm and align=center to that node, or shorten the label.`;
    }
  }

  // `<` and `>` are not comparison signs in LaTeX text mode — the default font maps them to the
  // inverted marks ¡ and ¿, so a label reading "> target" is typeset as "¿ target". It compiles,
  // which is exactly why nothing downstream ever noticed; the reader just sees a wrong glyph.
  // Only NODE TEXT is typeset, so only node text is checked. A `<` inside a pgf expression
  // (`\ifthenelse(\i>0 …)`, a `.style={}` block) is arithmetic and must be left alone.
  for (const m of source.matchAll(/\bnode\b[^;{]*\{([^{}]*)\}/g)) {
    const text = m[1];
    if (!/[<>]/.test(text)) continue;
    if (/\\i\b|\\x\b|&&|\|\||ifthenelse|\\the\b/.test(text)) continue;   // pgf maths, not prose
    if (/\$[^$]*[<>]/.test(text)) continue;                              // already in maths mode
    return `The node text "${text.slice(0, 40)}" uses a bare < or >, which LaTeX prints as the inverted `
      + `marks ¡ and ¿ in text mode. Write them as maths — $<$ and $>$ — or use the words "less than" `
      + `and "greater than".`;
  }

  // `\foreach` builds names at expansion time, so anything below that counts references or
  // duplicate edges would be guessing. The rules above are still exact, which is why they run first.
  if (/\\foreach/.test(source)) return null;

  // ── Edges: undeclared targets, self-loops, and doubled-up arrows ───────────
  const KEYWORDS = /^(?:current|page|bounding|north|south|east|west|center|left|right|above|below|origin)$/i;
  const edges = new Map<string, number>();
  // Labels anchored at the same node on the same side. Two arrows fanning OUT of one box with
  // node[right] on both put their labels at the same offset from the same origin, so they print
  // over each other — "Hash Function" written twice as one smear. Different endpoints do not
  // help: the label sits near the source, not the target.
  const labelSpots = new Set<string>();
  for (const path of source.matchAll(/\\(?:draw|path|arrow)\b([^;]*);/g)) {
    const pathBody = path[1];
    const ends: string[] = [];
    for (const ref of pathBody.matchAll(/\(\s*([A-Za-z][\w\-]*?)\s*(?:\.[\w ]+)?\s*\)/g)) {
      const name = ref[1].trim();
      if (KEYWORDS.test(name)) continue;
      if (!declared.has(name)) {
        return `You wrote (${name}) in a path, but no \\node or \\coordinate named "${name}" is declared.`
          + ` Declared names are: ${[...declared].join(', ') || '(none)'}.`;
      }
      ends.push(name);
    }
    if (ends.length >= 2) {
      const [a, b] = [ends[0], ends[ends.length - 1]];
      if (a === b) return `You drew an arrow from "${a}" back to itself. Connect two different nodes.`;
      // Two paths between the same pair only avoid each other if they take DIFFERENT arcs, so
      // the arc itself is part of the identity. Checking merely "is it bent" was not enough:
      // the model dutifully bent both, wrote `to[bend left=20]` twice, and the two labels landed
      // on the same spot again — a rule that accepts its own broken fix is worse than no rule.
      //
      // The side has to be canonicalised against traversal order, because (a)->(b) bend left and
      // (b)->(a) bend right are the SAME arc walked in opposite directions.
      const pair = [a, b].sort();
      const bend = pathBody.match(/\bbend\s+(left|right)\s*(?:=\s*(\d+))?/);
      const free = /\bout\s*=|\bcontrols\b/.test(pathBody);
      let arc = 'straight';
      if (free) arc = 'free' + (edges.size + 1);          // hand-steered: assume the author meant it
      else if (bend) {
        const side = (a === pair[0]) ? bend[1] : (bend[1] === 'left' ? 'right' : 'left');
        arc = `${side}${bend[2] ?? '30'}`;
      }
      const key = `${pair.join('->')}|${arc}`;
      const count = (edges.get(key) ?? 0) + 1;
      edges.set(key, count);
      if (count > 1) {
        return `You drew ${count} arrows between "${a}" and "${b}" along the SAME path (${arc === 'straight'
          ? 'both straight' : `both bent ${arc.replace(/(\d+)/, ' $1')}`}), so their labels print on top of `
          + `each other and become an unreadable smudge. Each one needs its OWN arc — use a different `
          + `direction AND a different angle (to[bend left=25] for one, to[bend right=25] for the next) — `
          + `or give each message its own pair of nodes at its own height.`;
      }
      // ── Two labels pinned to the same corner of the same node ────────────
      const lab = pathBody.match(/\bnode\b\s*\[([^\]]*)\]\s*\{([^{}]*)\}/);
      if (lab) {
        const side = (lab[1].match(/\b(above|below|left|right)\b/) ?? [, 'midway'])[1];
        const text = lab[2].replace(/\s+/g, ' ').trim().toLowerCase();
        if (text && labelSpots.has(`${a}|t|${text}`)) {
          return `Two arrows leave "${a}" carrying the SAME label "${lab[2].trim()}". Both labels are drawn `
            + `near "${a}", so they land on top of each other and print as one smear. If the two arrows mean `
            + `the same thing, say it once: label only one of them, or drop the repeated word.`;
        }
        if (labelSpots.has(`${a}|s|${side}`)) {
          return `Two labelled arrows leave "${a}" with the label on the same side ([${side}]), so both `
            + `labels are drawn at the same place and overlap into one smear. Put them on opposite sides `
            + `of "${a}", or route one arrow the other way so its label has its own space.`;
        }
        if (text) labelSpots.add(`${a}|t|${text}`);
        labelSpots.add(`${a}|s|${side}`);
      }
      // ── Label placed along the arrow instead of beside it ────────────────
      // On a HORIZONTAL arrow, node[right] shifts the label further along the line — into the
      // box at the far end — where it prints over that box's own text. Sideways arrows want
      // above/below; only vertical ones want left/right. Both were "midpoint" sitting on top of
      // a neighbouring node in real output.
      const rel = relPlacement(source, a, b);
      const sideways = /\bnode\b[^;]*?\[[^\]]*\b(left|right)\b[^\]]*\]/.test(pathBody);
      const stacked = /\bnode\b[^;]*?\[[^\]]*\b(above|below)\b[^\]]*\]/.test(pathBody);
      if (rel === 'x' && sideways) {
        return `"${a}" and "${b}" sit side by side, so an arrow label marked [right] or [left] is pushed `
          + `ALONG the arrow and lands on top of one of the boxes. Use node[above]{…} (or [below]) for a `
          + `horizontal arrow.`;
      }
      if (rel === 'y' && stacked) {
        return `"${a}" and "${b}" are stacked vertically, so an arrow label marked [above] or [below] is `
          + `pushed along the arrow into one of the boxes. Use node[right]{…} (or [left]) for a vertical arrow.`;
      }
      // ── Arrows that skip over a node in the same row ─────────────────────
      // With A right=of B right=of C, an edge A--C is a straight line THROUGH B: the line
      // crosses the box and its midway label prints on top of B's own text. This produced a
      // stray label sitting inside an unrelated box, which reads as the picture mislabelling
      // itself. Only same-axis chains are considered, so a deliberate diagonal is left alone.
      const between = chainSkips(source, a, b);
      if (between) {
        return `The arrow from "${a}" to "${b}" passes straight through "${between}", which sits between `
          + `them, so the line crosses that box and its label lands on top of it. Route it around with `
          + `to[bend left=25], or connect the neighbouring nodes step by step instead.`;
      }
      // Nodes stacked vertically joined by .east/.west travel sideways and cross the figure
      // diagonally — the X-shaped handshake. Plain (a) -- (b) always meets the right borders.
      const stackedVertically = new RegExp(`\\\\node\\b[^;]*?(?:below|above)\\s*=\\s*of\\s+${a}\\b[^;]*?\\(\\s*${b}\\s*\\)`).test(source)
        || new RegExp(`\\\\node\\b[^;]*?\\(\\s*${b}\\s*\\)[^;]*?(?:below|above)\\s*=\\s*of\\s+${a}\\b`).test(source);
      if (stackedVertically && /\.\s*(?:east|west)\b/.test(pathBody)) {
        return `"${b}" sits directly above or below "${a}", but you joined them with .east/.west anchors, `
          + `so the arrow runs sideways across the picture. Write \\draw[->] (${a}) -- (${b}); with no `
          + `anchors and let TikZ meet the correct borders.`;
      }
    }
  }
  return null;
}

/**
 * Which axis separates `a` and `b`, if the positioning library put them there: 'x' side by side,
 * 'y' stacked, or null when it cannot be told from the source alone.
 */
function relPlacement(source: string, a: string, b: string): 'x' | 'y' | null {
  const axis = (r: string) => (r === 'left' || r === 'right' ? 'x' : 'y');
  for (const m of source.matchAll(/\\node\b([^;]*?)\(\s*([A-Za-z][\w\-]*)\s*\)/g)) {
    const rel = m[1].match(/\b(above|below|left|right)\s*=\s*(?:[^,\]]*?\s+)?of\s+([A-Za-z][\w\-]*)/);
    if (!rel) continue;
    if ((m[2] === b && rel[2] === a) || (m[2] === a && rel[2] === b)) return axis(rel[1]);
  }
  return null;
}

/**
 * If `a` and `b` are both placed relative to the same neighbour on the SAME axis, is there a
 * node sitting between them? Returns its name, or null.
 *
 * Only the one-hop case is decided — `x right=of m` and `y right=of m` puts x and y on top of
 * each other anyway, so the interesting shape is `mid` between `a` and `b`. Anything requiring
 * real geometry (mixed axes, explicit coordinates, shifted nodes) returns null and is left to
 * the compiler, because a wrong guess here costs a figure that would have been fine.
 */
function chainSkips(source: string, a: string, b: string): string | null {
  // name -> { rel, of } for nodes placed with the positioning library.
  const placed = new Map<string, { rel: string; of: string }>();
  for (const m of source.matchAll(/\\node\b([^;]*?)\(\s*([A-Za-z][\w\-]*)\s*\)/g)) {
    const rel = m[1].match(/\b(above|below|left|right)\s*=\s*(?:[\d.]+\s*(?:cm|mm|pt)?\s+)?of\s+([A-Za-z][\w\-]*)/);
    if (rel) placed.set(m[2], { rel: rel[1], of: rel[2] });
  }
  const axis = (r: string) => (r === 'left' || r === 'right' ? 'x' : 'y');
  for (const [mid, p] of placed) {
    if (mid === a || mid === b) continue;
    const q = placed.get(b);
    // a --> mid --> b, all along one axis and all in the same direction.
    if (p.of === a && q && q.of === mid && q.rel === p.rel && axis(p.rel) === axis(q.rel)) return mid;
  }
  return null;
}

/**
 * Why a draw produced nothing. Bulk callers discard this; a user who typed a prompt and is
 * watching a spinner must be told which of the three things happened — the model did not
 * return a picture, LaTeX rejected it twice, or this box has no LaTeX at all.
 */
export interface DrawOutcome {
  diagram: Diagram | null;
  /** Present when `diagram` is null. Written for the person who asked, not for a log. */
  error?: string;
  /** No TeX toolchain here. Retrying cannot help, so the UI must not offer it as a fix. */
  unavailable?: boolean;
}

/**
 * Draw ONE figure and prove it compiles. Returns null if it could not be drawn —
 * a dropped figure is a non-event, a broken fence is a visible defect in the article.
 */
export async function drawOne(
  lesson: { title: string; domain?: string },
  plan: DiagramPlan,
): Promise<Diagram | null> {
  return (await drawOneVerbose(lesson, plan)).diagram;
}

/** How many times the model may be asked to correct its own JSON before we give up on a form. */
const SPEC_ROUNDS = 3;

/**
 * Fill in one form's JSON for one concept, and draw it.
 *
 * The repair loop here is worth far more than the old one was: a SpecError names the field and
 * says what to send, and the model is fixing DATA rather than being asked to re-derive a page of
 * geometry rules. In practice it either lands first time or lands on the correction.
 */
async function drawWithForm(
  lesson: { title: string; domain?: string },
  plan: DiagramPlan,
  formId: string,
): Promise<{ tikz: string; repaired: boolean } | { error: string }> {
  const form = getForm(formId);
  if (!form) return { error: `unknown form "${formId}"` };

  const system = `You produce the DATA for one diagram, as JSON. You never write LaTeX or TikZ —`
    + ` the drawing is done for you. You output a single JSON object and nothing else.`;
  const ask = `Article: "${lesson.title}"${lesson.domain ? ` (${lesson.domain})` : ''}\n`
    + `Figure caption: ${plan.caption}\n`
    + `The picture must show: ${plan.concept}\n\n`
    + `${formBrief(form)}\n\n`
    + `The example above is there to show you the SHAPE of the JSON. Its content belongs to a`
    + ` different article — do not reuse any of it. Every label, value and name you send must come`
    + ` from THIS figure's caption and the text above.\n`
    + `Fill in that JSON for THIS figure. Use the article's own terminology. Keep every label short`
    + ` enough to read at a glance. Output the JSON object only.`;

  let feedback = '';
  let repaired = false;
  for (let attempt = 0; attempt < SPEC_ROUNDS; attempt++) {
    let raw: string;
    try {
      raw = await generate(system, feedback ? `${ask}\n\n${feedback}` : ask,
        { json: true, maxTokens: 1100, temperature: attempt === 0 ? 0.3 : 0.15 });
    } catch (e) {
      return { error: `the model did not answer: ${(e as Error).message}` };
    }
    let spec: unknown;
    try { spec = JSON.parse(cleanJson(raw)); } catch {
      feedback = `Your last reply was not valid JSON. Reply with ONLY the JSON object, no prose, no code fence.`;
      repaired = true;
      continue;
    }
    try {
      const { tikz, adjustments } = draw(form.id, spec);
      if (adjustments.length) {
        console.warn(`[diagrams] "${plan.caption}" (${form.id}) adjusted: `
          + adjustments.map((a) => `${a.field} — ${a.note}`).join('; '));
      }
      return { tikz, repaired };
    } catch (e) {
      if (!(e instanceof SpecError)) {
        // Not the model's fault: an emitter threw on data it accepted. That is our bug and it
        // must be loud, because the symptom downstream is only ever "fewer figures than asked for".
        console.error(`[diagrams] EMITTER BUG in form "${form.id}" — ${(e as Error).message}\n`
          + `  spec was: ${JSON.stringify(spec).slice(0, 600)}`);
        return { error: `the ${form.id} renderer failed on that data: ${(e as Error).message}` };
      }
      feedback = `Your last JSON was rejected: ${e.message}\nSend the whole object again, corrected.`;
      repaired = true;
    }
  }
  return { error: `could not produce valid ${form.id} data in ${SPEC_ROUNDS} attempts` };
}

/** The freehand path: the model writes TikZ itself. Reached only when no form fits. */
async function drawFreehand(
  lesson: { title: string; domain?: string },
  plan: DiagramPlan,
): Promise<{ tikz: string; repaired: boolean } | { error: string; unavailable?: boolean }> {
  const system = `You write TikZ figures for a programming curriculum. You output raw TikZ and nothing else.\n${RULES}\n\n${GOOD_EXAMPLE}`;
  const ask = `Lesson: "${lesson.title}"${lesson.domain ? ` (${lesson.domain})` : ''}\n`
    + `Draw this figure.\nCaption: ${plan.caption}\nIt must show: ${plan.concept}\n\n`
    + `Before you write it: list the things you need to draw, decide where each one sits relative to`
    + ` the previous one, and only then draw the connections between them by name.\n`
    + `Output the tikzpicture now, with no explanation.`;
  const notPicture = 'The model replied with prose instead of a TikZ picture. Rewording the request usually fixes it.';

  let source = cleanTikz(await generate(system, ask, { maxTokens: 1600, temperature: 0.3 }));
  if (!source.startsWith('\\begin{tikzpicture}')) return { error: notPicture };

  // Up to four repair rounds (five attempts). One was too few once layout joined syntax as a
  // failure mode: a figure often trips the readability lint, gets that fixed, and only then reaches
  // the compiler — with a single pass, that first fix consumed the entire budget and a good figure
  // was lost.
  const ROUNDS = 5;
  let repaired = false;
  let r: Awaited<ReturnType<typeof renderFigure>> | null = null;
  for (let attempt = 0; attempt < ROUNDS; attempt++) {
    const lint = lintTikz(source);
    r = lint ? { ok: false, error: lint } : await renderFigure({ kind: 'tikz', source });
    if (r.ok) break;
    if (r.unavailable) return { error: r.error, unavailable: true };
    if (attempt === ROUNDS - 1) break;

    const why = [r.error, ...((r as { log?: string[] }).log ?? [])].join('\n').slice(0, 900);
    const fixed = cleanTikz(await generate(
      system,
      `This TikZ was rejected:\n\n${source}\n\nThe problem:\n${why}\n\n`
      + `Fix exactly that and output the corrected tikzpicture only. Keep everything that was already`
      + ` right. If a construct is the problem, replace it with a simpler one that still shows: ${plan.concept}`,
      { maxTokens: 1600, temperature: 0.2 },
    ));
    if (!fixed.startsWith('\\begin{tikzpicture}')) return { error: notPicture };
    source = fixed;
    repaired = true;
  }
  if (!r || !r.ok) {
    return {
      error: r?.unavailable ? r.error
        : `The picture could not be made readable, even after ${ROUNDS - 1} repair passes. ${r?.error ?? ''}`.trim(),
      unavailable: r?.unavailable,
    };
  }
  return { tikz: source, repaired };
}

/** `drawOne`, keeping the reason it failed. See DrawOutcome. */
export async function drawOneVerbose(
  lesson: { title: string; domain?: string },
  plan: DiagramPlan,
): Promise<DrawOutcome> {
  let formId = normaliseForm(plan.form) || await pickForm(plan);
  const tried: string[] = [];
  let last = '';

  // Two shots at a FORM, not five at a picture. If the first form cannot be filled for this
  // concept, the concept usually wants a different shape — asking again for the same shape is how
  // the old loop burned its whole budget without changing anything.
  for (let round = 0; round < 2; round++) {
    tried.push(formId);
    const drawn = formId === 'custom'
      ? await drawFreehand(lesson, plan)
      : await drawWithForm(lesson, plan, formId);
    if ('error' in drawn) {
      if ((drawn as { unavailable?: boolean }).unavailable) {
        return { diagram: null, unavailable: true, error: drawn.error };
      }
      last = drawn.error;
      if (round === 0) formId = await pickForm(plan, tried);
      continue;
    }

    // Prove it. Emitted TikZ is deterministic and tested, so this should never fail — which is
    // exactly why it stays: an emitter regression must surface as a logged error here, not as a
    // broken fence in somebody's article.
    const r = await renderFigure({ kind: 'tikz', source: drawn.tikz });
    if (r.ok) {
      return { diagram: { ...plan, form: formId, tikz: drawn.tikz, url: r.url, repaired: drawn.repaired } };
    }
    if (r.unavailable) return { diagram: null, unavailable: true, error: r.error };
    if (formId !== 'custom') {
      console.error(`[diagrams] EMITTER BUG: form "${formId}" produced TikZ that will not compile — ${r.error}\n`
        + drawn.tikz.split('\n').slice(0, 6).join('\n'));
    }
    last = r.error;
    if (round === 0) formId = await pickForm(plan, tried);
  }

  return { diagram: null, error: `Could not draw "${plan.caption}" as ${tried.join(' or ')}. ${last}`.trim() };
}

/**
 * Plan + draw + verify `count` figures for a lesson. Never throws for a figure that
 * would not draw; it simply returns fewer. Callers must treat [] as "no diagrams
 * this time", not as an error.
 */
export async function generateDiagrams(
  lesson: { title: string; body: string; trackTitle?: string; domain?: string },
  count = 2,
): Promise<Diagram[]> {
  const plans = await planDiagrams(lesson, count, existingCaptions(lesson.body));
  // A silent zero is the failure mode that hides here: an unillustrated lesson is a legitimate
  // outcome, so nothing threw and nothing logged, and "the planner proposed no figures" was
  // indistinguishable from "every figure failed to compile". Measured on a live advanced lesson
  // that shipped with figures: 0 and no trace at all. Bulk callers still DISCARD the per-figure
  // reason (that text is written for a user watching a spinner) — but it belongs in the log.
  if (!plans.length) {
    console.warn(`[diagrams] planner proposed no figures for "${lesson.title}" — nothing to draw`);
    return [];
  }
  const out: Diagram[] = [];
  const failed: string[] = [];
  // Sequential on purpose: figure compiles are already capped at FIGURES_CONCURRENCY and a
  // local model serves one request at a time anyway, so fanning out only queues work deeper.
  for (const p of plans) {
    const r = await drawOneVerbose(lesson, p).catch((e) => ({ diagram: null, error: String((e as Error).message) }) as DrawOutcome);
    if (r.diagram) out.push(r.diagram);
    else failed.push(`"${p.caption}": ${r.error ?? 'unknown'}`);
  }
  if (failed.length) {
    console.warn(`[diagrams] ${failed.length}/${plans.length} figure(s) dropped for "${lesson.title}"`);
    for (const f of failed) console.warn(`  · ${f}`);
  }
  return out;
}

/** Captions of figures already in a body, so a second pass proposes different ones. */
export function existingCaptions(body: string): string[] {
  return [...String(body ?? '').matchAll(/^\*\*Figure\s*(?:\d+\s*)?[—:-]\s*(.+?)\*\*\s*$/gim)].map((m) => m[1].trim());
}

// ── Drawing to order: one figure from one person's prompt ────────────────────
// Everything above plans figures FOR the reader — the model decides what is worth
// drawing. These two functions serve the opposite case: the reader already knows
// what they want a picture of and says so. The prompt is theirs, so it is treated
// as the brief and never second-guessed; the model's only jobs are to name the
// figure, choose its shape, and fill in the data.

/** The forms offered in the UI. `auto` lets the model pick. */
export const FIGURE_STYLES = ['auto', ...FORM_IDS, 'custom'] as const;
export type FigureStyle = (typeof FIGURE_STYLES)[number];

export interface FigureRequest {
  /** What the user typed. The brief, verbatim. */
  prompt: string;
  style?: FigureStyle;
  /** Title of the article this is for, when there is one — grounding only. */
  title?: string;
  domain?: string;
  /** A slice of the article, so the figure uses ITS notation and names. */
  context?: string;
  /** Captions already in that article, so a new figure is not a redraw of an old one. */
  avoid?: string[];
}

/**
 * Turn a free-text request into a caption + a precise drawing brief + a form.
 *
 * The user's words are the requirement; this only sharpens them into something a drawing
 * pass can execute. If the model fails or answers with junk, the prompt itself is a
 * perfectly good brief — falling back to it beats failing the request over a formatting step.
 */
async function briefFromPrompt(req: FigureRequest): Promise<DiagramPlan> {
  // An unrecognised style means "we could not read the request", which is a reason to let the
  // model choose — not a reason to drop into freehand TikZ, which is the weakest path here and
  // the one nobody would pick on purpose. `custom` is reachable only by asking for it by name.
  const asked = req.style && req.style !== 'auto' ? normaliseForm(req.style) : '';
  const fallback: DiagramPlan = {
    caption: req.prompt.replace(/\s+/g, ' ').trim().slice(0, 90),
    concept: req.prompt.trim().slice(0, 600),
    anchor: '',
    form: asked,
  };
  try {
    const raw = await generate(
      `You are a technical illustrator for a programming curriculum. You turn a reader's request`
      + ` into a precise brief for a single explanatory diagram.`,
      (req.title ? `The reader is reading: "${req.title}"${req.domain ? ` (${req.domain})` : ''}.\n` : '')
      + (req.context ? `Excerpt from it, for terminology and notation:\n${req.context.slice(0, 1500)}\n\n` : '')
      + (req.avoid?.length ? `Figures it already has (do NOT restate these):\n${req.avoid.map((c) => `- ${c}`).join('\n')}\n\n` : '')
      + `The reader asks for a diagram of:\n"""\n${req.prompt.slice(0, 900)}\n"""\n\n`
      + (asked
        ? `They have already chosen the shape: "${asked}". Do not change it.\n`
        : `Available shapes — pick the one that MATCHES the idea, and do not default to "flow":\n${formMenu()}\n`)
      + `Write a short caption (under 90 characters, no "Figure" prefix)${asked ? '' : `, a "form" (one id from the list)`}`
      + ` and a "concept": exactly what the picture must show — the things in it, the labels, what is`
      + ` compared — in one paragraph, faithful to what was asked. Do not answer the question in prose;`
      + ` describe the picture.\n`
      + `JSON: {"caption":"..."${asked ? '' : ',"form":"..."'},"concept":"..."}`,
      { json: true, maxTokens: 600, temperature: 0.3 },
    );
    const p = JSON.parse(cleanJson(raw)) as { caption?: unknown; concept?: unknown; form?: unknown };
    const caption = typeof p.caption === 'string' && p.caption.trim() ? p.caption.trim().slice(0, 160) : fallback.caption;
    const concept = typeof p.concept === 'string' && p.concept.trim().length > 12 ? p.concept.trim().slice(0, 700) : fallback.concept;
    // Keep the user's own words in the brief even when the model rephrased them: a rewrite that
    // drifted is the one way this feature quietly draws something other than what was asked for.
    return {
      caption,
      concept: `${concept}\n\nThe reader's own words: ${req.prompt.trim().slice(0, 400)}`,
      anchor: '',
      form: asked || normaliseForm(p.form),
    };
  } catch {
    return fallback;
  }
}

/**
 * Draw exactly the figure someone asked for, and prove it compiles.
 *
 * Used by the article reader's custom-figure box and by Studio's concept-diagram card.
 * Nothing is written anywhere — the caller shows the preview and only persists it if the
 * person who asked says yes.
 */
export async function drawFromPrompt(req: FigureRequest): Promise<DrawOutcome & { plan: DiagramPlan }> {
  const plan = await briefFromPrompt(req);
  const out = await drawOneVerbose({ title: req.title || plan.caption, domain: req.domain }, plan);
  return { ...out, plan };
}

/**
 * Where does this figure belong in this article?
 *
 * A picture the reader asked for while looking at section 4 belongs in section 4, not stapled
 * to the end of the page. Headings are scored by term overlap first — deterministic, instant,
 * and right most of the time — and the model is only asked when that is a coin flip. An empty
 * answer means "no good home", which insertDiagrams renders as an append.
 */
export async function chooseAnchor(body: string, plan: { caption: string; concept: string }): Promise<string> {
  const headings = [...String(body ?? '').matchAll(/^#{2,4}[ \t]+(.+)$/gm)].map((m) => m[1].trim()).slice(0, 20);
  if (headings.length < 2) return '';

  const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'for', 'is', 'it', 'how', 'what', 'why', 'with', 'this', 'that', 'on', 'as', 'by', 'from', 'its', 'are', 'be']);
  const terms = (s: string) => new Set(
    s.toLowerCase().split(/[^a-z0-9+#]+/).filter((w) => w.length > 2 && !STOP.has(w)));
  const want = terms(`${plan.caption} ${plan.concept}`);
  const scored = headings
    .map((h) => { const t = terms(h); let hit = 0; for (const w of t) if (want.has(w)) hit++; return { h, score: t.size ? hit / t.size : 0, hit }; })
    .sort((a, b) => b.hit - a.hit || b.score - a.score);
  // A clear lexical winner needs no model call.
  if (scored[0].hit >= 2 && scored[0].hit > scored[1].hit) return scored[0].h;

  try {
    const raw = await generate(
      'You place figures in technical articles. You answer with JSON only.',
      `Article sections, in order:\n${headings.map((h, i) => `${i + 1}. ${h}`).join('\n')}\n\n`
      + `A figure captioned "${plan.caption}" shows: ${plan.concept.slice(0, 400)}\n\n`
      + `Which section should it sit in? Answer with the section's NUMBER, or 0 if none of them fit`
      + ` and it belongs at the end.\nJSON: {"section": <number>}`,
      { json: true, maxTokens: 120, temperature: 0.1 },
    );
    const num = Number((JSON.parse(cleanJson(raw)) as { section?: unknown }).section);
    if (Number.isInteger(num) && num >= 1 && num <= headings.length) return headings[num - 1];
    if (num === 0) return '';
  } catch { /* fall through to the lexical pick */ }
  return scored[0].hit > 0 ? scored[0].h : '';
}

/** Count of ```tikz / ```math fences already in a body. */
export function figureCount(body: string): number {
  return (String(body ?? '').match(/^```(?:tikz|latex|tex|math)\s*$/gim) ?? []).length;
}

const fence = (d: Diagram) => `\n\n**Figure — ${d.caption}**\n\n\`\`\`tikz\n${d.tikz}\n\`\`\`\n`;

/**
 * Splice figures into a markdown body under the headings they were planned for.
 *
 * A figure lands AFTER the first paragraph under its anchor heading — not directly under the
 * heading, where it would divorce the picture from the sentence that sets it up, and not at the
 * end of the section, where the reader has already finished the idea unaided. Anything whose
 * anchor does not match a real heading is appended at the end, which is always valid markdown.
 */
export function insertDiagrams(body: string, diagrams: Diagram[]): string {
  let out = String(body ?? '');
  for (const d of diagrams) {
    const at = d.anchor ? anchorInsertPoint(out, d.anchor) : -1;
    if (at < 0) { out = out.replace(/\s*$/, '') + fence(d); continue; }
    out = out.slice(0, at) + fence(d) + out.slice(at);
  }
  return out.replace(/\n{4,}/g, '\n\n\n').replace(/\s*$/, '\n');
}

const normHeading = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Resolve a remembered heading against the article as it stands now, returning its current
 * text or null. An anchor chosen when a figure was drawn can be stale by the time the reader
 * accepts it (someone else edited the article), and silently appending to the end is a worse
 * answer than re-deciding — so callers use null as "choose again".
 */
export function matchHeading(body: string, heading: string): string | null {
  const want = normHeading(heading);
  if (!want) return null;
  const headings = [...String(body ?? '').matchAll(/^#{2,4}[ \t]+(.+)$/gm)].map((m) => m[1].trim());
  return headings.find((h) => normHeading(h) === want)
    ?? headings.find((h) => normHeading(h).includes(want))
    ?? null;
}

/** Offset just past the first paragraph under `heading`, or -1 if that heading is not there. */
function anchorInsertPoint(body: string, heading: string): number {
  const want = normHeading(heading);
  if (!want) return -1;
  const headings = [...body.matchAll(/^#{2,4}[ \t]+(.+)$/gm)];
  const h = headings.find((m) => normHeading(m[1]) === want) ?? headings.find((m) => normHeading(m[1]).includes(want));
  if (!h) return -1;
  const start = h.index! + h[0].length;
  // End of the first paragraph after the heading. A fenced code block counts as that
  // paragraph — dropping a figure INTO a ``` block would corrupt both.
  const rest = body.slice(start);
  const codeAt = rest.search(/^```/m);
  if (codeAt >= 0 && codeAt < 400) {
    const close = rest.indexOf('\n```', codeAt + 3);
    if (close >= 0) {
      const after = rest.indexOf('\n', close + 4);
      return start + (after >= 0 ? after : rest.length);
    }
  }
  const para = rest.search(/\n\s*\n/);
  return para >= 0 ? start + para : -1;
}
