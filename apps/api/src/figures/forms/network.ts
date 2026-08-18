// ── network: nodes and links in a named topology ─────────────────────────────
//
// The form for "what is wired to what". This is the picture the old prompt-only
// pipeline could not draw at all: asked for a three-tier web architecture it emitted
// Browser -> nginx -> app -> db as four boxes in a row, which deletes the only facts
// worth drawing — that there are TWO app servers behind the ONE load balancer, and
// that both of them reach the same database. A row of boxes can only say "then".
//
// So the model never places a node. It names a TOPOLOGY and code owns every
// coordinate:
//   tiers — rows by the node's "tier" number, each row centred, colour carried by tier;
//   star  — hub in the middle, spokes on an ellipse around it;
//   ring  — everyone on an ellipse, wired to their neighbours;
//   mesh  — everyone on an ellipse, all pairs (the n(n-1)/2 picture);
//   bus   — one shared spine, every node tapped onto it, conversations bowed below.
//
// For the three radial layouts the ellipse is GROWN until no box touches another AND
// no link passes through a box it does not end at — so "an arrow drawn through a box",
// which the readability lint flags across half the stored corpus, is not a bug that can
// occur here, it is the loop's exit condition. In `tiers` the same guarantee comes from
// trying a straight line, then bows of increasing bend, and ending at a routed elbow
// through the margin column, which is empty by construction and so always available.
//
// Link labels are placed last, greedily, each one becoming an obstacle for the next. A
// label with nowhere clear to go is DROPPED, never smeared over a box or over another
// label — `layout()` is deterministic and `parse` runs it too, purely to learn which
// labels the geometry had no room for, so a dropped one comes back as an Adjustment
// the caller can log instead of vanishing silently.
import {
  BBox, CANVAS_W, body, figure, fillOf, n, nid, pt, strokeOf, textWidth, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, bool, clip, labelled, list, num, obj, oneOf, optStr,
} from './types.js';

/**
 * Repair one collision inside the kit's escaper, on already-escaped text.
 *
 * `tex()` turns a backslash into `\textbackslash{}` and its next rule then escapes the
 * braces it just wrote, so `C:\path\to` reaches the reader as `C:\{}path\{}to` — and
 * `lineWidth()` measures the wreckage as 28 characters, which inflates the box around
 * it. This belongs in kit.ts (see the report), and is repaired here rather than left
 * visible because printed `\{}` is the same class of silent garbage as the `¡script¿`
 * that shipped. A no-op once the kit is fixed.
 */
const unmangle = (line: string) => line.replace(/\\textbackslash\\\{\\\}/g, '\\textbackslash{}');
/** wrapCapped, with that repair applied to every line before anything measures them. */
const wrapFix = (raw: unknown, maxCm: number, maxLines: number, font?: string) =>
  wrapCapped(raw, maxCm, maxLines, font).map(unmangle);

const TOPOLOGIES = ['tiers', 'star', 'ring', 'mesh', 'bus'] as const;
type Topology = typeof TOPOLOGIES[number];

interface Node {
  label: string;
  /** Optional 2-3 word descriptor, set small under the label INSIDE the box. */
  role: string;
  /** Row index for `tiers`, 0 everywhere else. `-1` until parse resolves it. */
  tier: number;
}
interface Link { from: number; to: number; label: string; }

export interface NetworkSpec {
  topology: Topology;
  /** Arrowheads. On by default for `tiers` (a request path), off for the wire topologies. */
  directed: boolean;
  nodes: Node[];
  links: Link[];
}

// Per-topology caps, because "how many fit" is a different number for a row and a ring.
// Mesh is the tightest: 6 nodes is already 15 chords and 7 is a scribble. Bus is next,
// because every node has to sit side by side along one cable.
const NODE_CAP: Record<Topology, number> = { tiers: 10, star: 8, ring: 8, mesh: 6, bus: 6 };
const MAX_LINKS = 14;
const MAX_TIERS = 5;   // one per series colour; a sixth band stops being decodable
const ROW_MAX = 5;     // a tier wider than this is split into balanced sub-rows

// ── Parse ────────────────────────────────────────────────────────────────────

/** Loose key for matching a link's from/to against a node's label. */
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * The wiring a topology implies when the model sends no links.
 *
 * Worth having because "draw me a full mesh of 5 brokers" is a request whose links are
 * completely determined — making the model enumerate 10 pairs is a round-trip spent on
 * something code already knows, and it will get one of them backwards.
 */
function impliedLinks(topology: Topology, nodes: Node[]): Link[] {
  const N = nodes.length;
  const out: Link[] = [];
  if (topology === 'star') {
    for (let i = 1; i < N; i++) out.push({ from: 0, to: i, label: '' });
  } else if (topology === 'ring') {
    for (let i = 0; i < N; i++) out.push({ from: i, to: (i + 1) % N, label: '' });
  } else if (topology === 'mesh') {
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) out.push({ from: i, to: j, label: '' });
  } else if (topology === 'tiers') {
    // Every node in a tier to every node in the next: the default reading of an
    // architecture drawn as tiers, and what makes a bare list of tiered nodes drawable.
    const tiers = [...new Set(nodes.map((nd) => nd.tier))].sort((a, b) => a - b);
    for (let t = 0; t + 1 < tiers.length; t++) {
      const up = nodes.map((nd, i) => (nd.tier === tiers[t] ? i : -1)).filter((i) => i >= 0);
      const dn = nodes.map((nd, i) => (nd.tier === tiers[t + 1] ? i : -1)).filter((i) => i >= 0);
      for (const a of up) for (const b of dn) out.push({ from: a, to: b, label: '' });
    }
  }
  // `bus` deliberately implies nothing: on a bus the nodes are not wired to each other,
  // they are wired to the same piece of cable, and the spine already says that.
  return out;
}

function parse(raw: unknown): ParseResult<NetworkSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);
  const topology = oneOf(r.topology ?? r.layout ?? r.arrangement, TOPOLOGIES, 'tiers');

  const items = list(r.nodes ?? r.hosts ?? r.devices ?? r.services, 'nodes', 2, NODE_CAP[topology], adjustments);
  const nodes: Node[] = items.map((it) => {
    const { label, rec } = labelled(it, 'nodes');
    // Presence, not value: `tier: 0` is a real top row and must not read as "missing",
    // which is exactly what a -1 sentinel coerced through num() would have done.
    const rawTier = rec.tier ?? rec.layer ?? rec.level ?? rec.row;
    const given = rawTier !== undefined && rawTier !== null && rawTier !== '';
    return {
      label: clip(label, 26),
      role: optStr(rec.role ?? rec.note ?? rec.kind ?? rec.detail ?? rec.sub, 30),
      tier: given ? Math.max(0, Math.round(num(rawTier, 'tier', 0))) : -1,
    };
  });

  // ── Tiers ─────────────────────────────────────────────────────────────────
  if (topology === 'tiers') {
    if (nodes.every((nd) => nd.tier < 0)) {
      // No tiers at all is still drawable, and one node per row is the honest reading of
      // an ordered list — it degrades to a vertical chain rather than to nothing.
      nodes.forEach((nd, i) => { nd.tier = i; });
      adjustments.push({ field: 'nodes[].tier', note: 'no node carried a "tier" — gave each its own row, top to bottom' });
    } else {
      let last = 0, filled = 0;
      for (const nd of nodes) { if (nd.tier < 0) { nd.tier = last; filled++; } else last = nd.tier; }
      if (filled) adjustments.push({ field: 'nodes[].tier', note: `${filled} node(s) had no "tier" — put them on the row above them` });
    }
    const distinct = [...new Set(nodes.map((nd) => nd.tier))].sort((a, b) => a - b);
    if (distinct.length > MAX_TIERS) {
      adjustments.push({ field: 'nodes[].tier', note: `${distinct.length} tiers is past the ${MAX_TIERS} the canvas holds — merged the deepest ones onto the last row` });
    }
    // Rank-compress: tiers 0/2/7 become rows 0/1/2, so a model that numbered by OSI
    // layer or by port gets the rows it meant instead of four empty bands.
    const rank = new Map(distinct.map((t, i) => [t, Math.min(i, MAX_TIERS - 1)]));
    for (const nd of nodes) nd.tier = rank.get(nd.tier) as number;
  } else {
    for (const nd of nodes) nd.tier = 0;
  }

  // ── Links ─────────────────────────────────────────────────────────────────
  const byKey = new Map<string, number>();
  nodes.forEach((nd, i) => { if (!byKey.has(key(nd.label))) byKey.set(key(nd.label), i); });
  const names = nodes.map((nd) => `"${nd.label}"`).join(', ');
  /** Resolve one endpoint: the label, an index (0- or 1-based), or an unambiguous prefix. */
  const resolve = (v: unknown, field: string): number => {
    const s = String(v ?? '').trim();
    const k = key(s);
    if (k && byKey.has(k)) return byKey.get(k) as number;
    if (/^\d+$/.test(s)) {
      const i = parseInt(s, 10);
      if (i >= 0 && i < nodes.length) return i;
      if (i - 1 >= 0 && i - 1 < nodes.length) return i - 1;
    }
    if (k.length >= 3) {
      const hits = [...byKey.entries()].filter(([kk]) => kk.startsWith(k) || k.startsWith(kk));
      if (hits.length === 1) return hits[0][1];
    }
    throw new SpecError(`"${field}" is ${s ? `"${s}"` : 'missing'}, which is not one of the nodes. `
      + `Copy a node's "label" exactly — one of: ${names}.`);
  };

  const rawLinks = r.links ?? r.edges ?? r.connections ?? r.wires;
  let wanted: Link[];
  if (!Array.isArray(rawLinks) || !rawLinks.length) {
    wanted = impliedLinks(topology, nodes);
    if (wanted.length > MAX_LINKS + 4) {
      adjustments.push({ field: 'links', note: `no links given and the topology implies ${wanted.length} — drew the first ${MAX_LINKS + 4}` });
      wanted = wanted.slice(0, MAX_LINKS + 4);
    } else if (wanted.length) {
      adjustments.push({ field: 'links', note: `no links given — wired the ${topology} default (${wanted.length} links)` });
    }
  } else {
    const given = list(rawLinks, 'links', 1, MAX_LINKS, adjustments);
    wanted = given.map((it, i) => {
      const rec = obj(it);
      return {
        from: resolve(rec.from ?? rec.source ?? rec.a ?? rec.src, `links[${i}].from`),
        to: resolve(rec.to ?? rec.target ?? rec.b ?? rec.dst, `links[${i}].to`),
        label: optStr(rec.label ?? rec.via ?? rec.protocol ?? rec.port ?? rec.note, 30),
      };
    });
  }

  // A link is a wire, so A-B and B-A are the same wire. Keeping both would draw one line
  // twice with two labels fighting over the same midpoint — the second always loses, and
  // the reader sees a figure that quietly forgot one of them.
  const seen = new Map<string, Link>();
  let dupes = 0, loops = 0;
  for (const l of wanted) {
    if (l.from === l.to) { loops++; continue; }
    const k = l.from < l.to ? `${l.from}:${l.to}` : `${l.to}:${l.from}`;
    const prev = seen.get(k);
    if (!prev) seen.set(k, l);
    else { if (!prev.label && l.label) prev.label = l.label; dupes++; }
  }
  if (loops) adjustments.push({ field: 'links', note: `dropped ${loops} link(s) whose "from" and "to" are the same node` });
  if (dupes) adjustments.push({ field: 'links', note: `${dupes} link(s) repeated a pair — a link is a wire, so A-B and B-A are one line` });

  const spec: NetworkSpec = {
    topology,
    directed: bool(r.directed ?? r.arrows ?? r.flow, topology === 'tiers'),
    nodes,
    links: [...seen.values()],
  };

  // Layout is deterministic and cheap, so run it here purely to learn which labels the
  // geometry has no clear room for. Any other arrangement means a label disappearing
  // from the picture with nothing anywhere saying it did.
  for (const lost of layout(spec).dropped) {
    adjustments.push({ field: 'links[].label', note: `dropped "${lost}" — no clear space beside that link` });
  }

  return { spec, adjustments };
}

// ── Geometry ─────────────────────────────────────────────────────────────────
// Local to this form on purpose: this is the bookkeeping for "does this line pass
// through something", which is the whole job here and must not drift with anyone
// else's needs. Everything is sampled rather than solved — a Bezier and an elbow then
// answer the clearance question through the same three lines of code.

interface Pt { x: number; y: number; }
/** Centre plus FULL extents, matching BBox.addRect so the two never disagree. */
interface Rect { x: number; y: number; w: number; h: number; }

const RAD = Math.PI / 180;
const inRect = (r: Rect, p: Pt, pad = 0) =>
  Math.abs(p.x - r.x) <= r.w / 2 + pad && Math.abs(p.y - r.y) <= r.h / 2 + pad;
const rectsOverlap = (a: Rect, b: Rect, pad = 0) =>
  Math.abs(a.x - b.x) < (a.w + b.w) / 2 + pad && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + pad;

/** Sample a straight run. */
function seg(a: Pt, b: Pt, steps = 26): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= steps; i++) out.push({ x: a.x + (b.x - a.x) * i / steps, y: a.y + (b.y - a.y) * i / steps });
  return out;
}
/** Sample a cubic Bezier — the clearance test and the bounding box both read these. */
function curve(p0: Pt, c1: Pt, c2: Pt, p3: Pt, steps = 26): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push({ x: a * p0.x + b * c1.x + c * c2.x + d * p3.x, y: a * p0.y + b * c1.y + c * c2.y + d * p3.y });
  }
  return out;
}
/** Sample a polyline, so an elbow is testable by exactly the same code as a straight link. */
const poly = (ps: Pt[]): Pt[] => ps.slice(1).flatMap((p, i) => seg(ps[i], p, 12));

/** Unit normal, to the left of travel, at sample `i` of a traced path. */
function normalAt(pts: Pt[], i: number): Pt {
  const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
  const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
  return { x: -dy / L, y: dx / L };
}

/**
 * How far a label's own box reaches along (px,py) — its support function.
 * Half its HEIGHT clears a horizontal line, half its WIDTH clears a vertical one, and
 * a fixed offset for both is how a label ends up floating away from a diagonal.
 */
const reach = (px: number, py: number, w: number, h: number) =>
  (Math.abs(px) * w + Math.abs(py) * h) / 2;

// ── Layout ───────────────────────────────────────────────────────────────────
/**
 * Everything geometric, in one deterministic pass: `emit` draws what comes back and
 * `parse` reads only `dropped` from it. Total by construction — it must never throw,
 * because parse calls it on a spec it has already declared valid.
 */
function layout(spec: NetworkSpec): { lines: string[]; size: { w: number; h: number }; dropped: string[] } {
  const { nodes, links, topology, directed } = spec;
  const N = nodes.length;
  const dropped: string[] = [];

  // ── Measure ───────────────────────────────────────────────────────────────
  // How many boxes end up side by side decides how narrow the text wraps. A ring never
  // puts more than about three across, so it gets the generous width; a five-wide tier
  // gets the narrow one, and wraps to two lines instead of shrinking the whole figure.
  const tierCounts = topology === 'tiers'
    ? [...new Set(nodes.map((nd) => nd.tier))].map((t) => nodes.filter((nd) => nd.tier === t).length)
    : [];
  const across = topology === 'tiers' ? Math.min(ROW_MAX, Math.max(...tierCounts))
    : topology === 'bus' ? N : 3;
  const wrapW = across >= 5 ? 1.65 : across === 4 ? 2.0 : 2.45;

  const wrapped = nodes.map((nd) => wrapCapped(nd.label, wrapW, 2));
  const roles = nodes.map((nd) => (nd.role ? wrapCapped(nd.role, wrapW + 0.3, 1, 'scriptsize') : []));
  const anyRole = roles.some((l) => l.length);
  // No upper clamp on the width. Capping it at "what usually fits" is how a long single
  // word ends up hanging out of its own frame, and TikZ would silently widen the node
  // past the boxW every collision test below is using.
  const boxW = Math.max(1.55,
    Math.max(0, ...wrapped.map((l) => textWidth(l)), ...roles.map((l) => textWidth(l, 'scriptsize'))) + 0.52);
  const boxH = Math.max(0.78, 0.34 * Math.max(...wrapped.map((l) => l.length)) + (anyRole ? 0.3 : 0) + 0.46);

  const lab = links.map((l) => (l.label ? wrapCapped(l.label, 2.3, 2, 'scriptsize') : []));
  const labW = lab.map((l) => (l.length ? textWidth(l, 'scriptsize') + 0.14 : 0));
  const labH = lab.map((l) => (l.length ? 0.3 * l.length + 0.12 : 0));
  const maxLabH = Math.max(0, ...labH);

  // ── Rows, for the one topology that has them ──────────────────────────────
  // A tier wider than the canvas is split into balanced sub-rows: five wide boxes do not
  // fit at a legible size and two rows of three do. The cap comes from the MEASURED box,
  // not from a constant, so wide labels cost columns instead of costing legibility.
  const rows: number[][] = [];
  if (topology === 'tiers') {
    const rowCap = Math.max(1, Math.min(ROW_MAX, Math.floor((CANVAS_W + 0.85) / (boxW + 0.85))));
    for (const t of [...new Set(nodes.map((nd) => nd.tier))].sort((a, b) => a - b)) {
      const idx = nodes.map((nd, i) => (nd.tier === t ? i : -1)).filter((i) => i >= 0);
      const per = Math.ceil(idx.length / Math.ceil(idx.length / rowCap));
      for (let s = 0; s < idx.length; s += per) rows.push(idx.slice(s, s + per));
    }
  }

  // ── Place the nodes ───────────────────────────────────────────────────────
  const P: Pt[] = nodes.map(() => ({ x: 0, y: 0 }));
  const DROP = 0.78;                 // bus: box bottom down to the spine
  let spine: { x0: number; x1: number } | null = null;
  let hub = -1;                      // star only

  if (topology === 'tiers') {
    // The row gap has to hold a link label standing beside a near-vertical line, and the
    // column gap one lying along a same-row hop. Sizing both from the measured labels is
    // what stops "HTTP 8000" printing across the box underneath it.
    // Column offset from a row's centre, in box-pitches — known before any coordinate is,
    // which is what lets the gaps be sized from the shape the links will have.
    const rowOf = new Map<number, number>(), colOf = new Map<number, number>();
    rows.forEach((row, r) => row.forEach((i, j) => {
      rowOf.set(i, r); colOf.set(i, j - (row.length - 1) / 2);
    }));
    let sameRowW = 0, fanW = 0;
    links.forEach((l, i) => {
      if (rowOf.get(l.from) === rowOf.get(l.to)) sameRowW = Math.max(sameRowW, labW[i]);
      // A labelled link that also moves sideways is a fan-out leg, and its label has to
      // stand BESIDE a diagonal — which costs vertical room, not horizontal. Without this
      // the row gap only fits the label's height, the label gets shoved off the diagonal
      // into the wedge between two arrows, and the reader cannot tell which it names.
      else if (colOf.get(l.from) !== colOf.get(l.to)) fanW = Math.max(fanW, labW[i]);
    });
    const gapX = Math.max(0.85, Math.min(2.3, sameRowW ? sameRowW + 0.3 : 0));
    const gapY = Math.max(1.05, maxLabH + 0.66, fanW ? 0.6 * fanW + maxLabH + 0.42 : 0);
    rows.forEach((row, r) => row.forEach((i) => {
      P[i] = { x: (colOf.get(i) as number) * (boxW + gapX), y: -r * (boxH + gapY) };
    }));
  } else if (topology === 'bus') {
    const stepX = boxW + 0.4;
    nodes.forEach((_, i) => { P[i] = { x: (i - (N - 1) / 2) * stepX, y: DROP + boxH / 2 }; });
    spine = { x0: P[0].x - boxW / 2 - 0.45, x1: P[N - 1].x + boxW / 2 + 0.45 };
  } else {
    // ── The radial layouts ──────────────────────────────────────────────────
    // The hub is whichever node the most links touch — so a model that lists the switch
    // last still gets it in the middle, and nothing depends on node order.
    const deg = nodes.map((_, i) => links.filter((l) => l.from === i || l.to === i).length);
    hub = topology === 'star' ? deg.indexOf(Math.max(...deg)) : -1;
    const ring = nodes.map((_, i) => i).filter((i) => i !== hub);
    const m = ring.length;
    // Start angle: two nodes belong side by side rather than stacked, and four read as a
    // square rather than as a diamond, because these boxes are wider than they are tall.
    const start = m === 2 ? 180 : m === 4 ? 135 : 90;
    const ang = ring.map((_, j) => start - (j * 360) / m);
    const AX = 1.0, AY = 0.62;       // the canvas is 14x10, so the ring is an ellipse

    const put = (k: number) => {
      ring.forEach((i, j) => { P[i] = { x: AX * k * Math.cos(ang[j] * RAD), y: AY * k * Math.sin(ang[j] * RAD) }; });
      if (hub >= 0) P[hub] = { x: 0, y: 0 };
    };
    // Grow until nothing touches AND no link crosses a box it does not end at. This loop
    // IS the no-overlap guarantee for star/ring/mesh: there is no second attempt and no
    // fallback that draws through something.
    const clear = () => {
      const bx = P.map((p) => ({ x: p.x, y: p.y, w: boxW, h: boxH }));
      for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) if (rectsOverlap(bx[i], bx[j], 0.34)) return false;
      for (const l of links) {
        const pts = seg(P[l.from], P[l.to]);
        for (let i = 0; i < N; i++) {
          if (i === l.from || i === l.to) continue;
          if (pts.some((p) => inRect(bx[i], p, 0.16))) return false;
        }
      }
      return true;
    };
    let k = 0.9;
    put(k);
    for (let guard = 0; guard < 200 && !clear(); guard++) { k += 0.06; put(k); }
  }

  const boxes: Rect[] = P.map((p) => ({ x: p.x, y: p.y, w: boxW, h: boxH }));
  const xL = Math.min(...boxes.map((b) => b.x - b.w / 2));
  const xR = Math.max(...boxes.map((b) => b.x + b.w / 2));
  // The middle of everything. Every label is pushed AWAY from it first, which is what
  // puts the two labels of a fan-out on the outsides of the V instead of both inside the
  // wedge between the arrows, where neither can be read as belonging to either one.
  const cx = (xL + xR) / 2;
  const cy = (Math.min(...boxes.map((b) => b.y - b.h / 2)) + Math.max(...boxes.map((b) => b.y + b.h / 2))) / 2;

  // ── Draw ──────────────────────────────────────────────────────────────────
  // Three passes, in z-order: boxes, then wires, then labels. Labels last is not a
  // detail — it is the only reason a knockout fill works.
  const out: string[] = [];
  const wires: string[] = [];
  const marks: string[] = [];
  const bb = new BBox();
  const placedLabels: Rect[] = [];
  const drawn: Pt[][] = [];          // every path already on the page

  nodes.forEach((nd, i) => {
    // Colour carries the tier, which is the one thing here a reader should get without
    // reading: everything on a row is the same kind of thing. The wire topologies have no
    // tiers, so they stay in one calm colour and only a star's hub is picked out.
    const slot = topology === 'tiers' ? nd.tier : (i === hub ? 1 : 0);
    const text = roles[i].length
      ? body([...wrapped[i], `{\\scriptsize\\color{figmute} ${roles[i].join(' ')}}`])
      : body(wrapped[i]);
    out.push(`  \\node[fbox, fill=${fillOf(slot)}, draw=${strokeOf(slot)}!35!figline, `
      + `minimum width=${n(boxW)}cm, minimum height=${n(boxH)}cm] (${nid('nd', i)}) at ${pt(P[i].x, P[i].y)} {${text}};`);
    bb.addRect(P[i].x, P[i].y, boxW, boxH);
  });

  // The bus medium: one spine, a terminator at each end, and a tap where each node drops
  // onto it. Drawing the cable is the whole point of the form — on a bus the nodes are
  // not connected to each other, they are connected to the same piece of wire.
  if (spine) {
    out.push(`  \\draw[fbare, line width=0.9pt] ${pt(spine.x0, 0)} -- ${pt(spine.x1, 0)};`);
    for (const x of [spine.x0, spine.x1]) out.push(`  \\draw[fbare, line width=0.9pt] ${pt(x, -0.17)} -- ${pt(x, 0.17)};`);
    nodes.forEach((_, i) => {
      out.push(`  \\draw[fbare] (${nid('nd', i)}.south) -- ${pt(P[i].x, 0)};`);
      out.push(`  \\fill[figmute] ${pt(P[i].x - 0.06, -0.06)} rectangle ${pt(P[i].x + 0.06, 0.06)};`);
    });
    bb.add(spine.x0, -0.17).add(spine.x1, 0.17);
  }

  // ── Where a label may sit ─────────────────────────────────────────────────
  // One rule: never on a box and never on another label. Landing on a LINE is survivable
  // — it gets a knockout fill — and having nowhere at all to go means the label is
  // dropped, which parse reports. That is the difference between a figure missing one
  // fact and a figure with two words printed on top of each other.
  const labelFatal = (r: Rect) =>
    boxes.some((b) => rectsOverlap(r, b, 0.05)) || placedLabels.some((l) => rectsOverlap(r, l, 0.06));
  /** Clearance from a rectangle's edge to a point; 0 once the point is inside. */
  const gapTo = (r: Rect, p: Pt) =>
    Math.hypot(Math.max(0, Math.abs(p.x - r.x) - r.w / 2), Math.max(0, Math.abs(p.y - r.y) - r.h / 2));
  const nearest = (r: Rect, path: Pt[]) => Math.min(...path.map((p) => gapTo(r, p)));

  /**
   * Find somewhere for one link's label, or return null and let the caller drop it.
   *
   * Every candidate is SCORED rather than taken first-fit, because "does not overlap
   * anything" turned out not to be the same as "readable". A fan-out's two labels both
   * cleared every box by sitting in the wedge between the two arrows, equidistant from
   * both, naming neither — so a candidate nearer to somebody else's wire than to its own
   * is penalised as heavily as one drawn over a line.
   */
  const hang = (own: Pt[], cand: Pt[], w: number, h: number, prefer: number) => {
    const others = drawn.filter((p) => p !== own);
    const along = [0.5, 0.4, 0.6, 0.32, 0.68];
    // Preferred side first at each position, then the other side, then further out.
    // Sliding along the line before pushing away from it keeps a label attached to its
    // own link: one shunted 0.7cm sideways belongs to whatever is nearest instead.
    const spots = [0, 0.34, 0.72].flatMap((extra) => along.flatMap((t) => [
      { t, side: prefer, extra }, { t, side: -prefer, extra },
    ]));
    let best: { at: Pt; knock: boolean; score: number } | null = null;
    for (const { t, side, extra } of spots) {
      const i = Math.round(t * (cand.length - 1));
      const nm = normalAt(cand, i);
      const off = 0.13 + extra + reach(nm.x, nm.y, w, h);
      const at = { x: cand[i].x + side * off * nm.x, y: cand[i].y + side * off * nm.y };
      const r: Rect = { x: at.x, y: at.y, w, h };
      if (labelFatal(r)) continue;
      const over = others.filter((path) => path.some((p) => inRect(r, p, 0.02))).length;
      const confused = Math.min(Infinity, ...others.map((path) => nearest(r, path))) < nearest(r, own) + 0.12;
      const score = 3 * over + (confused ? 2 : 0) + 1.5 * extra + (side === prefer ? 0 : 0.4);
      if (!best || score < best.score) best = { at, knock: over > 0, score };
      if (score === 0) break;
    }
    return best;
  };

  // ── The links ─────────────────────────────────────────────────────────────
  const style = directed ? 'fedge' : 'fbare';
  const hits = (pts: Pt[], skip: number[]) =>
    boxes.filter((b, i) => !skip.includes(i) && pts.some((p) => inRect(b, p, 0.13))).length;

  // Shortest first: a hop between neighbours has exactly one sensible route and no room
  // to negotiate, so it claims its space before a long link starts hunting for a detour.
  const order = links.map((_, i) => i)
    .sort((a, b) => {
      const d = (l: Link) => Math.hypot(P[l.to].x - P[l.from].x, P[l.to].y - P[l.from].y);
      return d(links[a]) - d(links[b]);
    });

  // bus only: every conversation gets its own lane under the spine, each deep enough to
  // hold its label between the cable and the apex of its own bow. Shortest first means
  // the lanes nest instead of crossing.
  let bowDepth = Math.max(0.62, maxLabH + 0.36);

  for (const i of order) {
    const l = links[i];
    const A = nid('nd', l.from), B = nid('nd', l.to);
    const a = P[l.from], b = P[l.to];
    let path = '', pts: Pt[] = [];
    let toward = false;              // put the label inside the route, not off the plate

    if (spine) {
      // On a bus nobody is wired to anybody: both ends tap the same cable. So a named
      // conversation is drawn as a bow under the spine between the two taps.
      const h = bowDepth / 0.75;     // a cubic reaches ~3/4 of the way to its controls
      const p0 = { x: a.x, y: 0 }, p3 = { x: b.x, y: 0 };
      const c1 = { x: a.x, y: -h }, c2 = { x: b.x, y: -h };
      pts = curve(p0, c1, c2, p3);
      path = `${pt(p0.x, p0.y)} .. controls ${pt(c1.x, c1.y)} and ${pt(c2.x, c2.y)} .. ${pt(p3.x, p3.y)}`;
      bowDepth += Math.max(0.55, maxLabH + 0.42);
      toward = true;
    } else {
      // Straight if it is clear, then bows of increasing bend either side, and finally —
      // for the link asked to skip two rows — an elbow out through the margin column,
      // which is outside every box by construction and so is always available.
      const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
      const px = -uy, py = ux;
      const cands = [0, 0.42, -0.42, 0.85, -0.85, 1.35, -1.35].filter((s) => Math.abs(s) <= 0.6 * L);
      let best: { s: number; c1: Pt; c2: Pt; pts: Pt[]; bad: number } | null = null;
      for (const s of cands) {
        const h = (4 / 3) * s;
        const c1 = { x: a.x + 0.3 * L * ux + h * px, y: a.y + 0.3 * L * uy + h * py };
        const c2 = { x: b.x - 0.3 * L * ux + h * px, y: b.y - 0.3 * L * uy + h * py };
        const q = s === 0 ? seg(a, b) : curve(a, c1, c2, b);
        const bad = hits(q, [l.from, l.to]);
        if (!best || bad < best.bad) best = { s, c1, c2, pts: q, bad };
        if (!bad) break;
      }
      const e = best as NonNullable<typeof best>;
      if (e.bad === 0) {
        pts = e.pts;
        path = e.s === 0 ? `(${A}) -- (${B})`
          : `(${A}) .. controls ${pt(e.c1.x, e.c1.y)} and ${pt(e.c2.x, e.c2.y)} .. (${B})`;
      } else {
        const right = (a.x + b.x) / 2 >= cx;
        const xM = right ? xR + 0.55 : xL - 0.55;
        const face = right ? 'east' : 'west';
        const ax = right ? a.x + boxW / 2 : a.x - boxW / 2;
        const bx = right ? b.x + boxW / 2 : b.x - boxW / 2;
        pts = poly([{ x: ax, y: a.y }, { x: xM, y: a.y }, { x: xM, y: b.y }, { x: bx, y: b.y }]);
        path = `(${A}.${face}) -- ${pt(xM, a.y)} -- ${pt(xM, b.y)} -- (${B}.${face})`;
        toward = true;
      }
    }

    wires.push(`  \\draw[${style}] ${path};`);
    for (const p of pts) bb.add(p.x, p.y);
    drawn.push(pts);

    if (!labW[i]) continue;
    // Only the middle of a path is a candidate: the ends are the part TikZ clips away
    // inside the two boxes, and a label sitting there reads as belonging to the box.
    const mid = pts.slice(Math.floor(pts.length * 0.22), Math.ceil(pts.length * 0.78) + 1);
    const cand = mid.length >= 3 ? mid : pts;
    // Which way is "outward" here — the side of the line facing away from the middle of
    // the figure. A detour already went outward, so its label goes back the other way.
    const j = Math.round((cand.length - 1) / 2);
    const nm = normalAt(cand, j);
    const away = (cand[j].x - cx) * nm.x + (cand[j].y - cy) * nm.y;
    const outward = away >= 0 ? 1 : -1;
    const spot = hang(pts, cand, labW[i], labH[i], toward ? -outward : outward);
    if (!spot) { dropped.push(links[i].label); continue; }
    marks.push(`  \\node[flab${spot.knock ? ', fill=figpaper, inner sep=1.2pt' : ''}] `
      + `at ${pt(spot.at.x, spot.at.y)} {${body(lab[i])}};`);
    placedLabels.push({ x: spot.at.x, y: spot.at.y, w: labW[i], h: labH[i] });
    bb.addRect(spot.at.x, spot.at.y, labW[i], labH[i]);
  }

  return { lines: [...out, ...wires, ...marks], size: bb.size, dropped };
}

function emit(spec: NetworkSpec): string {
  const { lines, size } = layout(spec);
  return `% form: network\n${figure(lines, size)}`;
}

export const networkForm: Form<NetworkSpec> = {
  id: 'network',
  title: 'Network — nodes and links in a topology',
  when: 'WHAT IS WIRED TO WHAT: a 3-tier web architecture, replicas behind a load balancer, a star/ring/mesh/bus LAN, a service dependency map, a cluster of peers — any picture whose point is the shape of the connections rather than the order of anything.',
  notFor: 'the order of steps along one path (use flow), messages exchanged over time between two parties (use sequence), a hierarchy with one root and no cross-links (use tree), states a thing moves between on events (use state), or the fields inside one packet (use packet).',
  shape: `{"topology":"tiers|star|ring|mesh|bus","nodes":[{"label":"nginx","role":"optional 2-3 words","tier":1}],"links":[{"from":"Browser","to":"nginx","label":"HTTPS 443"}]}
- topology picks the layout: tiers = rows, "tier" 0 at the top (clients / edge / app / data); star = hub plus spokes; ring, mesh, bus = one shared medium.
- 2 to 10 nodes (mesh and bus: 6; star and ring: 8). "tier" is read only by tiers.
- "from"/"to" must copy a node's "label" exactly. A-B and B-A are the same link.
- Omit "links" for the topology's default wiring (tiers: each tier to the next; star: hub to all; ring: neighbours; mesh: all pairs).
- A link "label" is what travels it — a protocol, a port, a payload — under 3 words. Leave it out when it adds nothing.`,
  example: {
    topology: 'tiers',
    directed: true,
    nodes: [
      { label: 'Browser', role: 'TLS 1.3', tier: 0 },
      { label: 'nginx', role: 'terminates TLS', tier: 1 },
      { label: 'api-1', role: 'gunicorn', tier: 2 },
      { label: 'api-2', role: 'gunicorn', tier: 2 },
      { label: 'Postgres', role: 'primary', tier: 3 },
      { label: 'Redis', role: 'sessions', tier: 3 },
    ],
    links: [
      { from: 'Browser', to: 'nginx', label: 'HTTPS 443' },
      { from: 'nginx', to: 'api-1', label: 'HTTP 8000' },
      { from: 'nginx', to: 'api-2', label: 'HTTP 8000' },
      { from: 'api-1', to: 'Postgres', label: 'pool of 20' },
      { from: 'api-2', to: 'Postgres' },
      { from: 'api-1', to: 'Redis' },
      { from: 'api-2', to: 'Redis', label: 'session GET' },
    ],
  },
  parse,
  emit,
};
