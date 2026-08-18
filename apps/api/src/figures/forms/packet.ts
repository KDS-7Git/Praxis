// ── packet: a header or record laid out to scale, field by field ─────────────
//
// What a protocol header IS: a fixed sequence of named fields whose WIDTH carries the
// information. Drawn as a flow — "version -> IHL -> DSCP -> total length" in four
// identical boxes — every field looks the same size, which destroys the one fact the
// picture exists to carry: that `total length` is four times `version`, that the whole
// thing wraps every 32 bits, and that the reader can count the offset of any field by
// eye.
//
// So the drawn width of a field is `size / rowWidth` of the strip, always, and three
// pieces of geometry are computed here rather than trusted to the model:
//
//  - a field that overruns the end of a row is SPLIT at the boundary and every piece
//    that is not the one carrying the name says so (dashed edge at the wrap, and a
//    mark that points at where the name IS — "(cont.)" when it is above, "(cont.
//    below)" when the name landed on a wider piece further down). That is how the
//    bytes actually land, and a model asked to "keep fields on one row" invents sizes
//    to make them fit;
//  - a label too wide for its own cell is ROTATED, and if it will not fit rotated
//    either it is moved to a LEADER LINE in a lane under that row — standing the whole
//    lane on its end when the row has more callouts than will fit lying down. It is
//    never clipped, never allowed to overflow into the neighbouring field, and the
//    cells never move to accommodate it — the cells are the measurement;
//  - a trailing variable-length field ("size":"var") takes the rest of its row and
//    gets a torn right edge, the same "and it keeps going" mark `budget` uses for an
//    overspent ceiling.
import {
  BBox, CANVAS_H, body, clamp, figure, fillOf, n, pt, tex, textWidth, wrap, wrapCapped,
} from './kit.js';
import {
  type Adjustment, type Form, type ParseResult, SpecError, bool, labelled, list, num, obj, oneOf, optStr,
} from './types.js';

/** `size` is a whole number of `unit`, or 'var' for "the rest, length not fixed". */
interface Field { label: string; size: number | 'var'; mark: boolean; }

export interface PacketSpec {
  title: string;
  unit: 'bits' | 'bytes';
  /** How many `unit`s per drawn row — 32 bits is the RFC convention, 4 bytes the other. */
  rowWidth: number;
  /** In WIRE ORDER: fields[0] is at offset 0. */
  fields: Field[];
}

const MAX_FIELDS = 16;
const MAX_ROWS = 8;
const MIN_ROW_UNITS = 4;
const MAX_ROW_UNITS = 64;

// ── Layout constants ─────────────────────────────────────────────────────────
/** Drawn width of one full row. Leaves the left gutter (offsets) and the right unit
 *  label inside the 14cm canvas without relying on `fit()` to rescue us. */
const STRIP_W = 11.6;
/** …but a 4-unit row stretched to 11.6cm reads as a table, not a header. */
const MAX_UNIT_W = 1.7;
/** A one-row figure is allowed to be narrower than the canvas; below this it stops
 *  reading as a diagram and starts reading as a stray rule. */
const MIN_STRIP_W = 5.2;
/** How much width one cell can use before the extra is just dead space inside it. */
const CELL_ENOUGH = 3.4;
const PAD_X = 0.12;   // cell edge to text
const LH = 0.30;      // one \scriptsize line
const MIN_ROW_H = 0.86;
/** Narrower than this and even rotated text touches both cell walls. */
const ROT_MIN_W = 0.34;
const TICK = 0.15;    // bit-ruler tick length, above the strip
const LEAD_DROP = 0.3; // row bottom to the top of a leader label

// ── Segments ─────────────────────────────────────────────────────────────────
/** One field's occupancy of one row. A field that wraps owns several. */
interface Seg { f: number; row: number; from: number; to: number; first: boolean; last: boolean; }

/**
 * Walk the fields in wire order and cut them at row boundaries.
 *
 * The only judgement call is `var`: it takes what is left of the row, unless that is a
 * sliver — a 2-bit "payload" cell would read as the smallest field in the picture,
 * which is the opposite of true — in which case it takes the sliver plus a whole row
 * and wraps like any other oversized field.
 */
function plan(fields: Field[], rowWidth: number): Seg[] {
  const segs: Seg[] = [];
  let pos = 0;
  fields.forEach((f, i) => {
    const rem = rowWidth - (pos % rowWidth);
    let left = f.size === 'var' ? (rem < rowWidth / 3 ? rem + rowWidth : rem) : f.size;
    const parts: Seg[] = [];
    while (left > 0) {
      const off = pos % rowWidth;
      const take = Math.min(left, rowWidth - off);
      parts.push({ f: i, row: Math.floor(pos / rowWidth), from: off, to: off + take, first: false, last: false });
      pos += take; left -= take;
    }
    parts[0].first = true;
    parts[parts.length - 1].last = true;
    segs.push(...parts);
  });
  return segs;
}

// ── Parse ────────────────────────────────────────────────────────────────────
const VAR_WORD = /^(var|variable|varies|rest|remainder|any|\*|\?|\.\.\.)$/i;

function parse(raw: unknown): ParseResult<PacketSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);

  const unit = oneOf(r.unit ?? r.units, ['bits', 'bytes'] as const, 'bits');
  const defRow = unit === 'bits' ? 32 : 4;
  const wantRow = Math.round(num(r.rowWidth ?? r.rowSize ?? r.perRow ?? r.wordSize, 'rowWidth', defRow));
  const rowWidth = clamp(Number.isFinite(wantRow) && wantRow > 0 ? wantRow : defRow, MIN_ROW_UNITS, MAX_ROW_UNITS);
  if (rowWidth !== wantRow) {
    adjustments.push({ field: 'rowWidth', note: `${wantRow} is outside ${MIN_ROW_UNITS}..${MAX_ROW_UNITS} ${unit} per row — drawn as ${rowWidth}` });
  }

  const items = list(r.fields ?? r.parts ?? r.layout ?? r.header, 'fields', 1, MAX_FIELDS, adjustments);

  // A header without sizes is not this form — but ONE field with a missing size is a
  // model that lost a key, not a model that picked the wrong picture, so that one is
  // clamped to the smallest drawable field and reported.
  const one = unit === 'bits' ? 'bit' : 'byte';
  let sized = 0;
  const fields: Field[] = items.map((it, i) => {
    const { label, rec } = labelled(it, 'fields');
    const rawSize = rec.size ?? rec.bits ?? rec.bytes ?? rec.len ?? rec.length ?? rec.width ?? (typeof it === 'number' ? it : undefined);
    const token = String(rawSize ?? '').trim().replace(/\s+/g, '');
    if (VAR_WORD.test(token)) { sized++; return { label, size: 'var' as const, mark: bool(rec.mark ?? rec.highlight) }; }

    const v = num(rawSize, `fields[${i}].size`, NaN);
    let size: number;
    if (!Number.isFinite(v)) {
      size = 1;
      adjustments.push({ field: `fields[${i}].size`, note: `missing — drawn as one ${one}; send the real width, or "var"` });
    } else {
      sized++;
      size = Math.round(v);
      if (v > 0 && v < 1) {
        // The honest reading of 0.125 bytes: the author is describing bit fields in a
        // byte-unit layout, and the fix is the unit, not the number.
        adjustments.push({ field: `fields[${i}].size`, note: `${v} — drawn as one ${one}; sizes are whole ${unit}, so send "unit":"bits" for sub-byte fields` });
        size = 1;
      } else if (size < 1) {
        adjustments.push({ field: `fields[${i}].size`, note: `${v} — a field is at least one ${one} wide` });
        size = 1;
      }
      const cap = rowWidth * 3;
      if (size > cap) {
        adjustments.push({ field: `fields[${i}].size`, note: `${size} ${unit} is ${Math.ceil(size / rowWidth)} rows — drawn as ${cap}; send "size":"var" for a payload` });
        size = cap;
      }
    }
    return { label, size, mark: bool(rec.mark ?? rec.highlight) };
  });
  if (!sized) {
    throw new SpecError('Every field in "fields" needs a "size": a whole number of '
      + `${unit} (e.g. {"label":"total length","size":16}), or "var" for a variable-length trailing field.`);
  }

  // Row cap. Enforced here, not in emit, so the caller learns that the tail of its
  // header was dropped rather than wondering why the picture stops at the checksum.
  const segs = plan(fields, rowWidth);
  const overflow = segs.find((s) => s.row >= MAX_ROWS);
  if (overflow) {
    adjustments.push({
      field: 'fields',
      note: `kept the first ${overflow.f} of ${fields.length} — the rest run past ${MAX_ROWS} rows of ${rowWidth} ${unit}`,
    });
    fields.length = Math.max(1, overflow.f);
  }

  return {
    spec: { title: optStr(r.title ?? r.caption ?? r.heading ?? r.name, 90), unit, rowWidth, fields },
    adjustments,
  };
}

// ── Emit ─────────────────────────────────────────────────────────────────────

/**
 * One escaped line that fits `maxW`, shortening the raw text until it does.
 *
 * Local to this form because packet cells are the one place in the kit where the box
 * is not allowed to grow to the text: the cell width IS the field's size, so text that
 * does not fit has to lose characters (leader labels) or turn 90° (narrow cells).
 * Cutting the RAW string and re-escaping avoids slicing a `\textbackslash{}` in half.
 */
function fitOne(raw: string, maxW: number): string {
  let cut = String(raw ?? '').trim();
  for (let guard = 0; guard < 24; guard++) {
    const probe = wrap(cut === String(raw ?? '').trim() ? cut : `${cut}...`, maxW, 'scriptsize');
    if (probe.length <= 1 && textWidth(probe, 'scriptsize') <= maxW) return probe[0] ?? '';
    if (cut.length <= 3) return tex(cut);
    cut = cut.slice(0, Math.max(3, Math.floor(cut.length * 0.85))).replace(/[\s,;:.]+$/, '');
  }
  return tex(cut);
}

/** Wrapped label lines that fit inside a cell of width `w`, or null if they cannot. */
function horizFit(label: string, w: number): string[] | null {
  const avail = w - 2 * PAD_X;
  if (avail < 0.3) return null;
  const lines = wrap(label, avail, 'scriptsize');
  if (!lines.length || lines.length > 2 || textWidth(lines, 'scriptsize') > avail) return null;
  return lines;
}

interface Cell extends Seg { x0: number; x1: number; w: number; }
type Mode = 'horiz' | 'rot' | 'lead';

function emit(spec: PacketSpec): string {
  const { title, unit, rowWidth, fields } = spec;

  const segs = plan(fields, rowWidth);
  const rows = Math.max(...segs.map((s) => s.row)) + 1;
  // A single row that does not fill its width is drawn to the width it USES: a 24-bit
  // record floating in three quarters of a 32-bit strip looks like a bug, and with one
  // row there is no wrap for the unused quarter to explain.
  const lastEnd = Math.max(...segs.filter((s) => s.row === rows - 1).map((s) => s.to));
  const drawUnits = rows === 1 ? lastEnd : rowWidth;
  // …and a single row of one or two fields is not entitled to the whole canvas either:
  // one 7-bit field stretched to 11.6cm is a letterbox, not a header. Only single-row
  // figures get that treatment — when the fields wrap, every row is full, and a
  // narrower strip would just cramp them.
  const roomy = rows === 1 ? (CELL_ENOUGH * segs.length) / drawUnits : Infinity;
  const unitW = clamp(Math.min(STRIP_W / drawUnits, roomy), MIN_STRIP_W / drawUnits, MAX_UNIT_W);
  const stripW = unitW * drawUnits;

  const cells: Cell[] = segs.map((s) => ({ ...s, x0: s.from * unitW, x1: s.to * unitW, w: (s.to - s.from) * unitW }));
  const parts = fields.map((_, i) => cells.filter((c) => c.f === i));
  const sizeText = (f: Field) => (f.size === 'var' ? 'var' : String(f.size));

  // ── Where each field's label goes ─────────────────────────────────────────
  // Preference order: the first piece that can hold it (so a wrapped field is named
  // where it starts), then the widest piece, then rotation, then a leader. Decided per
  // field before any height is fixed, because the row height answers to the answer.
  interface Placed { cell: Cell; mode: Mode; lines: string[]; rotNeed: number; }
  const placed: Placed[] = fields.map((f, i) => {
    const mine = parts[i];
    for (const c of mine) {
      const lines = horizFit(f.label, c.w);
      if (lines) return { cell: c, mode: 'horiz' as Mode, lines, rotNeed: 0 };
    }
    const widest = mine.reduce((a, b) => (b.w > a.w ? b : a));
    // Rotated text needs the label's UNBROKEN width as vertical room.
    const rotNeed = textWidth([tex(f.label)], 'scriptsize') + 0.24;
    return { cell: widest, mode: widest.w >= ROT_MIN_W ? 'rot' : 'lead', lines: [tex(f.label)], rotNeed };
  });

  // ── Row height ────────────────────────────────────────────────────────────
  // Three claims on it: the tallest stack of horizontal text, the tallest rotated
  // label, and a floor. Rotation is capped by what is left of the canvas after the
  // rows are counted — a 1.9cm row is fine for two rows and absurd for eight — and a
  // label that wants more than the cap becomes a leader instead of squashing the rest.
  const showSize = placed.map((p) => p.mode === 'horiz'
    && textWidth([sizeText(fields[p.cell.f])], 'scriptsize') <= p.cell.w - 0.16);
  const stacked = Math.max(1, ...placed.map((p, i) => (p.mode === 'horiz' ? p.lines.length + (showSize[i] ? 1 : 0) : 1)));
  const rotCap = clamp((CANVAS_H - 2.0) / rows, 0.9, 2.0);
  placed.forEach((p) => { if (p.mode === 'rot' && p.rotNeed > rotCap) p.mode = 'lead'; });
  const rowH = Math.max(
    MIN_ROW_H,
    LH * stacked + 0.34,
    ...placed.filter((p) => p.mode === 'rot').map((p) => p.rotNeed),
  );

  // ── Leader lanes ──────────────────────────────────────────────────────────
  // One lane under each row that needs one. Labels are laid out left to right in the
  // same order as the cells they name and packed apart, so the leaders — straight
  // lines from a cell's bottom edge to a label's top edge — cannot cross each other:
  // two segments between the same pair of parallel lines only cross if their endpoints
  // swap order, and the packing is what guarantees they do not.
  interface Lead { x: number; cx: number; name: string; size: string; line: string; w: number; }
  const laneOf: Lead[][] = Array.from({ length: rows }, () => []);
  placed.forEach((p, i) => {
    if (p.mode !== 'lead') return;
    // The cell shows nothing at all, so the leader carries the size too.
    laneOf[p.cell.row].push({
      x: (p.cell.x0 + p.cell.x1) / 2, cx: 0, w: 0, line: '',
      name: fields[i].label, size: sizeText(fields[i]),
    });
  });
  /** A standing lane is as tall as its longest label, so it answers to the canvas too. */
  const rotLaneCap = clamp((CANVAS_H - 1.9) / rows - rowH, 1.1, 2.6);
  const upright = laneOf.map(() => false);
  laneOf.forEach((lane, r) => {
    if (!lane.length) return;
    lane.sort((a, b) => a.x - b.x);
    // The gutter is wide because these labels sit on one baseline with nothing between
    // them: at 0.28cm apart, "type (1)" and "length (1)" read as one string.
    const GAP = lane.length >= 6 ? 0.34 : 0.5;
    const budget = clamp((stripW + 0.6) / lane.length - GAP, 0.7, 3.0);
    const longest = Math.max(...lane.map((l) => textWidth([tex(`${l.name} (${l.size})`)], 'scriptsize')));
    // Nine callouts under one row cannot lie down across 12cm: at that density every
    // name is cut to "inter...", "direc...", "overf...", which names nothing. Standing
    // the lane up spends height instead of characters, so once the cut would eat a
    // third of the longest label the whole lane turns 90 degrees together — all of it,
    // because a lane with some labels flat and some upright reads as two lanes.
    upright[r] = lane.length >= 3 && longest > budget * 1.5;
    const pitch = upright[r] ? LH + 0.12 : GAP;
    for (const l of lane) {
      if (upright[r]) { l.line = fitOne(`${l.name} (${l.size})`, rotLaneCap); l.w = LH; continue; }
      // The size is the fact this whole form exists to carry, so it is never what gets
      // truncated away: the name is cut to what is left once the size has had its share.
      const sizeW = textWidth([tex(`(${l.size})`)], 'scriptsize') + 0.12;
      l.line = budget - sizeW > 0.5
        ? `${fitOne(l.name, budget - sizeW)} (${tex(l.size)})`
        : fitOne(`${l.name} (${l.size})`, budget);
      l.w = textWidth([l.line], 'scriptsize');
    }
    // Left to right, then a right-to-left correction pass, which is what keeps the run
    // inside the strip when the last label wants to sit past its right edge.
    let cursor = -0.3;
    for (const l of lane) { l.cx = Math.max(l.x, cursor + l.w / 2); cursor = l.cx + l.w / 2 + pitch; }
    let bound = stripW + 0.3;
    for (let k = lane.length - 1; k >= 0; k--) {
      lane[k].cx = Math.min(lane[k].cx, bound - lane[k].w / 2);
      bound = lane[k].cx - lane[k].w / 2 - pitch;
    }
  });
  /** How far a lane reaches below the row: one line lying down, the longest label standing. */
  const laneLen = laneOf.map((lane, r) => (upright[r]
    ? Math.max(LH, ...lane.map((l) => textWidth([l.line], 'scriptsize')))
    : LH));
  const laneH = laneOf.map((lane, r) => (lane.length ? LEAD_DROP + laneLen[r] + 0.1 : 0));

  // ── Row geometry ──────────────────────────────────────────────────────────
  const yTop: number[] = [];
  let y = 0;
  for (let r = 0; r < rows; r++) { yTop.push(y); y -= rowH + laneH[r]; }
  const yBot = (r: number) => yTop[r] - rowH;

  const out: string[] = [];
  const bb = new BBox();

  // ── Cells ─────────────────────────────────────────────────────────────────
  // Filled with no stroke, then ruled in one pass: neighbouring fields share an edge,
  // and letting each cell draw its own border paints every internal line twice.
  for (const c of cells) {
    out.push(`  \\fill[${fillOf(c.f)}] ${pt(c.x0, yBot(c.row))} rectangle ${pt(c.x1, yTop[c.row])};`);
    bb.add(c.x0, yBot(c.row)).add(c.x1, yTop[c.row]);
  }

  // ── Rules ─────────────────────────────────────────────────────────────────
  // The edges carry meaning, so each one is drawn deliberately: solid where the field
  // stops, dashed where it wraps onto the next row, torn where it is variable-length.
  const DASH = ', dash pattern=on 2.2pt off 1.8pt';
  for (let r = 0; r < rows; r++) {
    const inRow = cells.filter((c) => c.row === r);
    const head = inRow[0], tail = inRow[inRow.length - 1];
    const top = yTop[r], bot = yBot(r);
    // The top rule is the previous row's bottom rule whenever the rows touch.
    if (r === 0 || laneH[r - 1] > 0) out.push(`  \\draw[frule] ${pt(0, top)} -- ${pt(tail.x1, top)};`);
    out.push(`  \\draw[frule] ${pt(0, bot)} -- ${pt(tail.x1, bot)};`);
    out.push(`  \\draw[frule${head.first ? '' : DASH}] ${pt(0, top)} -- ${pt(0, bot)};`);
    if (fields[tail.f].size === 'var' && tail.last) {
      // Torn edge: this field has no fixed end. Same mark `budget` uses for an
      // overspent ceiling, so the two figures read as one visual system.
      out.push(`  \\draw[frule, decorate, decoration={zigzag, segment length=4pt, amplitude=1.5pt}] `
        + `${pt(tail.x1, bot)} -- ${pt(tail.x1, top)};`);
      bb.add(tail.x1 + 0.06, bot);
    } else {
      out.push(`  \\draw[frule${tail.last ? '' : DASH}] ${pt(tail.x1, top)} -- ${pt(tail.x1, bot)};`);
    }
    for (const c of inRow.slice(1)) out.push(`  \\draw[frule] ${pt(c.x0, top)} -- ${pt(c.x0, bot)};`);
  }

  // ── The marked field ──────────────────────────────────────────────────────
  // Drawn after the rules so it sits on top of the shared edges, in ink rather than a
  // colour: this is emphasis, not another category.
  cells.forEach((c) => {
    if (!fields[c.f].mark) return;
    out.push(`  \\draw[draw=figink, line width=0.9pt] ${pt(c.x0, yBot(c.row))} rectangle ${pt(c.x1, yTop[c.row])};`);
  });

  // ── Cell text ─────────────────────────────────────────────────────────────
  const labelledCell = new Set(placed.map((p) => `${p.cell.f}:${p.cell.row}:${p.cell.from}`));
  placed.forEach((p, i) => {
    const c = p.cell;
    const cx = (c.x0 + c.x1) / 2, cy = yTop[c.row] - rowH / 2;
    const size = tex(sizeText(fields[i]));
    if (p.mode === 'horiz') {
      const lines = showSize[i] ? [...p.lines, `\\textcolor{figmute}{${size}}`] : p.lines;
      out.push(`  \\node[flab, text=figink, align=center, inner sep=0pt] at ${pt(cx, cy)} {${body(lines)}};`);
    } else if (p.mode === 'rot') {
      // rotate=90 stacks extra lines sideways, so the size only joins the label when
      // the cell is wide enough for two vertical lines of text.
      const withSize = c.w >= 2 * LH + 0.16;
      const lines = withSize ? [p.lines[0], `\\textcolor{figmute}{${size}}`] : [p.lines[0]];
      out.push(`  \\node[flab, text=figink, align=center, inner sep=0pt, rotate=90] at ${pt(cx, cy)} {${body(lines)}};`);
    }
  });

  // Continuation pieces: same fill, no label, so they need a word that says the field
  // did not restart here. "(cont.)" if the piece is wide enough for it, "..." if not.
  for (const c of cells) {
    if (labelledCell.has(`${c.f}:${c.row}:${c.from}`)) continue;
    // The ellipsis gets the whole cell rather than the padded box: a 1-unit tail with
    // nothing in it is a mystery cell, and three dots there are worth the tight fit.
    const mark = textWidth(['(cont.)'], 'scriptsize') <= c.w - 2 * PAD_X ? '(cont.)'
      : (textWidth(['...'], 'scriptsize') <= c.w - 0.06 ? '...' : '');
    if (!mark) continue;
    out.push(`  \\node[flab] at ${pt((c.x0 + c.x1) / 2, yTop[c.row] - rowH / 2)} {${mark}};`);
  }

  // ── Bit ruler ─────────────────────────────────────────────────────────────
  // Ticks mark the START of the numbered unit, which is what makes an offset readable
  // off the picture. The step is the smallest one whose labels do not touch — every
  // header diagram that numbers all 32 bits at this width is illegible.
  // The clearance is deliberately generous — half a centimetre of air between numbers,
  // not a hairline. `0 2 4 6 ... 30` over a 32-bit row is legible and still unreadable,
  // because the reader ends up counting numbers instead of reading fields; 0 4 8 ... 28
  // is the convention every header diagram uses for exactly that reason.
  const digits = String(drawUnits - 1).length;
  const stepFits = (s: number) => s * unitW >= 0.163 * 0.8 * digits + 0.55;
  const step = [1, 2, 4, 5, 8, 10, 16, 20, 32, drawUnits].find((s) => drawUnits % s === 0 && stepFits(s)) ?? drawUnits;
  for (let u = 0; u < drawUnits; u += step) {
    out.push(`  \\draw[fbare] ${pt(u * unitW, 0)} -- ${pt(u * unitW, TICK)};`);
    out.push(`  \\node[flab, anchor=south, inner sep=1pt] at ${pt(u * unitW, TICK)} {${u}};`);
    bb.addRect(u * unitW, TICK + LH / 2 + 0.04, textWidth([String(u)], 'scriptsize') + 0.1, LH);
  }
  out.push(`  \\node[flab, anchor=south west, inner sep=1pt] at ${pt(stripW + 0.1, TICK)} {${unit}};`);
  bb.add(stripW + 0.1 + textWidth([unit], 'scriptsize') + 0.08, TICK + LH + 0.1);

  // ── Offsets down the left ─────────────────────────────────────────────────
  // Only when there is more than one row — with one row the offset column says "0" and
  // nothing else. Headed, because a bare column of 0/32/64 next to a bit ruler reading
  // 0..31 is two different numbers with no way to tell them apart.
  if (rows > 1) {
    const xO = -0.16;
    out.push(`  \\node[flab, anchor=south east, inner sep=1pt] at ${pt(xO, TICK)} {offset};`);
    bb.add(xO - textWidth(['offset'], 'scriptsize') - 0.06, TICK);
    for (let r = 0; r < rows; r++) {
      const label = String(r * rowWidth);
      out.push(`  \\node[flab, anchor=east, inner sep=1pt] at ${pt(xO, yTop[r] - rowH / 2)} {${label}};`);
      bb.add(xO - textWidth([label], 'scriptsize') - 0.06, yTop[r] - rowH / 2);
    }
  }

  // ── Leaders ───────────────────────────────────────────────────────────────
  laneOf.forEach((lane, r) => {
    const yLabel = yBot(r) - LEAD_DROP - LH / 2;
    for (const l of lane) {
      out.push(`  \\draw[fbare] ${pt(l.x, yBot(r))} -- ${pt(l.cx, yLabel + LH / 2 + 0.02)};`);
      out.push(`  \\node[flab, text=figink, inner sep=0pt] at ${pt(l.cx, yLabel)} {${l.line}};`);
      bb.addRect(l.cx, yLabel, l.w + 0.1, LH + 0.06);
    }
  });

  // ── Title ─────────────────────────────────────────────────────────────────
  if (title) {
    const lines = wrapCapped(title, stripW * 0.8, 2);
    const yT = TICK + LH + 0.22;
    out.push(`  \\node[ftitle, anchor=south] at ${pt(stripW / 2, yT)} {${body(lines)}};`);
    bb.addRect(stripW / 2, yT + (0.36 * lines.length) / 2, textWidth(lines) * 1.18 + 0.2, 0.36 * lines.length);
  }

  return `% form: packet\n${figure(out, bb.size)}`;
}

export const packetForm: Form<PacketSpec> = {
  id: 'packet',
  title: 'Packet — header fields drawn to their real width',
  when: 'the LAYOUT of a fixed-format record, where each field\'s width in bits or bytes is the point: a protocol header (IPv4, TCP, Ethernet), an instruction encoding, an inode or on-disk block, a struct with its padding.',
  notFor: 'protocol LAYERS wrapping each other (use stack), the order in which fields are parsed or a packet\'s journey (use flow or sequence), equal-sized indexed slots with pointers into them (use array), or sizes compared as quantities rather than laid out in order (use bar or partition).',
  shape: `{"title":"IPv4 header","unit":"bits","rowWidth":32,
 "fields":[{"label":"version","size":4},{"label":"total length","size":16},{"label":"options","size":"var"},{"label":"TTL","size":8,"mark":true}]}
- "unit" is "bits" or "bytes"; "rowWidth" is how many of them per drawn row (32 bits, or 4 bytes). ${MIN_ROW_UNITS}-${MAX_ROW_UNITS}.
- 1 to ${MAX_FIELDS} fields in WIRE ORDER, offset 0 first. "size" is a whole number of "unit".
- "size":"var" is a variable-length field (options, payload); put it last.
- A field that overruns the row is split and marked continued for you — never round a size to make it fit.
- "mark":true on the one field the lesson is about, at most two.`,
  example: {
    title: 'IPv4 header',
    unit: 'bits',
    rowWidth: 32,
    fields: [
      { label: 'version', size: 4, mark: false },
      { label: 'IHL', size: 4, mark: false },
      { label: 'DSCP / ECN', size: 8, mark: false },
      { label: 'total length', size: 16, mark: false },
      { label: 'identification', size: 16, mark: false },
      { label: 'flags', size: 3, mark: false },
      { label: 'fragment offset', size: 13, mark: false },
      { label: 'TTL', size: 8, mark: true },
      { label: 'protocol', size: 8, mark: false },
      { label: 'header checksum', size: 16, mark: false },
      { label: 'source address', size: 32, mark: false },
      { label: 'destination address', size: 32, mark: false },
      { label: 'options', size: 'var', mark: false },
    ],
  },
  parse,
  emit,
};
