// ── partition: two territories, a barrier, and what gets thrown over it ──────
//
// This form exists because of one shipped figure. Asked for "Dev and Ops separated by
// the wall of confusion", the prompt-only pipeline drew two boxes at the same height,
// two arrows between them whose `midway` labels printed on top of each other, and a
// third box captioned "The Wall of Confusion" floating underneath, attached to
// nothing. There was no wall in the picture — the barrier, the one thing the concept
// is about, had become a node in a flowchart.
//
// So here the wall IS drawn, as a bar the sides cannot reach through, and the things
// that cross it arc OVER the top of it. Each arc gets its own horizontal band, so two
// cross-labels can never share a line of the picture; each band is stacked above the
// previous label rather than at a fixed pitch, so a two-line label pushes the next arc
// up instead of being drawn through. Bands are global (never reused between walls),
// which is what makes "no two labels collide" true by construction rather than by
// having looked at the example once.
import {
  BBox, body, clamp, figure, fillOf, lineWidth, n, nid, pt, strokeOf, tex, textWidth, wrapCapped,
} from './kit.js';
import { type Adjustment, type Form, type ParseResult, labelled, list, obj, optStr } from './types.js';

interface Side { label: string; items: string[]; }
/** One arrow thrown across a divider. `from`/`to` are side indices and always adjacent. */
interface Across { label: string; from: number; to: number; }

export interface PartitionSpec {
  sides: Side[];
  /** One label per divider, i.e. `sides.length - 1` of them. '' draws a bare barrier. */
  dividers: string[];
  across: Across[];
}

const MAX_SIDES = 3;
const MAX_ITEMS = 5;
const MAX_ACROSS = 4;

/** Fills for side 0/1/2 — blue, amber, violet: three hues that also differ in lightness. */
const SLOT = [0, 2, 3];

// ── Parse ────────────────────────────────────────────────────────────────────

/** Items are the one place a model reliably sends strings, objects and a bare string. */
function itemsOf(raw: unknown, field: string, adj: Adjustment[]): string[] {
  const arr = Array.isArray(raw) ? raw : (raw === undefined || raw === null || raw === '' ? [] : [raw]);
  const out = arr
    .map((x) => (typeof x === 'string' || typeof x === 'number'
      ? optStr(x, 64)
      : optStr(obj(x).label ?? obj(x).text ?? obj(x).name, 64)))
    .filter(Boolean);
  if (out.length > MAX_ITEMS) {
    adj.push({ field, note: `kept the first ${MAX_ITEMS} of ${out.length} — past that a territory stops being a short list` });
    return out.slice(0, MAX_ITEMS);
  }
  return out;
}

/** `divider:"x"`, `divider:{label:"x"}` and `dividers:["a","b"]` all arrive here. */
function dividerLabels(raw: unknown, count: number): string[] {
  const arr = Array.isArray(raw) ? raw : [raw];
  const labels = arr.map((x) => (typeof x === 'string' || typeof x === 'number'
    ? optStr(x, 42)
    : optStr(obj(x).label ?? obj(x).name ?? obj(x).text, 42)));
  return Array.from({ length: count }, (_, i) => labels[i] ?? '');
}

// "rtl" is what the shape asks for; these are the things models send instead. Anything
// unrecognised is left-to-right, which is the reading direction of the picture.
const RTL = new Set(['rtl', 'r2l', 'righttoleft', 'back', 'backward', 'backwards',
  'left', 'leftward', 'leftwards', 'reverse', 'return', '<', '<<']);
const isRtl = (raw: unknown) => RTL.has(String(raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ''));

/** Resolve a side reference — an index or a side label — to an index, or -1. */
function sideIndex(raw: unknown, sides: Side[]): number {
  if (raw === undefined || raw === null || raw === '') return -1;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const k = Math.round(raw);
    if (k >= 0 && k < sides.length) return k;
    return k >= 1 && k <= sides.length ? k - 1 : -1;   // 1-based is just as likely
  }
  const key = String(raw).trim().toLowerCase();
  if (!key) return -1;
  const exact = sides.findIndex((s) => s.label.toLowerCase() === key);
  if (exact >= 0) return exact;
  const partial = sides.findIndex((s) => {
    const l = s.label.toLowerCase();
    return l.startsWith(key) || key.startsWith(l);
  });
  return partial;
}

function parse(raw: unknown): ParseResult<PartitionSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  const rawSides = list(r.sides ?? r.territories ?? r.groups ?? r.parties, 'sides', 2, MAX_SIDES, adjustments);
  const sides: Side[] = rawSides.map((it, i) => {
    const { label, rec } = labelled(it, 'sides');
    return { label, items: itemsOf(rec.items ?? rec.points ?? rec.bullets ?? rec.concerns, `sides[${i}].items`, adjustments) };
  });

  const dividers = dividerLabels(
    r.dividers ?? r.divider ?? r.wall ?? r.barrier ?? r.boundary, sides.length - 1,
  );

  const rawAcross = list(r.across ?? r.arrows ?? r.exchanges ?? r.handoffs, 'across', 0, MAX_ACROSS, adjustments);
  const across: Across[] = rawAcross.map((it, i) => {
    const rec = typeof it === 'string' || typeof it === 'number' ? {} : obj(it);
    const label = typeof it === 'string' || typeof it === 'number'
      ? optStr(it, 70)
      : optStr(rec.label ?? rec.text ?? rec.name ?? rec.what, 70);

    let from = sideIndex(rec.from ?? rec.source ?? rec.src, sides);
    let to = sideIndex(rec.to ?? rec.target ?? rec.dest ?? rec.dst, sides);
    if (from < 0 || to < 0 || from === to) {
      // No usable endpoints: fall back to the direction, across the first divider.
      const rtl = isRtl(rec.dir ?? rec.direction ?? rec.way ?? rec.side);
      from = rtl ? 1 : 0;
      to = rtl ? 0 : 1;
    }
    if (Math.abs(from - to) > 1) {
      // An arc that hopped two walls would have to fly over the territory between
      // them, and there is nowhere to put its label that is not already someone's.
      to = from + Math.sign(to - from);
      adjustments.push({
        field: `across[${i}]`,
        note: 'an arrow can only be thrown over ONE divider — redrawn across the nearest one',
      });
    }
    return { label, from, to };
  });

  return { spec: { sides, dividers, across }, adjustments };
}

// ── Emit ─────────────────────────────────────────────────────────────────────

/**
 * Insert break opportunities into tokens too wide for `maxCm`, BEFORE escaping.
 *
 * `wrap()` only breaks at spaces, so one 44-character path — `/etc/nginx/conf.d/
 * upstream.conf` is a perfectly ordinary thing for this curriculum to name — sails
 * straight out of its own chip, and the box was sized from a measurement that was
 * honest about it. Breaking is done on the RAW string: cutting the escaped one could
 * land inside `\textbackslash{}` and that is a compile error, not a bad line break.
 *
 * Every piece but the last is at least 0.6·maxCm wide, so any two of them together
 * exceed the wrap target and `wrap()` is guaranteed to break at the inserted space
 * rather than print it. Local to this form; nothing else here needed it yet.
 */
function breakable(raw: unknown, maxCm: number): string {
  const s = String(raw ?? '');
  if (lineWidth(tex(s)) <= maxCm) return s;
  return s.split(/\s+/).map((word) => {
    if (lineWidth(tex(word)) <= maxCm) return word;
    const parts: string[] = [];
    let cur = '';
    for (const ch of word) {
      cur += ch;
      const w = lineWidth(tex(cur));
      // Prefer the seam a reader would pick — a path, a dotted name, a hyphenate.
      if (w >= maxCm || (w >= maxCm * 0.6 && /[/\\:._,;)\]}>-]/.test(ch))) { parts.push(cur); cur = ''; }
    }
    if (cur) parts.push(cur);
    return parts.join(' ');
  }).join(' ');
}

function emit(spec: PartitionSpec): string {
  const { sides, dividers, across } = spec;

  // ── Measure before placing ────────────────────────────────────────────────
  // One width for every territory. Unequal panels read as a ranking, and the claim
  // this picture makes is that the sides are peers with a barrier between them.
  const textW = sides.length >= 3 ? 2.35 : 3.0;
  // ftitle is \bfseries and the kit's per-character table is measured on the roman, so a
  // title is wider on the page than its measurement says — 4.20cm for "What the compiler
  // knows", which the metric calls 3.57cm. Both the wrap target and the panel are sized
  // from the corrected number: at the old 1.07 that title came out set flush against the
  // panel border, with the 0.5cm of padding entirely eaten by the error.
  const BOLD = 1.18;
  const titleWrap = (textW + 0.6) / BOLD;
  const titles = sides.map((s) => wrapCapped(breakable(s.label, titleWrap), titleWrap, 2));
  const items = sides.map((s) => s.items.map((t) => wrapCapped(breakable(t, textW), textW, 2)));

  const titleW = Math.max(...titles.map((l) => textWidth(l))) * BOLD;
  const itemW = Math.max(0, ...items.flat().map((l) => textWidth(l)));
  // 0.35 of chip padding (fplain's inner xsep, both sides) + 0.52 of panel padding.
  const panelW = clamp(Math.max(itemW + 0.92, titleW + 0.5), 2.3, 4.4);
  const chipW = panelW - 0.52;

  const LH = 0.34;                    // one \small line
  const PAD_T = 0.20, PAD_B = 0.24, RULE_T = 0.16, RULE_B = 0.20, ITEM_GAP = 0.15, G = 0.22;
  const titleH = LH * Math.max(...titles.map((l) => l.length)) + 0.06;
  const chipH = (lines: number) => Math.max(0.6, LH * lines + 0.26);
  const bodyTop = PAD_T + titleH + RULE_T + RULE_B;
  const stackH = items.map((ls) => ls.reduce((h, l) => h + chipH(l.length) + ITEM_GAP, 0) - (ls.length ? ITEM_GAP : 0));
  // Territories with no items at all are name plates, not lists: the header rule and
  // the space under it would otherwise leave every panel two thirds empty.
  const anyItems = items.some((ls) => ls.length);
  const panelH = anyItems
    ? Math.max(1.0, bodyTop + Math.max(...stackH) + PAD_B)
    : Math.max(0.9, PAD_T + titleH + PAD_B);

  // The wall carries its name rotated inside it, so the label's LINE COUNT sets the
  // bar's width and the label's LENGTH sets how far the bar overhangs the fields.
  // Naming the barrier below it would have put text exactly where the arcs land.
  const wallCap = Math.max(2.0, panelH + 0.2);
  const wallLines = dividers.map((d) => (d ? wrapCapped(breakable(d, wallCap / 0.8), wallCap, 2, 'scriptsize') : []));
  const wallTextW = Math.max(0, ...wallLines.map((l) => textWidth(l, 'scriptsize')));
  const wallW = 0.30 * (Math.max(1, ...wallLines.map((l) => l.length)) - 1) + 0.34;
  const wallH = Math.max(panelH + 0.6, wallTextW + 0.5);
  const over = (wallH - panelH) / 2;   // how far the barrier stands proud of the fields

  // Field top is y=0 and the territories hang below it, so everything thrown across
  // lives at positive y and cannot collide with anything inside a panel.
  const stepX = panelW + 2 * G + wallW;
  const panelL = (i: number) => i * stepX;
  const panelCx = (i: number) => panelL(i) + panelW / 2;
  const wallCx = (w: number) => panelL(w) + panelW + G + wallW / 2;

  const out: string[] = [];
  const bb = new BBox();

  // ── Territories ───────────────────────────────────────────────────────────
  sides.forEach((s, i) => {
    const slot = SLOT[i % SLOT.length];
    const x = panelL(i), cx = panelCx(i);
    out.push(`  \\node[fbox, fill=${fillOf(slot)}, draw=${strokeOf(slot)}!45!figline, `
      + `minimum width=${n(panelW)}cm, minimum height=${n(panelH)}cm, anchor=north west] (${nid('t', i)}) at ${pt(x, 0)} {};`);
    bb.add(x, 0).add(x + panelW, -panelH);

    out.push(anyItems
      ? `  \\node[ftitle, anchor=north] at ${pt(cx, -PAD_T)} {${body(titles[i])}};`
      : `  \\node[ftitle] at ${pt(cx, -panelH / 2)} {${body(titles[i])}};`);

    if (items[i].length) {
      const ruleY = -(PAD_T + titleH + RULE_T);
      out.push(`  \\draw[frule] ${pt(x + 0.18, ruleY)} -- ${pt(x + panelW - 0.18, ruleY)};`);
      let y = -bodyTop;
      items[i].forEach((lines, j) => {
        const h = chipH(lines.length);
        out.push(`  \\node[fplain, draw=${strokeOf(slot)}!30!figline, minimum width=${n(chipW)}cm, `
          + `minimum height=${n(h)}cm, anchor=north] (${nid('c', i, j)}) at ${pt(cx, y)} {${body(lines)}};`);
        y -= h + ITEM_GAP;
      });
    }
  });

  // ── Barriers ──────────────────────────────────────────────────────────────
  dividers.forEach((_, w) => {
    const cx = wallCx(w);
    out.push(`  \\draw[fwall] ${pt(cx - wallW / 2, -panelH - over)} rectangle ${pt(cx + wallW / 2, over)};`);
    if (wallLines[w].length) {
      out.push(`  \\node[flab, text=figink, rotate=90] at ${pt(cx, -panelH / 2)} {${body(wallLines[w])}};`);
    }
    bb.add(cx - wallW / 2, over).add(cx + wallW / 2, -panelH - over);
  });

  // ── Thrown across ─────────────────────────────────────────────────────────
  // Arcs over one wall are nested: the earliest is the shortest and the lowest, and
  // each later one is both wider and higher, so they can never touch. Arcs over
  // DIFFERENT walls attach to opposite halves of the territory between them, so their
  // spans do not overlap in x at all — which is why each wall gets its own stack of
  // bands instead of one global stack that would push the second wall's traffic a
  // needless 2cm into the air.
  //
  // That leaves the LABELS, which are wider than the arcs they name. Two of them are
  // kept apart by two different rules: capping the width at the wall-to-wall distance
  // stops a label from ever reaching the next wall's arc feet, and lifting a band until
  // its label clears every label already drawn stops two labels sharing a line of the
  // picture — which is how "relocations and an undefined symbol table" came out 2mm
  // from "a mapped image with an entry point address" and the pair read as one sentence.
  const perWall = dividers.map((_, w) => across.filter((a) => Math.min(a.from, a.to) === w));
  const arcs: string[] = [];
  const labels: string[] = [];
  const placed: { x0: number; x1: number; y0: number; y1: number }[] = [];
  // 0.35cm is the least clear air two cross labels may have and still read as two
  // labels. LAB_FUDGE is not a fudge for luck: the kit's per-character widths come out
  // 7-12% short at \scriptsize (measured off these renders — 3.16cm predicted for
  // "relocations and an undefined", 3.52cm on the page), so both the cap and the
  // clearance test are run on the width the reader actually gets. Without it the test
  // passes a pair that is really 2mm apart.
  const GAP_X = 0.35, GAP_Y = 0.30, LAB_FUDGE = 1.12;
  const labMax = (dividers.length > 1 ? Math.max(2.2, Math.min(5.0, stepX - 0.34)) : 5.0) / LAB_FUDGE;
  const apexH = dividers.map(() => over + 0.42);   // the first arc clears the barrier top

  across.forEach((a) => {
    const w = Math.min(a.from, a.to);
    const nest = perWall[w].indexOf(a);
    const m = perWall[w].length;
    const cx = wallCx(w);

    // How far into a territory an arc may land: half of it if that territory has
    // another wall on its far side, nearly all of it if it is an outer one.
    const reach = (k: number) => (k > 0 && k < sides.length - 1
      ? Math.max(0.5, panelW / 2 - 0.14)
      : Math.max(0.5, panelW - 0.36));
    // The innermost arc still starts well inside its territory: an arc barely wider
    // than the wall reads as a tick mark, and its label then floats unattached.
    const eMax = Math.min(reach(w), reach(w + 1));
    const eMin = Math.min(0.42 * eMax + 0.2, eMax);
    const e = m === 1 ? eMin + 0.6 * (eMax - eMin) : eMin + (nest * (eMax - eMin)) / (m - 1);
    const span = wallW / 2 + G + e;
    const xa = cx - span, xb = cx + span;

    const labW = clamp(2 * span + 1.0, Math.min(2.8, labMax), labMax);
    const lines = a.label ? wrapCapped(breakable(a.label, labW / 0.8), labW, 2, 'scriptsize') : [];
    // The drawn node is the text plus fplain-ish padding; measure THAT, since it is the
    // node that has to miss its neighbour, not the ink inside it.
    const lw = lines.length ? textWidth(lines, 'scriptsize') * LAB_FUDGE + 0.14 : 0;
    const lh = 0.32 * lines.length;

    // Lift this band until its label clears every label already drawn. Terminates: each
    // pass puts h above every box it currently hits, and there are finitely many.
    let h = apexH[w];
    for (let guard = 0; guard <= placed.length; guard++) {
      const hits = lines.length ? placed.filter((b) => cx - lw / 2 < b.x1 + GAP_X && cx + lw / 2 > b.x0 - GAP_X
        && h + 0.08 < b.y1 + GAP_Y && h + 0.08 + lh > b.y0 - GAP_Y) : [];
      if (!hits.length) break;
      h = Math.max(...hits.map((b) => b.y1)) + GAP_Y - 0.08;
    }

    // Cubic with both handles straight up at height k: apex = 0.75k, dead centre.
    // Solving for the apex rather than nudging `looseness` is what lets the label be
    // placed by arithmetic instead of by `pos=0.5` and hope.
    const k = (4 / 3) * h;
    const [x0, x1] = a.from < a.to ? [xa, xb] : [xb, xa];
    const col = strokeOf(SLOT[a.from % SLOT.length]);
    arcs.push(`  \\draw[fedge, draw=${col}] ${pt(x0, 0)} .. controls ${pt(x0, k)} and ${pt(x1, k)} .. ${pt(x1, 0)};`);
    bb.add(xa, 0).add(xb, h);

    if (lines.length) {
      // Paper-filled: a lower band's label must survive a wider arc passing behind it.
      // PALETTE.paper is in the kit for exactly this, and the alternative — clamping
      // every label to the width of its own arc — makes the short arcs unusable.
      labels.push(`  \\node[flab, text=${col}, fill=figpaper, inner sep=2pt, anchor=south] `
        + `at ${pt(cx, h + 0.08)} {${body(lines)}};`);
      placed.push({ x0: cx - lw / 2, x1: cx + lw / 2, y0: h + 0.08, y1: h + 0.08 + lh });
      bb.addRect(cx, h + 0.08 + lh / 2, lw + 0.2, lh + 0.1);
      apexH[w] = h + 0.08 + lh + 0.36;   // the next arc over this wall clears this label
    } else {
      apexH[w] = h + 0.34;
    }
  });
  out.push(...arcs, ...labels);

  return `% form: partition\n${figure(out, bb.size)}`;
}

export const partitionForm: Form<PartitionSpec> = {
  id: 'partition',
  title: 'Partition — two territories separated by a barrier',
  when: 'two (or three) named sides held apart by a real boundary — Dev | the wall | Ops, user space | the syscall | kernel, trusted | the firewall | untrusted — where each side owns different concerns and specific things get thrown ACROSS.',
  notFor: 'options scored on shared criteria (use compare or matrix), sets that share members (use venn), ordered stages (use flow), messages timed between two parties (use sequence), or layers resting on each other (use stack). If nothing separates the sides, there is no partition.',
  // The keys here are the keys the worked example prints, because a 7B copies the
  // example and skims the schema. "divider"/"dir" are still accepted by the parser —
  // they are just not what it is shown, since two spellings in one prompt is how a
  // model ends up sending half of each.
  shape: `{"sides":[{"label":"Dev","items":["ship features","own the code"]}],"dividers":["the wall"],"across":[{"label":"a release, untested","from":0,"to":1}]}
- 2 sides (3 allowed), each with up to ${MAX_ITEMS} short items. "dividers" names each barrier BETWEEN neighbours: one label for 2 sides, two for 3.
- "across" is up to ${MAX_ACROSS} things thrown over a barrier. "from"/"to" are side numbers, 0 is the leftmost, and they must be NEIGHBOURS — nothing crosses two barriers.
- Items under 5 words, arrow labels under 8. Put the concerns that CAUSE the friction in "items" and the thing that gets flung over in "across".`,
  example: {
    sides: [
      { label: 'Dev', items: ['ship features fast', 'own the code', 'measured on change'] },
      { label: 'Ops', items: ['keep it up', 'own the pager', 'measured on uptime'] },
    ],
    dividers: ['the wall of confusion'],
    across: [
      { label: 'a release, never run outside CI', from: 0, to: 1 },
      { label: 'a 3am page, no context', from: 1, to: 0 },
    ],
  },
  parse,
  emit,
};
