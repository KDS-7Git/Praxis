// ── compare: two or three panels, differences aligned ────────────────────────
//
// The whole value of this form is the LEFT COLUMN. "TCP is reliable, UDP is fast"
// as two bullet lists asks the reader to hold one list in their head while they
// read the other; the same content with an `aspects` column lets the eye travel
// along one row — ordering: guaranteed / none — and the difference is read rather
// than reconstructed. So the aligned grid is the primary layout, and the two
// independent bullet lists are the fallback for when the model genuinely has no
// shared criteria to name.
//
// Which means row heights are the max over the WHOLE row, never per cell: one
// three-line cell pushes its neighbours' rows down with it, or the alignment the
// form exists for is a lie. Same reason every panel is one width.
import {
  BBox, body, clamp, figure, fillOf, lineWidth, n, nid, pt, strokeOf, tex, wrapCapped,
} from './kit.js';
import { type Adjustment, type Form, type ParseResult, SpecError, labelled, list, obj, optStr } from './types.js';

interface Panel { title: string; cells: string[]; }
export interface CompareSpec {
  /** The shared criteria, one per row. Empty = fall back to independent bullet lists. */
  aspects: string[];
  panels: Panel[];
}

const MIN_PANELS = 2;
const MAX_PANELS = 3;
const MAX_ROWS = 8;
/** A cell that was never supplied. Reads as "not applicable" rather than a hole in the grid. */
const EMPTY_CELL = '--';

// ── Geometry constants ───────────────────────────────────────────────────────
// LH/CAP are measured, not guessed: at \small the baseline step is ~0.38cm and one
// line of ink is ~0.32cm tall. Every row height is built from those two so a
// separator rule can never be drawn through a descender.
const LH = 0.38;
const CAP = 0.32;
const PAD_X = 0.34;   // panel inner side padding
const GAP_P = 0.28;   // between panels
const GAP_A = 0.36;   // between the aspect column and the first panel
const BULLET = 0.24;  // dot + space, fallback layout only
/** Kept under CANVAS_W so the figure is never scaled down purely for being wide. */
const MAX_W = 13.8;

const nodeH = (lines: number) => CAP + LH * Math.max(0, lines - 1);

// ── Local width correction ───────────────────────────────────────────────────
// kit's lineWidth() charges every `\command{}` escape one narrow glyph, which is
// right for \textbackslash{} but about half of what `>` `<` `|` `&` occupy at \small.
// It only matters where a whole cell is shell syntax — `a | b > out.txt 2>&1`
// measured ~0.2cm narrow and spent nearly all of the panel's side padding, and
// DevOps cells look exactly like that. Corrected here rather than in kit.ts,
// which 17 other forms are sized against.
const WIDE_ESC = /\\(textgreater|textless|textbar|textasciitilde|textasciicircum)\{\}|\\[&%$#]/g;
const realWidth = (lines: string[]) =>
  Math.max(0, ...lines.map((l) => lineWidth(l) + 0.09 * (l.match(WIDE_ESC)?.length ?? 0)));

/**
 * Split a token that is wider than the column it has to live in.
 *
 * wrap() breaks on spaces and cannot break a word, so `net.ipv4.tcp_rmem` lands on one
 * line and hangs straight out of the panel — and curriculum cells are full of sysctl
 * names, class names and paths. Pieces are cut after a separator or before a camelCase
 * hump where there is one — `RcvBufferExhausted / Exception` rather than `…Excepti /
 * on` — and each piece is made as wide as the column allows, so two pieces can never
 * share a line and expose the join as a stray space.
 */
const SEP = /[_\-/.,:;=+|]/;
function chopLong(raw: string, maxCm: number): string {
  return String(raw ?? '').split(' ').map((word) => {
    if (lineWidth(tex(word)) <= maxCm) return word;
    const out: string[] = [];
    let cur = '';
    for (const ch of word) {
      if (cur && lineWidth(tex(cur + ch)) > maxCm) {
        const cut = [...cur].reduce((best, c, k) => (
          SEP.test(c) ? k + 1                                              // after a separator
            : (k > 0 && /[A-Z]/.test(c) && /[a-z0-9]/.test(cur[k - 1])) ? k // before a hump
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

/** Wrap, then re-wrap tighter if the escape correction pushed a line past its budget. */
function fitWrap(raw: string, maxCm: number, maxLines: number): string[] {
  const src = chopLong(raw, maxCm);
  const lines = wrapCapped(src, maxCm, maxLines);
  const w = realWidth(lines);
  return w <= maxCm ? lines : wrapCapped(src, Math.max(0.7, (maxCm * maxCm) / w), maxLines);
}

function parse(raw: unknown): ParseResult<CompareSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  let items: unknown[];
  try {
    items = list(r.panels ?? r.columns ?? r.options ?? r.sides, 'panels', MIN_PANELS, MAX_PANELS, adjustments);
  } catch {
    // `list`'s message is accurate but does not say what to send instead, and this is
    // the mistake worth spending prompt words on: one panel is not a comparison.
    throw new SpecError('"panels" needs 2 or 3 entries, each {"title":"TCP","cells":["...","..."]}. '
      + 'One panel is not a comparison — use stack or flow for a single thing.');
  }

  // Aspects are optional, so an absent/garbage value degrades to the bullet-list
  // layout rather than failing. A model that sends "aspects": "" meant "none".
  //
  // The ORIGINAL index of every surviving aspect is carried in `rows`, and it is not
  // bookkeeping: `cells` is index-matched to the aspects AS SENT. Compacting a blank
  // or null out of the middle of the list — `["ordering", null, "overhead"]` — would
  // slide every later cell up one row, so "overhead: 8-byte header" would be drawn as
  // "overhead: fire and forget" and the last cell would vanish. The figure would look
  // perfect and state the opposite of the input, which is the worst thing this form
  // can do. So a dropped aspect drops its column of cells with it.
  const rawAspectSrc = r.aspects ?? r.criteria ?? r.dimensions ?? r.rowLabels;
  const rawAspects = Array.isArray(rawAspectSrc) ? rawAspectSrc : [];
  const named = rawAspects
    .map((a, j) => ({ j, label: optStr(a && typeof a === 'object' ? obj(a).label ?? obj(a).name : a, 44) }))
    .filter((a) => a.label);
  const rows = named.slice(0, MAX_ROWS);
  const aspects = rows.map((a) => a.label);
  if (named.length < rawAspects.length) {
    adjustments.push({
      field: 'aspects',
      note: `${rawAspects.length - named.length} entr${rawAspects.length - named.length === 1 ? 'y was' : 'ies were'} blank or unnamed — `
        + 'dropped those rows and the cells at the same positions, so the remaining rows still line up',
    });
  }
  if (named.length > MAX_ROWS) {
    adjustments.push({ field: 'aspects', note: `kept the first ${MAX_ROWS} of ${named.length} — more rows than the canvas holds` });
  }

  const panels: Panel[] = items.map((it, i) => {
    const { label, rec } = labelled(it, 'panels');
    const src = rec.cells ?? rec.values ?? rec.items ?? rec.points ?? rec.bullets ?? rec.rows;
    const raw = (Array.isArray(src) ? src : [])
      .map((c) => optStr(typeof c === 'object' ? obj(c).label ?? obj(c).text ?? obj(c).value : c, 90));

    if (rows.length) {
      // Aligned mode: the cell list is INDEX-MATCHED to aspects AS SENT, so the cell for
      // a drawn row is read from that row's original position. Padding a short list is
      // right — a missing answer is information — and a long one has simply lost count of
      // its own rows.
      const cells = rows.map(({ j }) => raw[j] || EMPTY_CELL);
      if (raw.length > rawAspects.length) {
        adjustments.push({ field: `panels[${i}].cells`, note: `${raw.length} cells for ${rawAspects.length} aspects — dropped the extras` });
      }
      const missing = cells.filter((c) => c === EMPTY_CELL).length;
      if (missing) {
        adjustments.push({ field: `panels[${i}].cells`, note: `filled ${missing} missing cell(s) with "${EMPTY_CELL}"` });
      }
      return { title: label, cells };
    }

    const cells = raw.filter(Boolean);
    if (cells.length > MAX_ROWS) {
      adjustments.push({ field: `panels[${i}].cells`, note: `kept the first ${MAX_ROWS} of ${cells.length}` });
    }
    return { title: label, cells: cells.slice(0, MAX_ROWS) };
  });

  // A grid of nothing but titles is a caption, not a figure. Same for a grid of nothing
  // but "--": padding ONE missing answer says something, padding EVERY answer says only
  // that the model named its criteria and then never answered them, and a table of
  // dashes looks authoritative while carrying no content. Both are undrawable in the
  // only sense that matters, so both throw.
  if (aspects.length) {
    if (!panels.some((p) => p.cells.some((c) => c !== EMPTY_CELL))) {
      throw new SpecError(`You named ${aspects.length} aspect(s) but no panel answered any of them, so every cell would `
        + `be "${EMPTY_CELL}". Each panel needs "cells": one short phrase per aspect, same order as "aspects".`);
    }
  } else if (!panels.some((p) => p.cells.length)) {
    throw new SpecError('Every panel has empty "cells". Give each panel 1-8 short strings, '
      + 'or better, add "aspects":["criterion", ...] and one cell per aspect per panel so the rows line up.');
  }
  return { spec: { aspects, panels }, adjustments };
}

function emit(spec: CompareSpec): string {
  const { aspects, panels } = spec;
  const nP = panels.length;
  const aligned = aspects.length > 0;

  // ── Measure, in the order the numbers depend on each other ────────────────
  // The aspect column takes what it needs first (it is the reader's index into the
  // rows), the panels split what is left, and only then is text wrapped — wrapping
  // before the width is known is how a label ends up wider than its own panel.
  const aspectLines = aspects.map((a) => fitWrap(a, 3.0, 2));
  const aspectW = aligned ? clamp(realWidth(aspectLines.flat()) + 0.1, 1.0, 3.2) : 0;
  const gapA = aligned ? GAP_A : 0;

  const avail = MAX_W - aspectW - gapA - GAP_P * (nP - 1);
  const maxPanelW = clamp(avail / nP, 1.9, 4.8);
  const indent = aligned ? 0 : BULLET;
  const textW = maxPanelW - 2 * PAD_X - indent;

  const titles = panels.map((p) => fitWrap(p.title, maxPanelW - 0.5, 2));
  const cells = panels.map((p) => p.cells.map((c) => fitWrap(c, textW, 3)));

  // Shrink back to the content: a two-word comparison should not be drawn across
  // the whole canvas just because the canvas was available.
  const panelW = clamp(Math.max(
    realWidth(titles.flat()) + 0.5,
    realWidth(cells.flat(2)) + 2 * PAD_X + indent,
  ), 1.9, maxPanelW);

  const titleH = nodeH(Math.max(...titles.map((l) => l.length))) + 0.30;
  const padY = (aligned ? aspects.length : Math.max(...cells.map((c) => c.length))) >= 6 ? 0.17 : 0.23;

  // ── Rows ──────────────────────────────────────────────────────────────────
  // Aligned: one height per row, the max over every panel AND the aspect name.
  // Fallback: each panel stacks its own bullets, and the bands are levelled at the
  // end so the frames still bottom out together.
  const rowH: number[][] = aligned
    ? [aspects.map((_, j) => nodeH(Math.max(aspectLines[j].length, ...cells.map((c) => c[j].length))) + 2 * padY)]
    : cells.map((c) => c.map((lines) => nodeH(lines.length) + 2 * padY));
  const heightOf = (i: number) => (aligned ? rowH[0] : rowH[i]).reduce((a, b) => a + b, 0);
  const bandH = Math.max(0.5, ...panels.map((_, i) => heightOf(i)));

  const bodyTop = -titleH - 0.16;
  const px = (i: number) => aspectW + gapA + i * (panelW + GAP_P);
  const pcx = (i: number) => px(i) + panelW / 2;
  const gridRight = px(nP - 1) + panelW;
  /**
   * Top edge of row j inside panel i.
   *
   * Fallback panels stay TOP-aligned even though their bands are levelled to the
   * tallest. Centring the short lists in their bands was tried and is worse: it leaves
   * every panel's first bullet at a different height, and those first bullets sharing
   * one line is the last bit of cross-panel alignment this layout still has. A void at
   * the bottom of a short card is the honest cost of that.
   */
  const rowTop = (i: number, j: number) => bodyTop - (aligned ? rowH[0] : rowH[i]).slice(0, j).reduce((a, b) => a + b, 0);

  const out: string[] = [];
  const bb = new BBox();

  // ── Panel bands ───────────────────────────────────────────────────────────
  // Drawn first, so the row rules and the text sit on top of the tint rather than
  // being covered by it.
  panels.forEach((_, i) => {
    out.push(`  \\draw[rounded corners=2.4pt, fill=${fillOf(i)}!60!figpaper, draw=${strokeOf(i)}!22!figline, line width=0.5pt]`
      + ` ${pt(px(i), bodyTop)} rectangle ${pt(px(i) + panelW, bodyTop - bandH)};`);
    bb.addRect(pcx(i), bodyTop - bandH / 2, panelW, bandH);
  });

  // ── Row rules ─────────────────────────────────────────────────────────────
  // Full width, from the aspect column to the far edge, crossing the gutters. That
  // continuity is the affordance: it tells the eye it may travel sideways.
  if (aligned) {
    for (let j = 1; j < aspects.length; j++) {
      out.push(`  \\draw[frule, draw=figline!70!figpaper] ${pt(0, rowTop(0, j))} -- ${pt(gridRight, rowTop(0, j))};`);
    }
  }

  // ── Aspect column ─────────────────────────────────────────────────────────
  // Quiet on purpose: it is the index, not the content. Vertically centred on the
  // row, which is why row heights had to be shared.
  aspects.forEach((_, j) => {
    const h = rowH[0][j];
    const cy = rowTop(0, j) - h / 2;
    out.push(`  \\node[fnote, font=\\small, anchor=west] at ${pt(0, cy)} {${body(aspectLines[j])}};`);
    bb.addRect(aspectW / 2 - 0.03, cy, aspectW + 0.12, nodeH(aspectLines[j].length));
  });

  // ── Cells ─────────────────────────────────────────────────────────────────
  panels.forEach((_, i) => {
    cells[i].forEach((lines, j) => {
      const h = (aligned ? rowH[0] : rowH[i])[j];
      const cy = rowTop(i, j) - h / 2;
      if (aligned) {
        out.push(`  \\node[fplain, draw=none, fill=none, inner sep=0pt] (${nid('c', i, j)}) at ${pt(pcx(i), cy)} {${body(lines)}};`);
      } else {
        // The dot marks the FIRST line of a wrapped bullet, not the block's centre —
        // a two-line bullet with a dot floating halfway down it reads as a stray mark.
        const first = cy + (nodeH(lines.length) - CAP) / 2;
        out.push(`  \\fill[${strokeOf(i)}] ${pt(px(i) + PAD_X + 0.06, first)} circle (0.055);`);
        out.push(`  \\node[fplain, draw=none, fill=none, align=left, inner sep=0pt, anchor=west] (${nid('c', i, j)})`
          + ` at ${pt(px(i) + PAD_X + BULLET, cy)} {${body(lines)}};`);
      }
    });
  });

  // ── Titles ────────────────────────────────────────────────────────────────
  // The one place the series colour is loud. A reader should be able to tell the
  // columns apart before reading a single word of them.
  panels.forEach((_, i) => {
    out.push(`  \\node[fbox, fill=${fillOf(i)}, draw=${strokeOf(i)}!45!figline, text=${strokeOf(i)}!85!figink,`
      + ` font=\\small\\bfseries, minimum width=${n(panelW)}cm, minimum height=${n(titleH)}cm]`
      + ` (${nid('p', i)}) at ${pt(pcx(i), -titleH / 2)} {${body(titles[i])}};`);
    bb.addRect(pcx(i), -titleH / 2, panelW, titleH);
  });

  bb.add(-0.06, 0).add(gridRight, bodyTop - bandH);
  return `% form: compare\n${figure(out, bb.size)}`;
}

export const compareForm: Form<CompareSpec> = {
  id: 'compare',
  title: 'Compare — two or three panels, differences aligned',
  when: 'two or three alternatives judged on the SAME named criteria — TCP vs UDP, mutex vs semaphore, monolith vs microservices — where the point is reading one criterion across all of them.',
  notFor: 'the parts of ONE thing (use stack or partition), what two sets share (use venn), ranking options by a number (use bar), placing options in a 2-axis space (use quadrant), or anything with an order or a clock (use flow, sequence or timeline).',
  shape: `{"aspects":["ordering","loss recovery"],"panels":[{"title":"TCP","cells":["guaranteed, in order","ACK + retransmit"]},{"title":"UDP","cells":["none","none -- app retries"]}]}
- 2 or 3 panels. 1 to ${MAX_ROWS} aspects.
- With "aspects", cells[j] MUST answer aspects[j]: same length, same order, every panel. That row-by-row alignment is the whole point of this form.
- Omit "aspects" only when there are no shared criteria; then "cells" is 1-${MAX_ROWS} independent bullets per panel.
- Cells are phrases under 8 words, titles 1-3 words. Say the difference, not "yes"/"no".`,
  example: {
    aspects: ['ordering', 'loss recovery', 'connection setup', 'head-of-line blocking', 'typical use'],
    panels: [
      {
        title: 'TCP',
        cells: ['guaranteed, in order', 'ACK + retransmit', '3-way handshake + TLS', 'one lost segment stalls all data', 'HTTP/1.1, SSH, SMTP'],
      },
      {
        title: 'UDP',
        cells: ['none, app must reorder', 'none, app retries or drops', 'none, data in packet 1', 'none, datagrams independent', 'DNS, VoIP, game state'],
      },
      {
        title: 'QUIC',
        cells: ['ordered per stream', 'ACK + retransmit per stream', '1-RTT, 0-RTT on resume', 'only the lost stream stalls', 'HTTP/3, mobile handoff'],
      },
    ],
  },
  parse,
  emit,
};
