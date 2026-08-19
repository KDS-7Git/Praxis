// ── syntax: one line of notation, with its parts named ───────────────────────
//
// The last two figures in the corpus that nothing could draw were both this shape.
// "Function Type Expression" wants `type Handler = (event: string) => void` with the
// parameter list, the arrow and the return type each pointed at and named; "Template
// Literal Types Syntax" wants the same treatment of `` `hello ${string}` ``, separating
// the fixed text from the typed hole. Three attempts at `compare` and a fall through to
// freehand `custom` failed on both, which is the system saying the taxonomy has no word
// for what the page is about.
//
// It is not a comparison — there is one thing, not two. It is not a flow — the parts do
// not happen in an order, they sit in a position. What it is is a piece of notation
// where MEANING IS LOCATION: `=>` means "returns" because of where it sits between the
// parentheses and the type, and the whole lesson is teaching the reader to see that.
//
// So the drawing is the code itself, set in typewriter on one line, with a brace under
// each part that has a name and the name beneath the brace. Two things make it work:
//
//  · THE PARTS ARE THE INPUT, not a substring search. The model sends the line already
//    cut into pieces and the line is their concatenation, so a label can never point at
//    the wrong span, and the case that would otherwise need fuzzy matching — the same
//    token appearing twice, `=>` in a type that returns a function — cannot arise.
//
//  · LABELS ARE PACKED, not stacked at a fixed depth. Names are much wider than the
//    tokens they name (`parameter list` is fourteen characters over `(e: string)`), so
//    at one depth they overlap and at a fixed depth per index they descend into a
//    staircase. Each label instead takes the shallowest row it fits in, which puts the
//    common two- and three-part cases on a single row and only deepens when it must.
import {
  BBox, body, figure, fillOf, n, nid, pt, strokeOf, tex, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, clip, list, obj, optStr,
} from './types.js';

export interface Part {
  /** The token itself, verbatim. Escaped, never interpreted. */
  text: string;
  /** What it is called. '' for a part that is only there to complete the line. */
  label: string;
  /** Series slot, assigned in order across the LABELLED parts so the tints read left to right. */
  tint: number;
}

export interface SyntaxSpec {
  parts: Part[];
}

/** Text made only of brackets, quotes and separators — glue, never a named piece. */
const DELIMITERS_ONLY = /^[`'"()\[\]{},;:$\s]+$/;

const MIN_PARTS = 2;
const MAX_PARTS = 8;
/** Past this the line stops being notation you can take in at a glance. */
const MAX_CHARS = 64;
const MAX_PART_CHARS = 28;

// ── Metrics ──────────────────────────────────────────────────────────────────
// Typewriter is monospaced, so the kit's proportional advance table is the wrong
// ruler here — it would make `(e: string)` measure narrower than it sets and the
// brace under it would stop short. One advance, applied to the visible glyph count.
/** Advance of one \ttfamily character at \small, in cm — cmtt is 0.525em, at 9pt. */
const MONO = 0.166;
const TOK_H = 0.36;

/**
 * Escape for the typewriter line.
 *
 * `tex()` is right for prose and wrong for code in exactly two characters. LaTeX reads a
 * backtick as an opening quote and an apostrophe as a closing one, so `` `hello ${string}` ``
 * — the notation the template-literal lesson is entirely about — sets as ‘hello ${string}’
 * and quietly stops being the thing it is teaching. In a typewriter font the straight
 * glyphs are there, just not at those slots.
 */
export function code(raw: unknown): string {
  return tex(raw).replace(/`/g, '{\\char18}').replace(/'/g, '{\\char13}');
}

/** Visible glyphs in an ESCAPED string — `\textbackslash{}` and `{\char18}` are each one. */
export function glyphs(escaped: string): number {
  return escaped
    .replace(/\{\\char\d+\}/g, 'x')
    .replace(/\\[A-Za-z]+\{\}/g, 'x')
    .replace(/\\([&%$#_{}])/g, '$1')
    .length;
}

const monoWidth = (escaped: string) => glyphs(escaped) * MONO;

// ── Layout ───────────────────────────────────────────────────────────────────
const GAP = 0.28;          // between adjacent tokens — must exceed 2*PAD, see below
const PAD = 0.08;          // tint plate around a labelled token, per side
const BRACE_Y = -0.34;     // where the braces sit under the line
const BRACE_AMP = 0.13;
const ROW0 = -0.86;        // first label row
const ROW_STEP = -0.5;
const ROW_PAD = 0.16;      // horizontal clearance between two labels on one row
const MAX_ROWS = 4;

interface Placed {
  part: Part;
  x0: number; x1: number;   // span of the token on the line
  lines: string[];          // the wrapped, escaped label
  lw: number; row: number;  // label width and the row it landed in
}

/**
 * Place the tokens along the line, then drop each label into the shallowest row where
 * it clears the labels already there.
 *
 * Greedy, and left to right, which is what keeps the common cases flat: with two or
 * three well-separated parts every label fits in row 0 and the figure is one line of
 * code with one line of names under it, exactly as it would be drawn by hand.
 */
function layout(spec: SyntaxSpec): { placed: Placed[]; rows: number; width: number } {
  const placed: Placed[] = [];
  let x = 0;
  for (const part of spec.parts) {
    const esc = code(part.text);
    const w = monoWidth(esc);
    placed.push({ part, x0: x, x1: x + w, lines: [], lw: 0, row: 0 });
    x += w + GAP;
  }
  const width = Math.max(0.1, x - GAP);

  // Labels are wrapped against their own span, but never below a floor — a name over a
  // two-character token would otherwise wrap to one word per line and grow downwards.
  const rowEnds: [number, number][][] = [];
  for (const p of placed) {
    if (!p.part.label) continue;
    const span = p.x1 - p.x0;
    p.lines = wrapCapped(p.part.label, Math.max(span, 2.1), 2, 'scriptsize');
    p.lw = Math.max(...p.lines.map((l) => glyphs(l) * 0.128), 0.1);
    const cx = (p.x0 + p.x1) / 2;
    const a = cx - p.lw / 2 - ROW_PAD;
    const b = cx + p.lw / 2 + ROW_PAD;
    let row = 0;
    while (row < MAX_ROWS - 1 && (rowEnds[row] ?? []).some(([qa, qb]) => a < qb && qa < b)) row++;
    (rowEnds[row] ??= []).push([a, b]);
    p.row = row;
  }
  return { placed, rows: rowEnds.length, width };
}

// ── Parse ────────────────────────────────────────────────────────────────────
function parse(spec: unknown): ParseResult<SyntaxSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(spec);

  let items: unknown[];
  try {
    items = list(r.parts ?? r.tokens ?? r.pieces ?? r.spans ?? r.segments ?? r.fields,
      'parts', MIN_PARTS, MAX_PARTS, adjustments);
  } catch {
    throw new SpecError(`"parts" needs ${MIN_PARTS} to ${MAX_PARTS} entries, in order, each `
      + '{"text":"(event: string)","label":"parameter list"}. The line is the parts joined '
      + 'left to right, so cut the notation up rather than sending it whole — one part is a '
      + 'code listing, not a diagram of one.');
  }

  const parts: Part[] = items.map((it) => {
    // A bare string is a part with no name — the connective tissue between the named bits.
    const rec = typeof it === 'string' ? { text: it } : obj(it);
    return {
      text: clip(optStr(rec.text ?? rec.token ?? rec.code ?? rec.part ?? rec.value ?? rec.name, MAX_PART_CHARS + 12), MAX_PART_CHARS),
      label: clip(optStr(rec.label ?? rec.name ?? rec.means ?? rec.role ?? rec.note, 40), 34),
      tint: 0,
    };
  }).filter((p) => p.text);

  if (parts.length < MIN_PARTS) {
    throw new SpecError(`only ${parts.length} of the "parts" had "text". Each entry needs the `
      + 'token itself: {"text":"=>","label":"returns"}.');
  }

  // A part is allowed to have no label. ALL of them having no label is a code block.
  const named = parts.filter((p) => p.label);
  if (!named.length) {
    throw new SpecError('no part has a "label", so nothing is being pointed at — this would draw '
      + 'the line of code and no diagram. Name at least the one or two parts the lesson is about, '
      + 'e.g. {"text":"=> void","label":"return type"}.');
  }
  // A brace over a lone delimiter, naming it. Seen in the wild: a backtick labelled
  // "keyword" and a bare `${` labelled "identifier", from a model that had cut the line
  // at the wrong places and then named the pieces anyway. A bracket is not a keyword,
  // and pointing at one teaches the reader something false — so the label comes off and
  // the delimiter stays as the glue it actually is.
  //
  // DELIMITERS only, not punctuation generally. `=>` is punctuation and naming it
  // "returns" is the best label in the best version of the function-type figure; so is
  // `|` for a union and `...` for a rest parameter. An operator carries meaning, which
  // is the entire thing this form exists to point at. Brackets and quotes do not.
  let unnamed = 0;
  for (const p of parts) {
    if (p.label && DELIMITERS_ONLY.test(p.text)) { p.label = ''; unnamed++; }
  }
  if (unnamed) {
    adjustments.push({
      field: 'parts[].label',
      note: `unnamed ${unnamed} part(s) that are only brackets or quotes — a delimiter is glue, not a named piece of the notation`,
    });
  }

  const stillNamed = parts.filter((p) => p.label);
  if (!stillNamed.length) {
    throw new SpecError('every labelled part was a bracket or a quote, so the line has been cut at the wrong '
      + 'places. Split it where the MEANING changes — the fixed text, the interpolation, the '
      + 'parameter list — and label those, leaving brackets and quotes as unlabelled glue.');
  }
  stillNamed.forEach((p, i) => { p.tint = i; });

  const chars = parts.reduce((s, p) => s + p.text.length, 0);
  if (chars > MAX_CHARS) {
    adjustments.push({
      field: 'parts[].text',
      note: `the line is ${chars} characters — past about ${MAX_CHARS} it sets too small to read on a phone; `
        + 'shorten the notation to the part the lesson is about',
    });
  }

  const out: SyntaxSpec = { parts };
  const probe = layout(out);
  if (probe.rows >= MAX_ROWS) {
    adjustments.push({
      field: 'parts[].label',
      note: `the labels needed ${MAX_ROWS} stacked rows to avoid each other — fewer, shorter names read better`,
    });
  }
  return { spec: out, adjustments };
}

// ── Emit ─────────────────────────────────────────────────────────────────────
function emit(spec: SyntaxSpec): string {
  const { placed, width } = layout(spec);
  const bb = new BBox();
  const plates: string[] = [];
  const marks: string[] = [];
  const out: string[] = [];

  for (const [i, p] of placed.entries()) {
    const cx = (p.x0 + p.x1) / 2;
    const esc = code(p.part.text);
    const named = Boolean(p.part.label);

    if (named) {
      // Behind the token, so the tint ties it to the name below without boxing the line.
      plates.push(`  \\draw[fill=${fillOf(p.part.tint)}, draw=${strokeOf(p.part.tint)}, rounded corners=1.4pt, line width=0.4pt] `
        + `${pt(p.x0 - PAD, -TOK_H / 2 - PAD)} rectangle ${pt(p.x1 + PAD, TOK_H / 2 + PAD)};`);
    }
    bb.addRect(cx, 0, (p.x1 - p.x0) + 2 * PAD, TOK_H + 2 * PAD);
    out.push(`  \\node[text=figink, font=\\small\\ttfamily, inner sep=0pt, anchor=center] (${nid('t', i)}) at ${pt(cx, 0)} {${esc}};`);

    if (!named) continue;

    // Brace, then a leader down to whichever row the name landed in.
    const y = ROW0 + p.row * ROW_STEP;
    marks.push(`  \\draw[fbare, decorate, decoration={brace, mirror, amplitude=${n(BRACE_AMP)}cm, raise=0pt}] `
      + `${pt(p.x0, BRACE_Y)} -- ${pt(p.x1, BRACE_Y)};`);
    marks.push(`  \\draw[fbare] ${pt(cx, BRACE_Y - BRACE_AMP)} -- ${pt(cx, y + 0.17)};`);
    marks.push(`  \\node[flab, anchor=north] at ${pt(cx, y + 0.17)} {${body(p.lines)}};`);
    bb.addRect(cx, y - 0.16 * p.lines.length, p.lw, 0.34 * p.lines.length + 0.2);
    bb.add(p.x0, BRACE_Y - BRACE_AMP).add(p.x1, BRACE_Y - BRACE_AMP);
  }

  bb.add(0, 0).add(width, 0);
  return `% form: syntax\n${figure([...plates, ...out, ...marks], bb.size)}`;
}

export const syntaxForm: Form<SyntaxSpec> = {
  id: 'syntax',
  title: 'Annotated syntax',
  when: 'ONE line of notation whose parts each have a name, and where the meaning is in the '
    + 'position: a type or function signature, a declaration, a template literal, a regex, a '
    + 'CLI invocation, a URL or a format string — "here is the thing, and here is what each '
    + 'piece of it is called".',
  notFor: 'two notations held up against each other (use compare), steps that happen in an order '
    + '(use flow), a byte layout with widths (use packet), a data structure\'s cells (use array), '
    + 'or several lines of a program (a code block already does that better than a picture).',
  shape: `{"parts":[{"text":"https","label":"scheme"},{"text":"://api.host","label":"authority"},{"text":"/v2/users","label":"path"},{"text":"?page=2","label":"query"}]}
- ${MIN_PARTS}-${MAX_PARTS} parts, IN ORDER. The line drawn is the parts joined left to right, so cut the real notation up — do not send it whole and do not invent parts that are not in it.
- "label" names that part. Leave it "" for glue that just completes the line.
- LABEL TWO OR MORE PARTS unless the notation truly has one named piece. A line with a single labelled part is a box round some code; the picture earns its place by separating the pieces the reader is meant to tell apart — the fixed text from the typed hole, the parameters from the return type.
- Keep the parts that give the line context ("type Greeting =", "const x:") with an empty label. Dropping them leaves a fragment nobody can place.
- The notation MUST be the one in this article, taken from its own code block. The line above is a URL because it is not from any article — if what you send resembles it, you have taken the wrong line. This figure is the code beside it, so a different type or argument makes the picture contradict the paragraph next to it.
- Keep the whole line under ~${MAX_CHARS} characters: the part of the notation the lesson is about, not a whole statement.`,
  // A URL, deliberately.
  //
  // The first example here was a TypeScript function type, and both lessons this form
  // was built for came back showing IT rather than their own notation — one of them a
  // template-literal lesson displaying `type Handler = (event: string) => void`. The
  // drawing pass already tells the model the example's content belongs to a different
  // article, but that instruction has no grip when the example is plausibly the answer:
  // for a lesson ON function types, copying it was very nearly right.
  //
  // A URL cannot be the answer to anything in this curriculum's syntax lessons, so
  // copying it fails loudly instead of quietly, and the model has to read the article.
  example: {
    parts: [
      { text: 'https', label: 'scheme' },
      { text: '://api.host', label: 'authority' },
      { text: '/v2/users', label: 'path' },
      { text: '?page=2', label: 'query' },
    ],
  },
  parse,
  emit,
};
