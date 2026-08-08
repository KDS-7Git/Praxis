// ── AI-authored TikZ diagrams ────────────────────────────────────────────────
// One generator, three callers: Studio content generation (a new article is born
// with figures), the reader's "add a diagram" button, and the bulk backfill over
// content/tracks/*.json.
//
// The hard rule here is that NOTHING ships unless LaTeX actually compiled it. A
// model that emits plausible-looking TikZ is easy; a model that emits *compiling*
// TikZ is not, and an article is strictly worse with a broken fence in it than
// with no fence at all (the reader gets a "could not render" box plus a wall of
// source). So every candidate goes through renderFigure, gets exactly one repair
// attempt fed the real LaTeX error, and is dropped on the floor if it still fails.
import { renderFigure } from '../figures/render.js';
import { generate } from './provider.js';

/** The libraries the figure sandbox preloads. The model may use these and only these. */
const ALLOWED_LIBS = 'arrows.meta, positioning, calc, shapes.geometric, patterns, decorations.pathreplacing';

export interface DiagramPlan {
  /** Short figure caption, shown as the paragraph introducing it. */
  caption: string;
  /** What the picture must actually show — the drawing brief, not the caption. */
  concept: string;
  /** Verbatim prefix of the markdown heading this figure belongs under, or ''. */
  anchor: string;
}

export interface Diagram extends DiagramPlan {
  /** A bare tikzpicture environment, already proven to compile. */
  tikz: string;
  /** Compiles-clean SVG URL, so a caller can show it without a second render. */
  url: string;
  /** True when the first attempt failed and the repair pass rescued it. */
  repaired: boolean;
}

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
- Prefer positioning (below=of, right=of) over hand-computed coordinates where you can.
- It must be a real EXPLANATORY picture: boxes, arrows, an array with indices, a tree, a state
  machine, a timeline, a layered stack, a plot of growth. Not decoration, not a title card.`;

/** Ask for a small JSON plan first. Packing TikZ inside JSON is where local models break,
 *  so the plan carries no LaTeX at all — the drawing comes back as plain text, per figure. */
export async function planDiagrams(
  lesson: { title: string; body: string; trackTitle?: string; domain?: string },
  count: number,
  existingCaptions: string[] = [],
): Promise<DiagramPlan[]> {
  const headings = [...lesson.body.matchAll(/^#{2,4}\s+(.+)$/gm)].map((m) => m[1].trim()).slice(0, 14);
  const avoid = existingCaptions.length
    ? `\nThis lesson ALREADY has these figures — propose genuinely different ones, do not restate them:\n`
      + existingCaptions.map((c) => `- ${c}`).join('\n')
    : '';
  const raw = await generate(
    `You are a technical illustrator for a programming curriculum. You choose which ideas in a`
    + ` lesson are best understood as a picture. Domain: ${lesson.domain ?? 'computer science'}.`,
    `Lesson: "${lesson.title}"${lesson.trackTitle ? ` (track: ${lesson.trackTitle})` : ''}\n`
    + (headings.length ? `Its sections:\n${headings.map((h) => `- ${h}`).join('\n')}\n` : '')
    + `\nExcerpt:\n${lesson.body.slice(0, 2600)}\n`
    + avoid
    + `\nPropose the ${count} MOST useful diagrams for this lesson — the ones that carry an idea the`
    + ` prose has to work hard to describe. For each: a short caption, a precise "concept" describing`
    + ` exactly what the picture shows (shapes, labels, arrows, what is compared), and "anchor" = the`
    + ` exact text of the section heading it belongs under (or "" for the top).\n`
    + `JSON: {"figures":[{"caption":"...","concept":"...","anchor":"..."}]}`,
    { json: true, maxTokens: 1400, temperature: 0.4 },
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
    }));
}

/** Strip fences/preamble a model wraps around the picture despite being told not to. */
export function cleanTikz(text: string): string {
  let s = String(text ?? '').trim();
  const fence = s.match(/```(?:tikz|latex|tex)?\s*\n([\s\S]*?)```/i);
  if (fence) s = fence[1];
  const pic = s.match(/\\begin\{tikzpicture\}[\s\S]*\\end\{tikzpicture\}/);
  if (pic) s = pic[0];
  return s.trim();
}

/**
 * Catch the dominant failure mode without paying for a LaTeX run: a path that references
 * `(foo)` when no `\node (foo)` / `\coordinate (foo)` was ever declared. LaTeX reports this
 * as "No shape named `foo' is known", so the compile would catch it too — but naming the
 * offending node up front makes the repair pass markedly more reliable than handing the model
 * a pgf error and hoping it reads the line number.
 *
 * Deliberately conservative: it only inspects parenthesised names in path-drawing commands, and
 * a name it cannot classify is treated as fine. A false positive would drop a figure that
 * actually compiles, which is worse than the compile telling us a beat later.
 */
export function lintTikz(source: string): string | null {
  const declared = new Set<string>();
  for (const m of source.matchAll(/\\(?:node|coordinate)\b[^;]*?\(\s*([A-Za-z][\w\- ]*?)\s*\)/g)) declared.add(m[1].trim());
  // \foreach \i in {…} { \node (o\i) … } builds names at expansion time; any reference
  // containing a macro is unknowable statically, so such figures are left to the compiler.
  if (/\\foreach/.test(source)) return null;
  for (const path of source.matchAll(/\\(?:draw|path|arrow)\b([^;]*);/g)) {
    for (const ref of path[1].matchAll(/\(\s*([A-Za-z][\w\-]*?)\s*(?:\.[\w ]+)?\s*\)/g)) {
      const name = ref[1].trim();
      if (declared.has(name)) continue;
      // Coordinates, arithmetic and TikZ keywords also live in parentheses.
      if (/^(?:current|page|bounding|north|south|east|west|center|left|right|above|below|origin)$/i.test(name)) continue;
      return `You wrote (${name}) in a path, but no \\node or \\coordinate named "${name}" is declared.`
        + ` Declared names are: ${[...declared].join(', ') || '(none)'}.`;
    }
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
 * Draw ONE figure and prove it compiles. Returns null if LaTeX rejected it twice —
 * a dropped figure is a non-event, a broken fence is a visible defect in the article.
 */
export async function drawOne(
  lesson: { title: string; domain?: string },
  plan: DiagramPlan,
): Promise<Diagram | null> {
  return (await drawOneVerbose(lesson, plan)).diagram;
}

/** `drawOne`, keeping the reason it failed. See DrawOutcome. */
export async function drawOneVerbose(
  lesson: { title: string; domain?: string },
  plan: DiagramPlan,
): Promise<DrawOutcome> {
  const system = `You write TikZ figures for a programming curriculum. You output raw TikZ and nothing else.\n${RULES}`;
  const ask = `Lesson: "${lesson.title}"${lesson.domain ? ` (${lesson.domain})` : ''}\n`
    + `Draw this figure.\nCaption: ${plan.caption}\nIt must show: ${plan.concept}\n\n`
    + `Output the tikzpicture now, with no explanation.`;
  const notPicture = 'The model replied with prose instead of a TikZ picture. Rewording the request usually fixes it.';

  let source = cleanTikz(await generate(system, ask, { maxTokens: 1600, temperature: 0.3 }));
  if (!source.startsWith('\\begin{tikzpicture}')) return { diagram: null, error: notPicture };

  // A lint hit means the compile is already doomed, so skip it and go straight to repair.
  const lint = lintTikz(source);
  let r: Awaited<ReturnType<typeof renderFigure>> = lint
    ? { ok: false, error: lint }
    : await renderFigure({ kind: 'tikz', source });
  // No TeX on this box is not the model's fault and retrying cannot help.
  if (!r.ok && r.unavailable) return { diagram: null, unavailable: true, error: r.error };

  let repaired = false;
  if (!r.ok) {
    // One repair pass, fed the ACTUAL error. Models fix "Undefined control sequence
    // \draww" reliably; they cannot fix an error they were never shown.
    const why = [r.error, ...(r.log ?? [])].join('\n').slice(0, 900);
    const fixed = cleanTikz(await generate(
      system,
      `This TikZ failed to compile:\n\n${source}\n\nLaTeX said:\n${why}\n\n`
      + `Fix it and output the corrected tikzpicture only. If a construct is the problem, replace it`
      + ` with a simpler one that still shows: ${plan.concept}`,
      { maxTokens: 1600, temperature: 0.2 },
    ));
    if (!fixed.startsWith('\\begin{tikzpicture}')) return { diagram: null, error: notPicture };
    r = await renderFigure({ kind: 'tikz', source: fixed });
    if (!r.ok) {
      return {
        diagram: null,
        unavailable: r.unavailable,
        error: r.unavailable ? r.error
          : `LaTeX could not compile the picture, even after a repair pass. ${r.error}`,
      };
    }
    source = fixed;
    repaired = true;
  }
  return { diagram: { ...plan, tikz: source, url: r.url, repaired } };
}

/**
 * Plan + draw + verify `count` figures for a lesson. Never throws for a figure that
 * would not compile; it simply returns fewer. Callers must treat [] as "no diagrams
 * this time", not as an error.
 */
export async function generateDiagrams(
  lesson: { title: string; body: string; trackTitle?: string; domain?: string },
  count = 2,
): Promise<Diagram[]> {
  const plans = await planDiagrams(lesson, count, existingCaptions(lesson.body));
  const out: Diagram[] = [];
  // Sequential on purpose: figure compiles are already capped at FIGURES_CONCURRENCY and a
  // local model serves one request at a time anyway, so fanning out only queues work deeper.
  for (const p of plans) {
    const d = await drawOne(lesson, p).catch(() => null);
    if (d) out.push(d);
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
// figure and to draw it.

/** The drawing styles offered in the UI. `auto` lets the model pick the form. */
export const FIGURE_STYLES = ['auto', 'flow', 'structure', 'timeline', 'compare', 'tree', 'stack', 'plot'] as const;
export type FigureStyle = (typeof FIGURE_STYLES)[number];

const STYLE_BRIEF: Record<FigureStyle, string> = {
  auto: '',
  flow: 'Draw it as a FLOW: labelled boxes joined by directed arrows, in the order things happen.',
  structure: 'Draw it as a STRUCTURE/schematic: the parts, how they nest or connect, each labelled.',
  timeline: 'Draw it as a TIMELINE: a horizontal axis with marked, labelled events in order.',
  compare: 'Draw it as a SIDE-BY-SIDE COMPARISON: two labelled panels contrasting the cases.',
  tree: 'Draw it as a TREE/hierarchy: a root, levels of children, edges labelled where it helps.',
  stack: 'Draw it as a LAYERED STACK: stacked labelled bands, bottom layer first, with what crosses each boundary.',
  plot: 'Draw it as a PLOT: labelled axes and one or more named curves, annotated at the interesting points.',
};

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
 * Turn a free-text request into a caption + a precise drawing brief.
 *
 * The user's words are the requirement; this only sharpens them into something a TikZ
 * pass can execute (and gives us the caption the figure gets filed under). If the model
 * fails or answers with junk, the prompt itself is a perfectly good brief — falling back
 * to it beats failing the request over a formatting step.
 */
async function briefFromPrompt(req: FigureRequest): Promise<DiagramPlan> {
  const fallback: DiagramPlan = {
    caption: req.prompt.replace(/\s+/g, ' ').trim().slice(0, 90),
    concept: req.prompt.trim().slice(0, 600),
    anchor: '',
  };
  try {
    const raw = await generate(
      `You are a technical illustrator for a programming curriculum. You turn a reader's request`
      + ` into a precise brief for a single explanatory diagram.`,
      (req.title ? `The reader is reading: "${req.title}"${req.domain ? ` (${req.domain})` : ''}.\n` : '')
      + (req.context ? `Excerpt from it, for terminology and notation:\n${req.context.slice(0, 1500)}\n\n` : '')
      + (req.avoid?.length ? `Figures it already has (do NOT restate these):\n${req.avoid.map((c) => `- ${c}`).join('\n')}\n\n` : '')
      + `The reader asks for a diagram of:\n"""\n${req.prompt.slice(0, 900)}\n"""\n\n`
      + (req.style && req.style !== 'auto' ? `${STYLE_BRIEF[req.style]}\n` : '')
      + `Write a short caption (under 90 characters, no "Figure" prefix) and a "concept": exactly what`
      + ` the picture must show — the shapes, the labels, the arrows, what is compared — in one`
      + ` paragraph, faithful to what was asked. Do not answer the question in prose; describe the picture.\n`
      + `JSON: {"caption":"...","concept":"..."}`,
      { json: true, maxTokens: 500, temperature: 0.3 },
    );
    const p = JSON.parse(raw) as { caption?: unknown; concept?: unknown };
    const caption = typeof p.caption === 'string' && p.caption.trim() ? p.caption.trim().slice(0, 160) : fallback.caption;
    const concept = typeof p.concept === 'string' && p.concept.trim().length > 12 ? p.concept.trim().slice(0, 700) : fallback.concept;
    // Keep the user's own words in the brief even when the model rephrased them: a rewrite that
    // drifted is the one way this feature quietly draws something other than what was asked for.
    return { caption, concept: `${concept}\n\nThe reader's own words: ${req.prompt.trim().slice(0, 400)}`, anchor: '' };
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
  const styled = req.style && req.style !== 'auto'
    ? { ...plan, concept: `${plan.concept}\n\n${STYLE_BRIEF[req.style]}` }
    : plan;
  const out = await drawOneVerbose({ title: req.title || plan.caption, domain: req.domain }, styled);
  return { ...out, plan: styled };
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
    const n = Number((JSON.parse(raw) as { section?: unknown }).section);
    if (Number.isInteger(n) && n >= 1 && n <= headings.length) return headings[n - 1];
    if (n === 0) return '';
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
