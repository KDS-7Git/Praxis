// ── tree: a root with nested children ────────────────────────────────────────
//
// What breaks a hierarchy figure is never the drawing, it is the ARITHMETIC. In the
// corpus this module replaces, "trees" were written with hand-typed offsets — every
// second child at `(2,-2)` — so two subtrees sat on top of each other and a third
// level landed on its own parent. Nothing here is typed in: every node's width is
// MEASURED, a subtree's width is its children's widths added up, and a parent is
// centred over the span its children actually occupy. Bottom-up, the way a tidy tree
// has been laid out since Wetherell & Shannon.
//
// The invariant that makes overlap impossible: every node is drawn inside the
// horizontal BLOCK its subtree was allocated; sibling blocks are disjoint by a gap; a
// child's block is nested inside its parent's. A node wider than its children's span
// widens its own block rather than spilling out of it, and a node's x is clamped into
// its block, so two subtrees cannot reach into each other no matter how lopsided the
// tree is.
//
// Edges are drawn as elbows through a horizontal bus between levels, not as diagonals
// from a point: it is the one route that leaves a straight vertical drop above every
// child, which is where the optional per-edge label goes.
import {
  BBox, CANVAS_H, CANVAS_W, body, clamp, figure, fillOf, n, nid, pt, strokeOf, tex,
  textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, bool, clip, labelled, obj, optStr,
} from './types.js';

// Everything but `label` is optional, so a leaf is `{"label":"nginx.conf"}` rather than
// four keys of boilerplate — the worked example IS the prompt a 7B model copies, and it
// copies the empty fields too. `parse` fills them all in.
export interface TreeNode {
  label: string;
  /** One short gloss, printed muted inside the box. */
  note?: string;
  /** Label for the line coming DOWN from this node's parent. Never on the root. */
  edge?: string;
  children?: TreeNode[];
  /**
   * Children that exist but are not drawn (too deep, too many, out of budget), shown as
   * "+N more". Derived: `parse` computes it and ignores whatever the model sent.
   */
  more?: number;
}

export interface TreeSpec {
  root: TreeNode;
  /** Draw the per-edge labels at all. False keeps the levels tight. */
  edgeLabels: boolean;
}

const kidsOf = (nd: TreeNode): TreeNode[] => nd.children ?? [];

/**
 * Levels INCLUDING the root. A fifth row of boxes plus its edge labels runs past the
 * canvas height as soon as one label needs two lines.
 */
const MAX_LEVELS = 4;
/** Children per node. Past six the row is a list, not a branch. */
const MAX_KIDS = 6;
const MAX_NODES = 14;

// ── Parse ────────────────────────────────────────────────────────────────────

function readNode(raw: unknown, field: string, depth: number, adj: Adjustment[]): TreeNode {
  const { label, rec } = labelled(raw, field);
  const kidsRaw = rec.children ?? rec.nodes ?? rec.kids ?? rec.items;
  let kids = Array.isArray(kidsRaw) ? kidsRaw.filter((x) => x !== null && x !== undefined && x !== '') : [];
  let more = 0;

  // Both clamps keep the node and record what was hidden, rather than failing: a tree
  // drawn four levels deep with "+3 more" on the branch that went further is a useful
  // picture, and a round-trip to re-ask the model for a shallower tree is not.
  if (kids.length > MAX_KIDS) {
    adj.push({ field: `${field}.children`, note: `kept ${MAX_KIDS} of ${kids.length} children; the rest are marked "+N more"` });
    more += kids.length - MAX_KIDS;
    kids = kids.slice(0, MAX_KIDS);
  }
  if (depth + 1 >= MAX_LEVELS && kids.length) {
    adj.push({ field: `${field}.children`, note: `dropped ${kids.length} node(s) — the tree is drawn ${MAX_LEVELS} levels deep` });
    more += kids.length;
    kids = [];
  }
  if (depth === 0 && optStr(rec.edge ?? rec.via ?? rec.relation ?? rec.edgeLabel)) {
    adj.push({ field: 'root.edge', note: 'dropped — no line arrives at the root' });
  }

  return {
    label: clip(label, 64),
    note: optStr(rec.note ?? rec.detail ?? rec.sub ?? rec.gloss, 40),
    edge: depth === 0 ? '' : optStr(rec.edge ?? rec.via ?? rec.relation ?? rec.edgeLabel, 32),
    children: kids.map((k, i) => readNode(k, `${field}.children[${i}]`, depth + 1, adj)),
    more,
  };
}

/**
 * Trim to the node budget in LEVEL order, so what survives is the top of the tree.
 * Depth-first truncation would keep the whole first branch and silently amputate the
 * last one, which reads as a different tree rather than a shortened one.
 */
function trimToBudget(root: TreeNode, adj: Adjustment[]): void {
  let count = 1, dropped = 0;
  const queue: TreeNode[] = [root];
  while (queue.length) {
    const nd = queue.shift()!;
    const kept: TreeNode[] = [];
    for (const c of kidsOf(nd)) {
      if (count >= MAX_NODES) { nd.more = (nd.more ?? 0) + 1; dropped++; continue; }
      count++; kept.push(c); queue.push(c);
    }
    nd.children = kept;
  }
  if (dropped) {
    adj.push({ field: 'root', note: `${MAX_NODES} nodes is all that fits; ${dropped} branch(es) are marked "+N more"` });
  }
}

function parse(raw: unknown): ParseResult<TreeSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);
  // A model that sends the root's own fields at the top level meant `root`, so take it.
  const rootRaw = r.root ?? r.tree ?? r.node ?? (r.label || r.name || r.title || r.children ? r : undefined);
  if (rootRaw === undefined) {
    throw new SpecError('"root" is required: send {"root":{"label":"/","children":[{"label":"etc"}]}}.');
  }
  const root = readNode(rootRaw, 'root', 0, adjustments);
  if (!kidsOf(root).length) {
    throw new SpecError('"root.children" is empty — a root on its own is not a hierarchy. Give the root at least one child, or pick another form.');
  }
  trimToBudget(root, adjustments);

  const rawFlag = r.edgeLabels ?? r.edgelabels ?? r.showEdgeLabels;
  const edgeLabels = rawFlag === undefined ? true : bool(rawFlag, true);
  if (!edgeLabels && hasEdge(root)) {
    adjustments.push({ field: 'edgeLabels', note: 'false — the per-node "edge" labels are not drawn' });
  }

  // Width-driven trimming lives here rather than in `emit` so that everything dropped
  // is reported once, in the one place the caller reads adjustments from. `emit` then
  // re-runs the same planner on an already-fitting tree and trims nothing.
  plan(root, edgeLabels, adjustments);
  return { spec: { root, edgeLabels }, adjustments };
}

const hasEdge = (nd: TreeNode): boolean => kidsOf(nd).some((c) => !!c.edge || hasEdge(c));

// ── Measure and place ────────────────────────────────────────────────────────

interface Placed {
  nd: TreeNode;
  depth: number;
  parent: number;
  kids: number[];
  lines: string[];
  noteLines: string[];
  moreLine: string;
  edgeLines: string[];
  boxW: number;
  boxH: number;
  edgeW: number;
  /** Box width, or the edge label if that is wider — the space this node really needs. */
  effW: number;
  /** Width of this node's whole subtree. */
  subW: number;
  /** Left edge of the block this subtree owns. */
  blockX: number;
  x: number;
}

interface Plan {
  ms: Placed[];
  levelY: number[];
  levelH: number[];
  w: number;
  h: number;
}

/** Sibling separation. Top-level branches get a wider channel so they read as groups. */
const gapAt = (parentDepth: number) => (parentDepth === 0 ? 0.72 : 0.48);

/** Parent's box down to its horizontal bus. Constant, so every level's elbow matches. */
const STEM = 0.45;

/**
 * Text width with the slack this form needs. Local, not a kit change: the kit's metrics
 * are shared by every form and are close enough when a box holds two words of prose, but
 * a tree leans on them for two things that measure narrow. Checked against a real
 * compile (`\the\wd` of a savebox): \scriptsize is scaled by 0.8 where Computer Modern's
 * optical sizes make it 0.865, so every note and edge label runs ~10% wide of the
 * estimate; and `<`, `>`, `=` — which is exactly what a key-range edge label is made of
 * — set nearly twice as wide as the ordinary letter they are counted as ("40 <= key < 80"
 * at \scriptsize measures 2.10cm, the kit says 1.55). These are RESERVED widths, so
 * being generous costs a little air inside a box while being short puts a label on top
 * of the sibling next door.
 */
const REL = /\\text(less|greater)\{\}|=/g;
function meas(lines: string[], font: 'small' | 'scriptsize'): number {
  const rels = lines.reduce((s, l) => s + (l.match(REL)?.length ?? 0), 0);
  return textWidth(lines, font) * (font === 'small' ? 1.04 : 1.1) + 0.14 * rels;
}

/** Candidate text widths, widest first: the widest one that fits the canvas wins. */
const WRAPS = [3.0, 2.5, 2.1, 1.75, 1.45];

const clone = (nd: TreeNode): TreeNode => ({ ...nd, children: kidsOf(nd).map(clone) });

/** Flatten to pre-order, which guarantees a parent is visited before its children. */
function build(root: TreeNode): Placed[] {
  const ms: Placed[] = [];
  const walk = (nd: TreeNode, depth: number, parent: number) => {
    const i = ms.length;
    ms.push({
      nd, depth, parent, kids: [], lines: [], noteLines: [], moreLine: '', edgeLines: [],
      boxW: 0, boxH: 0, edgeW: 0, effW: 0, subW: 0, blockX: 0, x: 0,
    });
    if (parent >= 0) ms[parent].kids.push(i);
    for (const c of kidsOf(nd)) walk(c, depth + 1, i);
  };
  walk(root, 0, -1);
  return ms;
}

/**
 * One complete layout at a given text width.
 *
 * Sizes come from the wrapped lines, never from a guess: a box is as wide as its own
 * widest line plus padding, and a level is as tall as its tallest box, so every box on
 * a level shares a top and a bottom edge and the elbows meet flat faces.
 */
function attempt(root: TreeNode, wrapW: number, edgeLabels: boolean): Plan {
  const ms = build(root);

  for (const m of ms) {
    m.lines = wrapCapped(m.nd.label, wrapW, 3);
    m.noteLines = m.nd.note ? wrapCapped(m.nd.note, wrapW + 0.35, 2, 'scriptsize') : [];
    m.moreLine = m.nd.more ? tex(`+${m.nd.more} more`) : ''; // our own string, escaped anyway
    m.edgeLines = edgeLabels && m.nd.edge && m.depth > 0
      ? wrapCapped(m.nd.edge, Math.max(1.9, wrapW), 2, 'scriptsize') : [];
    m.boxW = Math.max(
      1.15,
      meas(m.lines, 'small') + 0.5,
      meas(m.noteLines, 'scriptsize') + 0.5,
      meas([m.moreLine], 'scriptsize') + 0.5,
    );
    // 0.39cm per \small line, 0.33 per \scriptsize line, plus the style's inner ysep.
    m.boxH = Math.max(0.78, 0.39 * m.lines.length + 0.33 * (m.noteLines.length + (m.moreLine ? 1 : 0)) + 0.3);
    m.edgeW = meas(m.edgeLines, 'scriptsize');
  }

  // One width per sibling group. Boxes side by side are what the eye compares, and a
  // row of near-but-not-quite equal boxes reads as sloppy; equalising per GROUP rather
  // than per level keeps one long leaf label from inflating every other branch too.
  for (const m of ms) {
    if (m.kids.length < 2) continue;
    const w = Math.max(...m.kids.map((k) => ms[k].boxW));
    for (const k of m.kids) ms[k].boxW = w;
  }
  for (const m of ms) {
    // An edge label is centred on the drop into its node, so it claims the node's
    // column. Reserving it here is what stops it printing over the sibling next door.
    m.effW = Math.max(m.boxW, m.edgeW + 0.3);
  }

  // Subtree widths, bottom-up. Reverse pre-order visits every child before its parent.
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i];
    const gap = gapAt(m.depth);
    const kidsW = m.kids.reduce((s, k) => s + ms[k].subW, 0) + gap * Math.max(0, m.kids.length - 1);
    m.subW = Math.max(m.effW, kidsW);
  }

  // Blocks, top-down: the children's run is centred inside the parent's block.
  ms[0].blockX = 0;
  for (const m of ms) {
    const gap = gapAt(m.depth);
    const kidsW = m.kids.reduce((s, k) => s + ms[k].subW, 0) + gap * Math.max(0, m.kids.length - 1);
    let cur = m.blockX + (m.subW - kidsW) / 2;
    for (const k of m.kids) { ms[k].blockX = cur; cur += ms[k].subW + gap; }
  }

  // Centres, bottom-up: over the children's span, then clamped back inside the block.
  // The clamp is the whole safety property — a wide parent over two narrow children
  // would otherwise stick out of its block and into the neighbouring subtree.
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i];
    if (!m.kids.length) { m.x = m.blockX + m.subW / 2; continue; }
    const mid = (ms[m.kids[0]].x + ms[m.kids[m.kids.length - 1]].x) / 2;
    m.x = clamp(mid, m.blockX + m.effW / 2, m.blockX + m.subW - m.effW / 2);
  }

  // Vertical: one height per level, so every box on a level shares a top and a bottom.
  // The gap between levels is derived from the tallest edge label rather than guessed:
  // a fixed stem down to the bus, then a drop that is the label plus clear air. Picking
  // a gap first and hoping the label fits inside it is how a label ends up sitting on
  // the line it is meant to name.
  const depth = Math.max(...ms.map((m) => m.depth)) + 1;
  const levelH: number[] = [];
  for (let d = 0; d < depth; d++) levelH[d] = Math.max(...ms.filter((m) => m.depth === d).map((m) => m.boxH));
  const edgeRows = Math.max(0, ...ms.map((m) => m.edgeLines.length));
  const drop = edgeRows ? 0.33 * edgeRows + 0.38 : 0.41;
  const gapY = STEM + drop;
  const levelY: number[] = [0];
  for (let d = 1; d < depth; d++) levelY[d] = levelY[d - 1] - (levelH[d - 1] / 2 + gapY + levelH[d] / 2);

  const w = ms[0].subW;
  const h = levelH.reduce((s, v) => s + v, 0) + gapY * (depth - 1);
  return { ms, levelY, levelH, w, h };
}

/**
 * Hide one child of the widest fan-out, deepest first.
 *
 * Never below two children: a branch with one child left is a different claim about the
 * hierarchy, and the case that gets here is usually one 60-character label rather than a
 * genuinely crowded level. Drawing that small beats drawing it wrong.
 */
function trimOne(root: TreeNode): boolean {
  let best: TreeNode | null = null, bestScore = -1;
  const walk = (nd: TreeNode, depth: number) => {
    if (kidsOf(nd).length >= 3) {
      const score = kidsOf(nd).length * 10 + depth;
      if (score > bestScore) { bestScore = score; best = nd; }
    }
    for (const c of kidsOf(nd)) walk(c, depth + 1);
  };
  walk(root, 0);
  if (!best) return false;
  const victim = best as TreeNode;
  victim.children = kidsOf(victim).slice(0, -1);
  victim.more = (victim.more ?? 0) + 1;
  return true;
}

/**
 * Pick a text width, and if even the narrowest still overflows, hide siblings until it
 * does not. `fit()` in the kit stops scaling at 0.62, so a figure much wider than
 * canvas/0.66 is not "small", it is running off the plate — and eleven one-word siblings
 * genuinely do not fit across 14cm at any wrap width. Drawing five of them and saying
 * "+4 more" beats drawing all eleven at 5pt.
 */
function plan(root: TreeNode, edgeLabels: boolean, adj?: Adjustment[]): Plan {
  const budgetW = CANVAS_W / 0.66, budgetH = CANVAS_H / 0.66;
  let trimmed = 0;
  for (let guard = 0; guard <= MAX_NODES; guard++) {
    // Widest text first; stop at the first width whose whole tree fits the canvas.
    let best = attempt(root, WRAPS[0], edgeLabels);
    for (const w of WRAPS.slice(1)) {
      if (best.w <= CANVAS_W && best.h <= CANVAS_H) break;
      best = attempt(root, w, edgeLabels);
    }
    if ((best.w <= budgetW && best.h <= budgetH) || !trimOne(root)) {
      if (trimmed && adj) {
        adj.push({ field: 'root', note: `hid ${trimmed} node(s) as "+N more" — the tree was too wide to stay legible` });
      }
      return best;
    }
    trimmed++;
  }
  return attempt(root, WRAPS[WRAPS.length - 1], edgeLabels);
}

// ── Emit ─────────────────────────────────────────────────────────────────────

function emit(spec: TreeSpec): string {
  // Plan on a copy: the planner hides children when a tree will not fit, and `emit`
  // must not mutate the spec it was handed.
  const { ms, levelY, levelH } = plan(clone(spec.root), spec.edgeLabels);
  const out: string[] = [];
  const bb = new BBox();

  // ── Boxes ─────────────────────────────────────────────────────────────────
  // First, because TikZ needs a node declared before a path may use its anchors.
  // Fill is by LEVEL, so the reader sees the depth of a node before reading it.
  ms.forEach((m, i) => {
    const y = levelY[m.depth], h = levelH[m.depth];
    const rows = [
      body(m.lines),
      ...m.noteLines.map((l) => `{\\scriptsize\\textcolor{figmute}{${l}}}`),
      ...(m.moreLine ? [`{\\scriptsize\\textcolor{figmute}{${m.moreLine}}}`] : []),
    ];
    out.push(`  \\node[fbox, fill=${fillOf(m.depth)}, draw=${strokeOf(m.depth)}!35!figline, `
      + `minimum width=${n(m.boxW)}cm, minimum height=${n(h)}cm] (${nid('t', i)}) at ${pt(m.x, y)} `
      + `{${rows.join('\\\\')}};`);
    bb.addRect(m.x, y, m.boxW, h);
  });

  // ── Edges ─────────────────────────────────────────────────────────────────
  // Parent's south face down to a bus between the two levels, along the bus, then
  // straight down into the child's north face. No arrowheads: containment has no
  // direction to point at, and it keeps a tree from reading as a flow.
  const busOf = (d: number) => levelY[d] - levelH[d] / 2 - STEM;
  ms.forEach((m, i) => {
    if (!m.kids.length) return;
    const busY = busOf(m.depth);
    out.push(`  \\draw[fbare] (${nid('t', i)}.south) -- ${pt(m.x, busY)};`);
    for (const k of m.kids) {
      const c = ms[k];
      // A single child sits directly under its parent; drawing the degenerate elbow
      // there would put a zero-length segment under `rounded corners`.
      out.push(Math.abs(c.x - m.x) < 0.01
        ? `  \\draw[fbare] ${pt(c.x, busY)} -- (${nid('t', k)}.north);`
        : `  \\draw[fbare, rounded corners=2pt] ${pt(m.x, busY)} -- ${pt(c.x, busY)} -- (${nid('t', k)}.north);`);
    }
    bb.add(m.x, busY);
  });

  // ── Edge labels ───────────────────────────────────────────────────────────
  // Last, and filled with paper, so the label knocks a hole in the line it names
  // instead of being crossed out by it. Centred on the drop, which the layout already
  // reserved the width for.
  if (spec.edgeLabels) {
    ms.forEach((m) => {
      if (m.parent < 0 || !m.edgeLines.length) return;
      const top = levelY[m.depth] + levelH[m.depth] / 2;
      const y = (busOf(ms[m.parent].depth) + top) / 2;
      out.push(`  \\node[flab, fill=figpaper, inner sep=1.6pt] at ${pt(m.x, y)} `
        + `{${m.edgeLines.join('\\\\')}};`);
      bb.addRect(m.x, y, m.edgeW + 0.2, 0.33 * m.edgeLines.length + 0.16);
    });
  }

  return `% form: tree\n${figure(out, bb.size)}`;
}

export const treeForm: Form<TreeSpec> = {
  id: 'tree',
  title: 'Tree — a hierarchy',
  when: 'strict containment or descent: a directory tree, a class/exception hierarchy, a DNS name space, a B-tree or BST lookup, an org chart, the branches of a decision.',
  notFor: 'steps in an order (use flow), a graph where a node has two parents or an edge loops back (use network), layers resting on each other (use stack), or a whole split into sized parts (use partition).',
  shape: `{"root":{"label":"/","note":"optional short gloss","children":[{"label":"etc","edge":"optional label for the line from its parent","children":[]}]},"edgeLabels":true}
- Nesting only. Every node is {"label", optional "note", optional "edge", optional "children"}.
- At most ${MAX_LEVELS} levels deep, ${MAX_KIDS} children per node, ${MAX_NODES} nodes in all; extras are hidden and marked "+N more".
- "edge" belongs to the CHILD and names the line coming down to it; the root has none.
- Labels 1-3 words, "note" under 5 words. Set "edgeLabels":false when the lines need no names.`,
  // A B+tree index lookup: every leaf at the same depth, and an edge label that is a
  // key range rather than a word — which is also the escaping test, since `<` and `>`
  // are exactly the two characters that shipped wrong before the kit escaped them.
  example: {
    root: {
      label: 'Root page', note: 'keys 40, 80',
      children: [
        {
          label: 'Internal', note: 'key 12', edge: 'key < 40',
          children: [
            { label: 'Leaf', note: 'rows 1-11', edge: 'key < 12' },
            { label: 'Leaf', note: 'rows 12-39', edge: '12 <= key' },
          ],
        },
        {
          label: 'Internal', note: 'key 55', edge: '40 <= key < 80',
          children: [
            { label: 'Leaf', note: 'rows 40-54', edge: 'key < 55' },
            { label: 'Leaf', note: 'rows 55-79', edge: '55 <= key' },
          ],
        },
        {
          label: 'Internal', note: 'key 92', edge: '80 <= key',
          children: [
            { label: 'Leaf', note: 'rows 80-91', edge: 'key < 92' },
            { label: 'Leaf', note: 'rows 92-97', edge: '92 <= key' },
          ],
        },
      ],
    },
    edgeLabels: true,
  },
  parse,
  emit,
};
