// ── classes: object structure with typed relationships ───────────────────────
//
// The gap this fills is a whole track wide. Every figure in design-patterns-lld —
// "Class Diagram for Parking Lot", "Command Pattern Diagram", "Strategy:
// composition-based variation" — resolved to `flow`, because nothing in the taxonomy
// modelled OBJECT STRUCTURE. A class diagram is not a sequence: its content is not
// "then", it is "CardPayment IS-A PaymentStrategy, Level is PART-OF ParkingLot, and
// the part dies with the whole". A row of boxes joined by identical arrows cannot say
// any of that, so drawing it as a flow deletes the entire lesson.
//
// Two things carry that content and both are geometry, so both live here:
//
//  1. THE BOX. A name compartment over a member list, split by a rule — the reader is
//     meant to see, without reading, that this thing has a name and an interface.
//     Sized from the measured text: the rule spans the box because the box was sized
//     to the widest line in it, never the other way round.
//
//  2. THE LINE. Five relationships, five distinct decorations at the OWNING end —
//     hollow triangle (inherits), dashed + hollow triangle (implements), filled
//     diamond (composition: the part dies with the whole), hollow diamond
//     (aggregation: it outlives it), open arrow (uses). The head is the fact. A model
//     that says "composition" and gets a plain arrow has been silently overruled.
//
// LAYOUT is tiers from the graph — longest path from the roots — so a parent is always
// above its children and every relationship reads downward. Four properties make that
// safe rather than lucky:
//   · a line between ADJACENT rows runs from a top face to a bottom face, so the whole
//     segment lives inside the gutter between them, and no box does. Nothing can be
//     crossed because there is nothing there to cross;
//   · a line spanning MORE rows is tried straight, tested against every box, and sent
//     round an empty margin column only when the straight run really would hit one;
//   · a cycle cannot hang the tier pass and cannot flatten the diagram either: its back
//     edge is found by DFS and taken out of the layering, so the rest of the graph keeps
//     its proper depth and one line is simply drawn pointing back up, with an Adjustment
//     saying which. A depth cap catches whatever is left;
//   · several children of one parent dock at spread-out points along the parent's bottom
//     edge, because three triangles arriving at one point is three triangles drawn on
//     top of each other, and the reader counts one.
import {
  BBox, CANVAS_H, CANVAS_W, body, clamp, figure, fillOf, lineWidth, n, nid, pt, strokeOf, tex,
  wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, clip, labelled, list, obj, optStr,
} from './types.js';

export const REL_KINDS = ['inherits', 'implements', 'composition', 'aggregation', 'uses'] as const;
export type RelKind = typeof REL_KINDS[number];

export interface ClassBox {
  name: string;
  /** `interface` / `abstract`, printed as `<<interface>>` above the name. '' for none. */
  stereotype: string;
  /** Fields and method signatures, one per line under the rule. */
  members: string[];
  /** Members the caps hid, shown as a trailing "...". Derived; whatever the model sent is ignored. */
  omitted: number;
  /** Row band, longest path from a root. Derived by `parse`; `emit` never recomputes it. */
  tier: number;
}

export interface Relation {
  /** Index of the end WITHOUT the decoration, drawn below. See `naturalise()`. */
  from: number;
  /** Index of the decorated end, drawn above. See `naturalise()`. */
  to: number;
  kind: RelKind;
  /** A role or multiplicity ("1..*"), or '' for none. */
  label: string;
}

export interface ClassesSpec {
  classes: ClassBox[];
  relations: Relation[];
}

const MIN_CLASSES = 2;
const MAX_CLASSES = 7;
/** Past five signatures a box is a source listing, and the reader stops reading it. */
const MAX_MEMBERS = 5;
const MAX_RELATIONS = 10;
/** Rows of inheritance. A fifth tier of two-line boxes runs off the bottom of the canvas. */
const MAX_TIERS = 4;
/**
 * Boxes side by side before a tier is split into balanced sub-rows.
 *
 * Five, not four, and it was four first. An interface with five implementors is an
 * ordinary thing to draw, and splitting it into 3+2 pushes the two on the second sub-row
 * onto detours round the outside of the whole figure — a much worse picture than five
 * slightly narrower boxes in one honest row.
 */
const ROW_MAX = 5;

// ── Geometry constants ───────────────────────────────────────────────────────
// Measured at \small / \scriptsize the same way the kit's tables were: the point is
// that a rule is never drawn through a descender and a box is never shorter than the
// lines inside it.
const PAD_X = 0.24;    // box side padding
const PAD_Y = 0.15;    // above the stereotype / below the name
const NAME_LH = 0.40;  // \small\bfseries line
const MEM_LH = 0.31;   // \scriptsize member line
const ST_LH = 0.30;    // \scriptsize stereotype line
const RULE_PAD = 0.12; // rule down to the first member
const GAP_X = 0.74;    // between boxes in a row; tightened on a dense row, see gapX
const MAX_W = 13.6;    // kept under CANVAS_W so a figure is never shrunk purely for width
/**
 * Height at which members start being hidden. CANVAS_H/0.8, i.e. we accept being scaled
 * to 80% rather than throw away a compartment — a four-level chain drawn a little small
 * still says everything, and one with its members deleted does not.
 */
const H_BUDGET = CANVAS_H / 0.8;

// ── Local width correction ───────────────────────────────────────────────────
// kit's lineWidth() charges every `\command{}` escape one narrow glyph, and unescapes
// `\{` back to a `{` it then counts as narrow punctuation. That is right for
// `\textbackslash{}` and about half of what `<` `>` `#` `&` `{` `}` really occupy at
// \small — which matters here more than elsewhere, because this form's two signature
// strings are `<<interface>>` (four such escapes) and member lines full of `#`/`+`/`-`
// visibility markers. Measured against a compile of the worst case a label can be: a
// name made of braces set ~0.3cm wider than the estimate and touched its own frame.
// Corrected here rather than in kit.ts, which eighteen other forms are sized against.
const WIDE_ESC = /\\(textgreater|textless|textbar|textasciitilde|textasciicircum)\{\}|\\[&%$#_{}]/g;
const raw = (l: string) => lineWidth(l) + 0.085 * (l.match(WIDE_ESC)?.length ?? 0);
/** \small\bfseries — bold sets about 7% wide of the roman metrics the kit measured. */
const wBold = (l: string) => raw(l) * 1.07;
/** \scriptsize. The kit's 0.8 scale is Computer Modern's nominal ratio; the optical size is ~0.87. */
const wTiny = (l: string) => raw(l) * 0.87;

/**
 * Break a token wider than the column it must live in.
 *
 * Adapted from compare.ts, and needed for the same reason with worse inputs: class
 * names and method signatures are single unbreakable words. `wrap()` cannot break
 * `PaymentStrategy`, so without this it lands on one line and hangs straight out of its
 * own frame. Cutting at a camelCase hump gives `Payment / Strategy`, which is the name
 * on two lines rather than `PaymentStrat...`, which is a different name.
 */
const SEP = /[_\-/.,:;=+|()[\]]/;
function chop(src: unknown, maxCm: number, w: (s: string) => number): string {
  return String(src ?? '').split(' ').map((word) => {
    if (w(tex(word)) <= maxCm) return word;
    const out: string[] = [];
    let cur = '';
    for (const ch of word) {
      if (cur && w(tex(cur + ch)) > maxCm) {
        const cut = [...cur].reduce((best, c, k) => (
          SEP.test(c) ? k + 1                                               // after a separator
            : (k > 0 && /[A-Z]/.test(c) && /[a-z0-9]/.test(cur[k - 1])) ? k  // before a hump
              : best), -1);
        // A cut in the first half wastes more of the line than the ugly break saves.
        if (cut >= cur.length * 0.5) { out.push(cur.slice(0, cut)); cur = cur.slice(cut) + ch; }
        else { out.push(cur); cur = ch; }
      } else cur += ch;
    }
    if (cur) out.push(cur);
    return out.join(' ');
  }).join(' ');
}

/**
 * Trim an ALREADY-ESCAPED line until it fits, marking the cut.
 *
 * Token-wise, not character-wise, and that is the whole reason this exists: `>` escapes
 * to `\textgreater{}`, and a trim that lands in the middle of it emits `\textgrea`,
 * which is an undefined control sequence and takes the entire figure down. So the line
 * is walked as escapes-or-characters and only ever cut between two of them.
 */
const TOKENS = /\\[A-Za-z]+\{\}|\\[^A-Za-z]|[\s\S]/g;
function hardTrim(escaped: string, maxCm: number, w: (s: string) => number): string {
  if (w(escaped) <= maxCm) return escaped;
  let out = '';
  for (const t of escaped.match(TOKENS) ?? []) {
    if (w(`${out}${t}\\,...`) > maxCm) break;
    out += t;
  }
  return `${out}\\,...`;
}

/**
 * One escaped line for a member signature, guaranteed to fit.
 *
 * A member gets one line and no wrapping: `+park(v): Ticket` broken across two lines
 * under a left-aligned compartment reads as two members rather than one.
 */
const fitOne = (src: unknown, maxCm: number, w: (s: string) => number) =>
  hardTrim(tex(src), maxCm, w);

/**
 * `<<interface>>`, built from OUR guillemets and the model's word.
 *
 * The guillemets are composed here rather than taken from the model because a `>` that
 * reaches LaTeX unescaped typesets as `¿` — the exact bug that shipped "Inside ¡script¿
 * Tag" to readers. So any `<`/`>` the model wrapped its own stereotype in is stripped,
 * and the marks are re-added as `\textless{}`/`\textgreater{}`, which really do print.
 */
const stereoLine = (s: string) =>
  `\\textless{}\\textless{}${tex(s)}\\textgreater{}\\textgreater{}`;

// ── Parse ────────────────────────────────────────────────────────────────────

/** Loose key for matching a relation's from/to against a class name. */
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * The vocabulary a model reaches for instead of the five tokens.
 *
 * Worth the table: "extends" and "has-a" are what the curriculum's own prose says, and
 * a form that answers them with the `uses` fallback draws a plain arrow where the whole
 * point was a filled diamond — wrong, and wrong in a way that looks deliberate.
 */
const KIND_ALIAS: Record<string, RelKind> = {
  extends: 'inherits', extend: 'inherits', inherit: 'inherits', inheritance: 'inherits',
  isa: 'inherits', subclass: 'inherits', subclassof: 'inherits', derives: 'inherits',
  generalization: 'inherits', generalisation: 'inherits', specializes: 'inherits',
  implement: 'implements', realizes: 'implements', realises: 'implements',
  realization: 'implements', realisation: 'implements', conformsto: 'implements',
  compose: 'composition', composes: 'composition', composedof: 'composition',
  owns: 'composition', ownedby: 'composition', hasa: 'composition', partof: 'composition',
  contains: 'composition', consistsof: 'composition',
  aggregate: 'aggregation', aggregates: 'aggregation', holds: 'aggregation',
  collects: 'aggregation', references: 'aggregation', hasmany: 'aggregation',
  use: 'uses', usedby: 'uses', depends: 'uses', dependson: 'uses', dependency: 'uses',
  association: 'uses', associates: 'uses', calls: 'uses', knows: 'uses', creates: 'uses',
};

/** Resolve a kind token, then its first word, then fall back — an enum typo costs a head, not a figure. */
function readKind(v: unknown): RelKind {
  const norm = (s: string) => s.toLowerCase().replace(/[\s_\-.]+/g, '');
  const whole = norm(String(v ?? ''));
  const first = norm(String(v ?? '').trim().split(/\s+/)[0] ?? '');
  for (const cand of [whole, first]) {
    const hit = REL_KINDS.find((k) => k === cand);
    if (hit) return hit;
    if (KIND_ALIAS[cand]) return KIND_ALIAS[cand];
  }
  return 'uses';
}

/**
 * Rows from the relationship graph: longest path from a root, over a graph with its
 * cycles broken first.
 *
 * Breaking cycles BEFORE layering is the whole trick, and doing it the other way round
 * is a real bug I wrote first: relaxing a clamped longest path over a cyclic graph
 * terminates fine, but it drags every class the cycle can reach down onto the last row
 * with it — "OrderService uses InventoryService uses OrderService" flattened a
 * three-class diagram into one row of three, including the composition that had nothing
 * to do with the loop. A cycle has no top, so exactly one of its lines has to be the one
 * that reads the wrong way up; a DFS back edge picks that one and every other tier stays
 * honest. The line is still drawn — with its proper head, pointing up.
 *
 * The clamp then only handles the other case, a chain deeper than the canvas: tiers
 * cannot exceed MAX_TIERS-1 and only ever rise, so the relaxation performs at most
 * N × (MAX_TIERS-1) increases in total and the loop is bounded by construction.
 */
function assignTiers(classes: ClassBox[], relations: Relation[], adj: Adjustment[]): void {
  const N = classes.length;
  const cap = MAX_TIERS - 1;
  // The graph as drawn: `to` is the parent/owner and sits one row above `from`.
  const kids: number[][] = classes.map(() => []);
  relations.forEach((rel, i) => kids[rel.to].push(i));

  const colour = new Array<number>(N).fill(0);   // 0 unseen, 1 on the stack, 2 done
  const back: number[] = [];
  const descend = (v: number) => {
    colour[v] = 1;
    for (const ei of kids[v]) {
      const c = relations[ei].from;
      if (colour[c] === 1) back.push(ei);
      else if (colour[c] === 0) descend(c);
    }
    colour[v] = 2;
  };
  // Roots first: entering a chain halfway along would call its first edge the back edge.
  const isChild = new Set(relations.map((rel) => rel.from));
  for (let v = 0; v < N; v++) if (!isChild.has(v) && !colour[v]) descend(v);
  for (let v = 0; v < N; v++) if (!colour[v]) descend(v);

  const dropped = new Set(back);
  const edges = relations
    .map((rel, i) => [rel.to, rel.from, i] as const)
    .filter(([, , i]) => !dropped.has(i));

  const tier = new Array<number>(N).fill(0);
  const limit = N * MAX_TIERS + 4;
  for (let pass = 0, changed = true; changed && pass < limit; pass++) {
    changed = false;
    for (const [up, down] of edges) {
      const want = Math.min(cap, tier[up] + 1);
      if (tier[down] < want) { tier[down] = want; changed = true; }
    }
  }

  // Rank-compress: the clamp piles classes onto the cap and leaves the rows between
  // empty, and three empty bands of whitespace is not a diagram of anything.
  const used = [...new Set(tier)].sort((a, b) => a - b);
  const rank = new Map(used.map((t, i) => [t, i]));
  classes.forEach((c, i) => { c.tier = rank.get(tier[i]) as number; });

  if (back.length) {
    const one = relations[back[0]];
    adj.push({
      field: 'relations',
      note: `"${classes[one.from].name}" and "${classes[one.to].name}" close a cycle, so neither can be `
        + `above the other — drew ${back.length} relation(s) pointing back up the diagram`,
    });
  }
  const flat = relations.filter((rel) => classes[rel.from].tier === classes[rel.to].tier);
  if (flat.length) {
    adj.push({
      field: 'relations',
      note: `the hierarchy is deeper than the ${MAX_TIERS} rows the canvas holds — merged the deepest classes `
        + `onto the last row, so ${flat.length} relation(s) are drawn sideways instead of downward`,
    });
  }
}

/**
 * Put a relation into the geometry's convention: `to` is the decorated end and is drawn
 * above `from`.
 *
 * The model is asked for relations as English sentences — "from kind to" — because that
 * is the only phrasing it gets right unprompted. But English puts the two containment
 * kinds the other way round from the other three. "CardPayment implements
 * PaymentStrategy" names the child first; "ParkingLot composition Level" names the
 * OWNER first, and it is the owner that carries the diamond and belongs on top.
 *
 * Asking the model to invert those two itself is how the first pass produced a diagram
 * asserting that StripeSDK is composed of its own adapter. So it is inverted here,
 * once, where it is a single line and cannot be forgotten.
 */
function naturalise(rel: Relation): Relation {
  if (rel.kind === 'composition' || rel.kind === 'aggregation') {
    const t = rel.from; rel.from = rel.to; rel.to = t;
  }
  return rel;
}

/**
 * A class the model marked as an interface or an abstract base. Such a class is
 * essentially never the CHILD of a generalization, which is what makes it a reliable
 * signal for spotting one that arrived pointing backwards.
 */
const isAbstractish = (c: ClassBox) =>
  /^(interface|abstract|protocol|trait|base|abc)$/i.test(c.stereotype.trim());

/** "1", "0..1", "1..*", "*" — a count, as opposed to a role name like "owns". */
const MULTIPLICITY = /^[\d*n]+(\s*\.\.\s*[\d*n]+)?$/;

function parse(spec: unknown): ParseResult<ClassesSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(spec);

  let items: unknown[];
  try {
    items = list(r.classes ?? r.boxes ?? r.entities ?? r.types ?? r.nodes,
      'classes', MIN_CLASSES, MAX_CLASSES, adjustments);
  } catch {
    // `list`'s message is accurate but never says what to send. This is the mistake
    // worth prompt words: one box is a definition, not a structure.
    throw new SpecError(`"classes" needs ${MIN_CLASSES} to ${MAX_CLASSES} entries, each `
      + '{"name":"CardPayment","stereotype":"","members":["+pay(amount)"]}. '
      + 'One class on its own has no relationships to draw — use stack or flow for a single thing.');
  }

  let classes: ClassBox[] = items.map((it) => {
    const { label, rec } = labelled(it, 'classes');
    const memberSrc = [rec.members, rec.fields, rec.attributes, rec.methods, rec.operations, rec.items]
      .filter(Array.isArray).flat() as unknown[];
    const members = memberSrc
      .map((m) => optStr(typeof m === 'object' ? obj(m).label ?? obj(m).name ?? obj(m).signature : m, 30))
      .filter(Boolean);
    return {
      name: clip(label, 52),
      // Whatever the model wrapped it in, the guillemets are ours — see stereoLine().
      stereotype: optStr(rec.stereotype ?? rec.stereo ?? rec.tag ?? rec.marker, 22).replace(/[<>«»]/g, '').trim(),
      members: members.slice(0, MAX_MEMBERS),
      omitted: Math.max(0, members.length - MAX_MEMBERS),
      tier: 0,
    };
  });
  const hidden = classes.reduce((s, c) => s + c.omitted, 0);
  if (hidden) {
    adjustments.push({
      field: 'classes[].members',
      note: `${MAX_MEMBERS} members per class is all that stays readable — hid ${hidden} and marked the compartment "..."`,
    });
  }

  // Two boxes with one name make "from" ambiguous, and the reader cannot tell them
  // apart either. Not fatal — both are still drawn — but the caller should know the
  // relations may have attached to the wrong one.
  const dupes = classes.map((c) => key(c.name)).filter((k, i, a) => a.indexOf(k) !== i);
  if (dupes.length) {
    adjustments.push({
      field: 'classes[].name',
      note: `${dupes.length} class name(s) repeat — every "from"/"to" naming one resolved to the first`,
    });
  }

  // ── Relations ─────────────────────────────────────────────────────────────
  const rawRels = r.relations ?? r.relationships ?? r.edges ?? r.links ?? r.associations ?? r.arrows;
  const names = classes.map((c) => `"${c.name}"`).join(', ');
  if (!Array.isArray(rawRels) || !rawRels.length) {
    throw new SpecError('"relations" is required: a list of {"from","to","kind"}, kind one of '
      + `${REL_KINDS.join(' | ')}. Write each one as an English sentence: "from" "kind" "to" — `
      + `"CardPayment implements PaymentStrategy", "ParkingLot composition Level". `
      + `(copy a class "name" exactly — one of: ${names}). Without them these are ${classes.length} `
      + 'unrelated boxes, not a class diagram.');
  }

  const byKey = new Map<string, number>();
  classes.forEach((c, i) => { if (!byKey.has(key(c.name))) byKey.set(key(c.name), i); });
  /** Resolve one endpoint: the name, an index (0- or 1-based), or an unambiguous prefix. */
  const resolve = (v: unknown, field: string): number => {
    const s = String(v ?? '').trim();
    const k = key(s);
    if (k && byKey.has(k)) return byKey.get(k) as number;
    if (/^\d+$/.test(s)) {
      const i = parseInt(s, 10);
      if (i >= 0 && i < classes.length) return i;
      if (i - 1 >= 0 && i - 1 < classes.length) return i - 1;
    }
    if (k.length >= 3) {
      const hits = [...byKey.entries()].filter(([kk]) => kk.startsWith(k) || k.startsWith(kk));
      if (hits.length === 1) return hits[0][1];
    }
    throw new SpecError(`"${field}" is ${s ? `"${s}"` : 'missing'}, which is not one of the classes. `
      + `Copy a class "name" exactly — one of: ${names}.`);
  };

  const given = list(rawRels, 'relations', 1, MAX_RELATIONS, adjustments);
  const wanted: Relation[] = given.map((it, i) => {
    const rec = obj(it);
    return {
      from: resolve(rec.from ?? rec.source ?? rec.child ?? rec.a ?? rec.src, `relations[${i}].from`),
      to: resolve(rec.to ?? rec.target ?? rec.parent ?? rec.b ?? rec.dst, `relations[${i}].to`),
      kind: readKind(rec.kind ?? rec.type ?? rec.relation ?? rec.rel),
      label: optStr(rec.label ?? rec.role ?? rec.multiplicity ?? rec.cardinality ?? rec.note, 18),
    };
  }).map(naturalise);

  const seen = new Map<string, Relation>();
  let loops = 0, repeats = 0;
  for (const rel of wanted) {
    if (rel.from === rel.to) { loops++; continue; }
    const k = `${rel.from}>${rel.to}:${rel.kind}`;
    const prev = seen.get(k);
    if (!prev) seen.set(k, rel);
    else { if (!prev.label && rel.label) prev.label = rel.label; repeats++; }
  }
  if (loops) {
    adjustments.push({ field: 'relations', note: `dropped ${loops} relation(s) whose "from" and "to" are the same class` });
  }
  if (repeats) {
    adjustments.push({ field: 'relations', note: `${repeats} relation(s) repeated a from/to/kind triple — drew each line once` });
  }
  const relations = [...seen.values()];

  // ── Three repairs for what the model actually sends ──────────────────────────
  // Not defensiveness for its own sake. Each of these was in the first three class
  // diagrams a 7B drew for this curriculum, and each one makes the picture state
  // something false rather than merely ugly — which is the only kind of wrong worth
  // spending code on down here.

  // 1. A generalization pointing backwards. The model wrote "PaymentStrategy
  //    implements Adapter", which puts the interface UNDERNEATH its implementor with
  //    the hollow triangle on the wrong box: the figure then asserts the exact
  //    opposite of the lesson beside it. An <<interface>> or <<abstract>> class is
  //    essentially never the child, so when exactly one end carries that mark, that
  //    end is the parent and the relation arrived reversed.
  let flipped = 0;
  for (const rel of relations) {
    if (rel.kind !== 'inherits' && rel.kind !== 'implements') continue;
    if (isAbstractish(classes[rel.from]) && !isAbstractish(classes[rel.to])) {
      const t = rel.from; rel.from = rel.to; rel.to = t;
      flipped++;
    }
  }
  if (flipped) {
    adjustments.push({
      field: 'relations[].from/to',
      note: `turned ${flipped} generalization(s) around — the <<interface>>/<<abstract>> end is the parent, `
        + 'so it belongs at "to", above the class that realises it',
    });
  }

  // 2. "1..*" hung on an inheritance arrow. Multiplicity counts how many instances
  //    take part in an association; a subclass IS-A its parent exactly once, so the
  //    number is not a fact about anything and the reader loses a beat trying to make
  //    it mean something. A role NAME on a generalization is unusual but legal, so
  //    only digits and stars are removed.
  let uncounted = 0;
  for (const rel of relations) {
    if ((rel.kind === 'inherits' || rel.kind === 'implements') && MULTIPLICITY.test(rel.label.trim())) {
      rel.label = '';
      uncounted++;
    }
  }
  if (uncounted) {
    adjustments.push({
      field: 'relations[].label',
      note: `dropped ${uncounted} multiplicity label(s) from generalizations — a subclass is its parent once, `
        + 'so the count states nothing',
    });
  }

  // 3. A box with no line touching it. In a class diagram the relationships ARE the
  //    content, so an unattached class is a word with no sentence: it lands in a
  //    corner of the canvas and sends the reader hunting for the line that was never
  //    there. Dropped — but never below the minimum, and never all of them, because a
  //    model that sent no usable relations at all should fail loudly instead.
  const attached = new Set<number>();
  for (const rel of relations) { attached.add(rel.from); attached.add(rel.to); }
  if (attached.size >= MIN_CLASSES && attached.size < classes.length) {
    const orphans = classes.filter((_, i) => !attached.has(i)).map((c) => c.name);
    const keep = classes.map((_, i) => i).filter((i) => attached.has(i));
    const remap = new Map(keep.map((old, now) => [old, now] as const));
    classes = keep.map((i) => classes[i]);
    for (const rel of relations) {
      rel.from = remap.get(rel.from) as number;
      rel.to = remap.get(rel.to) as number;
    }
    adjustments.push({
      field: 'classes',
      note: `dropped ${orphans.length} class(es) nothing connects to (${orphans.join(', ')}) — `
        + 'an unattached box states none of what a class diagram is for',
    });
  }

  assignTiers(classes, relations, adjustments);
  const out: ClassesSpec = { classes, relations };

  // Layout is deterministic and cheap, so run it here purely to learn what the geometry
  // had no room for. Any other arrangement means a member line or a multiplicity
  // vanishing from the picture with nothing anywhere saying it did.
  const probe = layout(out);
  for (const lost of probe.droppedLabels) {
    adjustments.push({ field: 'relations[].label', note: `dropped "${lost}" — no clear space beside that line` });
  }
  if (probe.trimmed) {
    adjustments.push({
      field: 'classes[].members',
      note: `hid ${probe.trimmed} member line(s) and marked those compartments "..." — the boxes did not fit the canvas height`,
    });
  }

  return { spec: out, adjustments };
}

// ── Geometry ─────────────────────────────────────────────────────────────────
// Local, and sampled rather than solved: an elbow through the margin and a straight
// descent then answer "does this cross a box" through the same three lines of code.

interface Pt { x: number; y: number }
/** Centre plus FULL extents, matching BBox.addRect so the two never disagree. */
interface Rect { x: number; y: number; w: number; h: number }

const overlaps = (a: Rect, b: Rect, pad = 0) =>
  Math.abs(a.x - b.x) < (a.w + b.w) / 2 + pad && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + pad;

/** Sample a polyline, so every route is testable and measurable by the same code. */
function walk(ps: Pt[], per = 14): Pt[] {
  const out: Pt[] = [ps[0]];
  for (let i = 1; i < ps.length; i++) {
    for (let s = 1; s <= per; s++) {
      out.push({ x: ps[i - 1].x + (ps[i].x - ps[i - 1].x) * s / per, y: ps[i - 1].y + (ps[i].y - ps[i - 1].y) * s / per });
    }
  }
  return out;
}

/** Unit normal, left of travel, at sample `i`. */
function normalAt(ps: Pt[], i: number): Pt {
  const a = ps[Math.max(0, i - 1)], b = ps[Math.min(ps.length - 1, i + 1)];
  const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
  return { x: -dy / L, y: dx / L };
}

/**
 * The five heads, and they ARE the information.
 *
 * All five are arrows.meta tips at the `to` end, which is why `to` is documented as the
 * parent/owner rather than "the second one": the decoration has to land on the class the
 * relationship is ABOUT. `fill=figpaper` rather than `open` on the hollow shapes, because
 * an unfilled tip lets the line it terminates show straight through it, and a triangle
 * with a line drawn through it is not the hollow triangle a reader was taught.
 */
const HEAD: Record<RelKind, { tip: string; dash: string }> = {
  inherits: { tip: 'Triangle[length=6pt, width=6.5pt, fill=figpaper]', dash: '' },
  implements: { tip: 'Triangle[length=6pt, width=6.5pt, fill=figpaper]', dash: ', dash pattern=on 3pt off 2.2pt' },
  composition: { tip: 'Diamond[length=8pt, width=5.5pt]', dash: '' },
  aggregation: { tip: 'Diamond[length=8pt, width=5.5pt, fill=figpaper]', dash: '' },
  uses: { tip: 'Stealth[length=5pt, width=4pt]', dash: '' },
};

interface Placed {
  c: ClassBox;
  row: number;
  nameLines: string[];
  stereo: string;
  memLines: string[];
  w: number;
  h: number;
  headH: number;   // top of box down to the compartment rule
  x: number;
  top: number;
}

type Face = 'north' | 'south';
interface Route {
  rel: Relation;
  kind: 'direct' | 'lane' | 'margin';
  fromFace: Face;
  toFace: Face;
  /** Sort key for the docking slot at each end: who is this line coming from, horizontally. */
  fromKey: number;
  toKey: number;
  /** Margin column x, for `margin` routes. */
  xM: number;
  fromX: number;
  toX: number;
  pts: Pt[];
}

// ── Layout ───────────────────────────────────────────────────────────────────
/**
 * Everything geometric in one deterministic pass: `emit` draws what comes back and
 * `parse` reads only what was dropped. Total by construction — it must never throw,
 * because parse calls it on a spec it has already declared valid.
 */
function layout(spec: ClassesSpec): {
  lines: string[]; size: { w: number; h: number }; droppedLabels: string[]; trimmed: number;
} {
  const { classes, relations } = spec;
  const N = classes.length;
  const droppedLabels: string[] = [];

  // ── Rows ──────────────────────────────────────────────────────────────────
  // Tiers come from parse; a tier wider than ROW_MAX is split into balanced sub-rows,
  // because five class boxes side by side do not fit 14cm at a legible size and three
  // over two do. Sub-rows are real rows to everything below — which is what stops a
  // line from the tier above being drawn through the first sub-row to reach the second.
  const tiers = [...new Set(classes.map((c) => c.tier))].sort((a, b) => a - b);
  const rows: number[][] = [];
  for (const t of tiers) {
    const idx = classes.map((c, i) => (c.tier === t ? i : -1)).filter((i) => i >= 0);
    const per = Math.ceil(idx.length / Math.ceil(idx.length / ROW_MAX));
    for (let s = 0; s < idx.length; s += per) rows.push(idx.slice(s, s + per));
  }
  const rowOf = new Array<number>(N).fill(0);
  rows.forEach((row, r) => row.forEach((i) => { rowOf[i] = r; }));

  // ── Measure ───────────────────────────────────────────────────────────────
  // The widest row decides how narrow every box may be, and only then is text wrapped.
  // Wrapping before the budget is known is how a name ends up wider than its own frame.
  const across = Math.max(...rows.map((row) => row.length));
  // A dense row spends its gutters on nothing; giving them back to the boxes is what
  // keeps a five-wide row of class names wrapping rather than being truncated.
  const gapX = across >= 5 ? 0.58 : GAP_X;
  const maxBoxW = clamp((MAX_W - gapX * (across - 1)) / across, 2.0, 4.4);
  const textW = maxBoxW - 2 * PAD_X;

  const ms: Placed[] = classes.map((c, i) => {
    // chop() first so a single camelCase word can wrap at all, wrapCapped() to two lines,
    // then a hard character trim as the floor — a name is never allowed out of its frame.
    const nameLines = wrapCapped(chop(c.name, textW, wBold), textW, 2)
      .map((l) => hardTrim(l, textW, wBold));
    const stereo = c.stereotype ? stereoLine(clip(c.stereotype, 18)) : '';
    const memLines = c.members.map((m) => fitOne(chop(m, textW, wTiny), textW, wTiny));
    if (c.omitted > 0) memLines.push(tex('...'));
    const w = Math.max(1.5, Math.min(maxBoxW, Math.max(
      ...nameLines.map(wBold),
      wTiny(stereo),
      ...memLines.map(wTiny),
      0,
    ) + 2 * PAD_X));
    return {
      c, row: rowOf[i], nameLines, stereo, memLines,
      w, h: 0, headH: 0, x: 0, top: 0,
    };
  });

  /** Compartment heights from the line counts. Re-run whenever a member is hidden. */
  const resize = () => {
    for (const m of ms) {
      m.headH = PAD_Y + (m.stereo ? ST_LH : 0) + NAME_LH * Math.max(1, m.nameLines.length) + PAD_Y;
      m.h = m.headH + (m.memLines.length ? RULE_PAD + MEM_LH * m.memLines.length + PAD_Y : 0);
    }
  };
  resize();

  // One width per ROW. Boxes side by side are what the eye compares, and a row of
  // near-but-not-quite equal boxes reads as sloppy rather than as measured.
  for (const row of rows) {
    const w = Math.max(...row.map((i) => ms[i].w));
    for (const i of row) ms[i].w = w;
  }

  // ── Gutters ───────────────────────────────────────────────────────────────
  const labLines = relations.map((rel) => (rel.label ? wrapCapped(rel.label, 1.9, 2, 'scriptsize') : []));
  const labW = labLines.map((l) => (l.length ? Math.max(...l.map(wTiny)) + 0.16 : 0));
  const labH = labLines.map((l) => (l.length ? 0.3 * l.length + 0.14 : 0));
  const sameRow = relations.filter((rel) => rowOf[rel.from] === rowOf[rel.to]).length;
  const gapY = Math.max(1.2, Math.max(0, ...labH) + 0.7, 0.5 + 0.34 * sameRow);

  // ── Hide members until the stack fits ─────────────────────────────────────
  // Height, unlike width, cannot be solved by wrapping: five rows of five-signature
  // boxes is 17cm however narrow the text is. So the deepest compartment gives up its
  // last line, repeatedly, and says "..." where it stopped. `parse` reports the count.
  const rowH = () => rows.map((row) => Math.max(...row.map((i) => ms[i].h)));
  const totalH = () => rowH().reduce((a, b) => a + b, 0) + gapY * (rows.length - 1);
  let trimmed = 0;
  for (let guard = 0; guard < N * MAX_MEMBERS + 2 && totalH() > H_BUDGET; guard++) {
    const heights = rowH();
    const tall = heights.indexOf(Math.max(...heights));
    // Only inside the tallest row: shortening any other row buys no height at all.
    const victim = rows[tall]
      .filter((i) => ms[i].memLines.length > 1)
      .sort((a, b) => ms[b].memLines.length - ms[a].memLines.length)[0];
    if (victim === undefined) break;
    ms[victim].memLines.pop();
    ms[victim].memLines[ms[victim].memLines.length - 1] = tex('...');
    trimmed++;
    resize();
  }

  // ── Order and place ───────────────────────────────────────────────────────
  // Barycentre sweeps: a class sits over the average x of its neighbours in the row
  // above, then the row above is re-ordered over its children, and so on. Cheap and
  // enough at seven nodes — it is what turns "two implementors on opposite ends of the
  // row with their lines crossing" into two lines that do not.
  const nbr: number[][] = classes.map(() => []);
  for (const rel of relations) { nbr[rel.from].push(rel.to); nbr[rel.to].push(rel.from); }

  const place = () => {
    for (const row of rows) {
      const total = row.reduce((s, i) => s + ms[i].w, 0) + gapX * (row.length - 1);
      let cur = -total / 2;
      for (const i of row) { ms[i].x = cur + ms[i].w / 2; cur += ms[i].w + gapX; }
    }
  };
  place();
  for (let pass = 0; pass < 4; pass++) {
    const down = pass % 2 === 0;
    const order = rows.map((_, r) => (down ? r : rows.length - 1 - r));
    for (const r of order) {
      const ref = r + (down ? -1 : 1);
      if (ref < 0 || ref >= rows.length) continue;
      const inRef = new Set(rows[ref]);
      const cur = rows[r];
      const keyOf = new Map(cur.map((i) => {
        const ns = nbr[i].filter((j) => inRef.has(j));
        return [i, ns.length ? ns.reduce((s, j) => s + ms[j].x, 0) / ns.length : ms[i].x];
      }));
      rows[r] = cur
        .map((i, k) => ({ i, k }))
        .sort((a, b) => (keyOf.get(a.i) as number) - (keyOf.get(b.i) as number) || a.k - b.k)
        .map((e) => e.i);
      place();
    }
  }

  const heights = rowH();
  const rowTop: number[] = [0];
  for (let r = 1; r < rows.length; r++) rowTop[r] = rowTop[r - 1] - heights[r - 1] - gapY;
  for (const m of ms) m.top = rowTop[m.row];

  const boxes: Rect[] = ms.map((m) => ({ x: m.x, y: m.top - m.h / 2, w: m.w, h: m.h }));
  const xL = Math.min(...boxes.map((b) => b.x - b.w / 2));
  const xR = Math.max(...boxes.map((b) => b.x + b.w / 2));
  const rowBot = (r: number) => rowTop[r] - heights[r];
  /** Mid-gutter above row r. Only ever asked for r >= 1. */
  const gutterAbove = (r: number) => (rowBot(r - 1) + rowTop[r]) / 2;

  // ── Route every relation ──────────────────────────────────────────────────
  // Which shape applies is decided by ROW distance, never by tier — a sub-row split is
  // exactly the case where two classes one tier apart are two rows apart, with a whole
  // row of boxes in between to be drawn through.
  /** Does a straight run between these two points pass through a box it does not end at? */
  const clear = (a: Pt, b: Pt, skip: number[]) => {
    const pts = walk([a, b], 34);
    return !boxes.some((box, i) => !skip.includes(i) && pts.some((p) => overlaps({ x: p.x, y: p.y, w: 0, h: 0 }, box, 0.14)));
  };
  const face = (i: number, f: Face) => (f === 'north' ? ms[i].top : ms[i].top - ms[i].h);

  let laneN = 0;
  const routes: Route[] = relations.map((rel) => {
    const rf = rowOf[rel.from], rt = rowOf[rel.to];
    const fx = ms[rel.from].x, tx = ms[rel.to].x;
    const base = { rel, xM: 0, fromX: 0, toX: 0, pts: [] as Pt[] };
    // Adjacent rows: the segment runs from a top face to a bottom face, so it lives
    // entirely inside the gutter between the two rows, and no box does. Always safe.
    if (rt === rf - 1) return { ...base, kind: 'direct' as const, fromFace: 'north' as Face, toFace: 'south' as Face, fromKey: tx, toKey: fx };
    if (rt === rf + 1) return { ...base, kind: 'direct' as const, fromFace: 'south' as Face, toFace: 'north' as Face, fromKey: tx, toKey: fx };
    if (rt === rf) {
      // Same row, so nobody is above anybody: down into the gutter, across, back up.
      return { ...base, kind: 'lane' as const, fromFace: 'south' as Face, toFace: 'south' as Face, fromKey: tx, toKey: fx, xM: laneN++ };
    }
    // Further than one row apart. A straight run is much easier to read than a detour,
    // so it is TRIED first and only rejected when it actually crosses something — which
    // is what keeps a class two rows down from being sent all the way round the outside
    // when the corridor between two boxes was empty the whole time.
    const up = rt < rf;
    const fromFace: Face = up ? 'north' : 'south';
    const toFace: Face = up ? 'south' : 'north';
    const straight = clear(
      { x: fx, y: face(rel.from, fromFace) }, { x: tx, y: face(rel.to, toFace) }, [rel.from, rel.to],
    );
    const side = (fx + tx) / 2 >= 0 ? 1 : -1;
    return {
      ...base,
      kind: straight ? 'direct' as const : 'margin' as const,
      fromFace, toFace,
      // A detour leaves through the margin, so it docks at the outer edge of its face.
      fromKey: straight ? tx : side * 1e3,
      toKey: straight ? fx : side * 1e3,
      xM: side,
    };
  });

  // ── Docking ───────────────────────────────────────────────────────────────
  // Three children of one parent all arriving at its centre means three triangles drawn
  // on top of each other, and the reader counts one. So each face's arrivals are sorted
  // by where they come from and spread across the face.
  // Two independent pools per class: what leaves the top and what arrives at the bottom.
  for (const face of ['north', 'south'] as Face[]) {
    ms.forEach((m, i) => {
      const here = routes.filter((rt) => (rt.rel.from === i && rt.fromFace === face) || (rt.rel.to === i && rt.toFace === face));
      const sorted = here.sort((a, b) => {
        const ka = a.rel.from === i && a.fromFace === face ? a.fromKey : a.toKey;
        const kb = b.rel.from === i && b.fromFace === face ? b.fromKey : b.toKey;
        return ka - kb;
      });
      const step = Math.min(0.5, (m.w - 0.36) / Math.max(1, sorted.length));
      sorted.forEach((rt, k) => {
        const x = m.x + (k - (sorted.length - 1) / 2) * step;
        if (rt.rel.from === i && rt.fromFace === face) rt.fromX = x;
        if (rt.rel.to === i && rt.toFace === face) rt.toX = x;
      });
    });
  }

  // ── Build the paths ───────────────────────────────────────────────────────
  // The far-route clearance test above ran on box CENTRES, because docking had not
  // happened yet. Docking then moves each end by up to half a box width, which is enough
  // to push a clear diagonal into the box it was passing beside — so it is re-tested here
  // with the coordinates that will actually be drawn, and demoted to a detour if it now
  // hits. Testing once, before docking, is exactly how a line ends up through a box.
  let lane = 0, detour = 0;
  for (const rt of routes) {
    const a = { x: rt.fromX, y: face(rt.rel.from, rt.fromFace) };
    const b = { x: rt.toX, y: face(rt.rel.to, rt.toFace) };
    const far = Math.abs(rowOf[rt.rel.from] - rowOf[rt.rel.to]) > 1;
    if (rt.kind === 'direct' && far && !clear(a, b, [rt.rel.from, rt.rel.to])) rt.kind = 'margin';

    if (rt.kind === 'direct') {
      // Between adjacent rows this is a top face to a bottom face, so the whole segment
      // lives in the gutter and no box does — the no-crossing guarantee, not a hope.
      // Over a longer span it is drawn only because `clear()` just proved it is empty.
      rt.pts = [a, b];
    } else if (rt.kind === 'lane') {
      const y = rowBot(rowOf[rt.rel.from]) - 0.4 - 0.34 * lane++;
      rt.pts = [a, { x: rt.fromX, y }, { x: rt.toX, y }, b];
    } else {
      // Out to a margin column, which is outside every box by construction, and back in
      // along a gutter, which holds none either. Nested by index so two detours down the
      // same side do not print as one line.
      const rf = rowOf[rt.rel.from], rw = rowOf[rt.rel.to];
      const up = rw < rf;
      const xM = rt.xM >= 0 ? xR + 0.5 + 0.42 * detour : xL - 0.5 - 0.42 * detour;
      detour++;
      const g1 = up ? gutterAbove(rf) : gutterAbove(rf + 1);
      const g2 = up ? gutterAbove(rw + 1) : gutterAbove(rw);
      rt.pts = [a, { x: rt.fromX, y: g1 }, { x: xM, y: g1 }, { x: xM, y: g2 }, { x: rt.toX, y: g2 }, b];
    }
  }

  // ── Draw ──────────────────────────────────────────────────────────────────
  // z-order: boxes, then lines, then labels. Labels last is the only reason a knockout
  // fill works, and boxes first is why a head can sit against a border rather than under it.
  const out: string[] = [];
  const wires: string[] = [];
  const marks: string[] = [];
  const bb = new BBox();

  ms.forEach((m, i) => {
    const x0 = m.x - m.w / 2, x1 = m.x + m.w / 2;
    const top = m.top, bot = m.top - m.h;
    const ruleY = top - m.headH;
    const slot = m.c.tier;
    // Knockout first, so nothing ever shows through a class box; then the name band,
    // tinted by tier the way tree tints by depth — a reader should see how deep in the
    // hierarchy a box sits before reading a word of it.
    out.push(`  \\fill[figpaper] ${pt(x0, bot)} rectangle ${pt(x1, top)};`);
    out.push(`  \\fill[${fillOf(slot)}] ${pt(x0, m.memLines.length ? ruleY : bot)} rectangle ${pt(x1, top)};`);
    out.push(`  \\draw[frule, draw=${strokeOf(slot)}!40!figline, line width=0.6pt] ${pt(x0, bot)} rectangle ${pt(x1, top)};`);
    if (m.memLines.length) {
      out.push(`  \\draw[frule, draw=${strokeOf(slot)}!40!figline] ${pt(x0, ruleY)} -- ${pt(x1, ruleY)};`);
    }

    let y = top - PAD_Y;
    if (m.stereo) {
      out.push(`  \\node[flab] (${nid('st', i)}) at ${pt(m.x, y - ST_LH / 2)} {${m.stereo}};`);
      y -= ST_LH;
    }
    const nameH = NAME_LH * Math.max(1, m.nameLines.length);
    out.push(`  \\node[ftitle, text=${strokeOf(slot)}!85!figink] (${nid('cn', i)}) at ${pt(m.x, y - nameH / 2)} {${body(m.nameLines)}};`);
    m.memLines.forEach((line, k) => {
      out.push(`  \\node[fnote, text=figink, anchor=west] (${nid('mb', i, k)}) `
        + `at ${pt(x0 + PAD_X, ruleY - RULE_PAD - MEM_LH * k - MEM_LH / 2)} {${line}};`);
    });
    bb.addRect(m.x, top - m.h / 2, m.w, m.h);
  });

  for (const rt of routes) {
    const head = HEAD[rt.rel.kind];
    wires.push(`  \\draw[fbare, draw=figmute, line width=0.62pt${head.dash}, rounded corners=2.5pt, `
      + `-{${head.tip}}] ${rt.pts.map((p) => pt(p.x, p.y)).join(' -- ')};`);
    for (const p of rt.pts) bb.add(p.x, p.y);
  }

  // ── Labels ────────────────────────────────────────────────────────────────
  // A role or a multiplicity, hung off the middle of its own line. Never over a box and
  // never over another label: one that has nowhere clear to go is DROPPED and reported,
  // because a figure missing one multiplicity beats a figure with two printed on top of
  // each other — which is what half the stored corpus fails the readability lint for.
  const placed: Rect[] = [];
  routes.forEach((rt) => {
    const i = relations.indexOf(rt.rel);
    if (!labW[i]) return;
    const dense = walk(rt.pts);
    // The ends are where the head and the border are; only the middle is a candidate.
    const lo = Math.floor(dense.length * 0.3), hi = Math.ceil(dense.length * 0.7);
    let best: Pt | null = null;
    for (const extra of [0, 0.3, 0.62]) {
      for (const t of [0.5, 0.4, 0.6]) {
        for (const side of [1, -1]) {
          const j = clamp(Math.round(lo + (hi - lo) * t), 0, dense.length - 1);
          const nm = normalAt(dense, j);
          const off = 0.1 + extra + (Math.abs(nm.x) * labW[i] + Math.abs(nm.y) * labH[i]) / 2;
          const at = { x: dense[j].x + side * off * nm.x, y: dense[j].y + side * off * nm.y };
          const r: Rect = { x: at.x, y: at.y, w: labW[i], h: labH[i] };
          if (boxes.some((b) => overlaps(r, b, 0.05))) continue;
          if (placed.some((p) => overlaps(r, p, 0.06))) continue;
          best = at; break;
        }
        if (best) break;
      }
      if (best) break;
    }
    if (!best) { droppedLabels.push(rt.rel.label); return; }
    marks.push(`  \\node[flab, fill=figpaper, inner sep=1.4pt] at ${pt(best.x, best.y)} {${body(labLines[i])}};`);
    placed.push({ x: best.x, y: best.y, w: labW[i], h: labH[i] });
    bb.addRect(best.x, best.y, labW[i], labH[i]);
  });

  return { lines: [...out, ...wires, ...marks], size: bb.size, droppedLabels, trimmed };
}

function emit(spec: ClassesSpec): string {
  // Layout hides members when the stack will not fit, so it works on its own copies of
  // the member arrays and never mutates the spec it was handed.
  const copy: ClassesSpec = {
    classes: spec.classes.map((c) => ({ ...c, members: [...c.members] })),
    relations: spec.relations.map((r) => ({ ...r })),
  };
  const { lines, size } = layout(copy);
  return `% form: classes\n${figure(lines, size)}`;
}

export const classesForm: Form<ClassesSpec> = {
  id: 'classes',
  title: 'Classes — object structure with typed relationships',
  when: 'the STRUCTURE of a set of types: what each one is called, what it holds or exposes, and how each is related to the others — a class diagram for a parking lot, the participants in a design pattern (Strategy, Command, Observer, Factory), an interface with its implementations, an entity model.',
  notFor: 'messages exchanged in time order (use sequence), the steps of an algorithm or a pipeline (use flow), plain containment with no members and no relationship types (use tree), boxes wired by unnamed links (use network), or the states one object moves between (use state).',
  shape: `{"classes":[{"name":"PaymentStrategy","stereotype":"interface","members":["pay(amount)"]},{"name":"CardPayment","members":["+pay(amount)","-token"]}],"relations":[{"from":"CardPayment","to":"PaymentStrategy","kind":"implements","label":"1..*"}]}
- ${MIN_CLASSES}-${MAX_CLASSES} classes. "members" is 0-${MAX_MEMBERS} short signatures (fields or methods, under 5 words each); "stereotype" is only "interface" or "abstract", or leave it out.
- "kind" is ${REL_KINDS.join(' | ')} — the line's head is drawn from it, so pick the true one.
- Read every relation as a sentence: "from" "kind" "to". "CardPayment implements PaymentStrategy". "ParkingLot composition Level" (the OWNER is "from"). Both names copied exactly.
- "label" is a role or a multiplicity like "1..*"; leave it out when the line needs no name.`,
  // The parking-lot class diagram, which is a lesson in this curriculum by name — and
  // the one worked example that shows all five heads at once, which is what a 7B copying
  // this needs to see. `<<abstract>>` is here for the same reason: it is the escaping
  // case, since `<` and `>` are exactly the two characters that shipped wrong before.
  example: {
    classes: [
      { name: 'ParkingLot', members: ['-levels', '+park(v)', '+unpark(t)'] },
      { name: 'Vehicle', stereotype: 'abstract', members: ['-plate', '+size()'] },
      { name: 'Level', members: ['-spots', '+findFree(v)'] },
      { name: 'Ticket', members: ['-issuedAt', '-rate'] },
      { name: 'Car', members: ['+size()'] },
      { name: 'ParkingSpot', members: ['-size', '-taken'] },
    ],
    relations: [
      { from: 'ParkingLot', to: 'Level', kind: 'composition', label: '1..*' },
      { from: 'Level', to: 'ParkingSpot', kind: 'composition', label: '1..*' },
      { from: 'Car', to: 'Vehicle', kind: 'inherits' },
      { from: 'ParkingLot', to: 'Ticket', kind: 'aggregation', label: '0..*' },
      { from: 'Level', to: 'Vehicle', kind: 'uses' },
    ],
  },
  parse,
  emit,
};
