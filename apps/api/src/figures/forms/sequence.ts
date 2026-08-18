// ── sequence: messages between parties over time ─────────────────────────────
//
// This form exists to kill one measured bug class. The old pipeline drew every
// protocol exchange as two arrows between the same pair of boxes — "SYN" and
// "SYN-ACK" ended up printed on top of each other, in the same forty points of
// canvas, because the model had no way to say "these happen at different times".
//
// Here time IS the y axis: message i owns row i, and row i is placed below row i-1
// by an amount computed from what row i-1 actually contains. Two message labels
// cannot collide because there is nowhere for them to meet.
//
// The other half of that bug — a label wider than the gap it labels, spilling across
// the neighbouring lifeline — is handled the same way: the distance between two
// lifelines is derived from the widest label and note that must fit between them, so
// the column pitch is a consequence of the text rather than a constant someone hoped
// was big enough.
import {
  BBox, body, figure, fillOf, n, nid, pt, strokeOf, textWidth, wrapCapped,
} from './kit.js';
import {
  SpecError, type Adjustment, type Form, type ParseResult, bool, clip, labelled, list, obj, optStr,
} from './types.js';

interface Actor {
  label: string;
  /** Optional role, printed under the head box — "AS" means nothing without "authentication". */
  note: string;
}
interface Msg {
  /**
   * Actor LABELS, not indexes — `parse` rewrites whatever the model sent (a name, a
   * near-miss of a name, an index) to the exact label of the column it resolved to.
   * Names rather than numbers because this spec is also the worked example a 7B copies,
   * and counting columns is exactly the bookkeeping a small model gets wrong.
   * `from === to` is a self-call and draws as a loop.
   */
  from: string;
  to: string;
  label: string;
  note: string;
  /** Reply/return: same colour, dashed stroke. */
  dashed: boolean;
}
export interface SequenceSpec {
  actors: Actor[];
  messages: Msg[];
}

/** Five columns is where a reader loses track of which lifeline is which. */
const MAX_ACTORS = 4;
/** Past ten rows the figure is taller than the screen it is read on. */
const MAX_MSGS = 10;

/** Loose match key for from/to: case, spaces and punctuation are all noise here. */
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Tokens a model reaches for when it means "this one is the reply". */
const RETURN_WORDS = new Set(['return', 'reply', 'response', 'dashed', 'dash', 'async', 'ack', 'result']);

/**
 * `"Client -> Server: SYN"` — one string for a whole message, which models do send.
 * An arrow is required: without one there is no way to tell a sender from a payload, and
 * guessing invents a column named after half a sentence.
 */
const INLINE = /^(.+?)\s*(-->|->|=>|→|⇒)\s*(.+)$/;

function parse(raw: unknown): ParseResult<SequenceSpec> {
  const adjustments: Adjustment[] = [];
  const r = obj(raw);
  const rawMsgField = r.messages ?? r.exchanges ?? r.arrows ?? r.steps;
  // One message sent as a bare object (or a bare `"A -> B: x"` string) instead of a list
  // of one. `list` sees a non-array and reports "got 0", which is both wrong and useless
  // to the model that just sent it a whole message.
  const rawMsgs = list(
    Array.isArray(rawMsgField) || rawMsgField === null || rawMsgField === undefined
      ? rawMsgField
      : [rawMsgField],
    'messages', 1, MAX_MSGS, adjustments,
  );

  // ── Actors ────────────────────────────────────────────────────────────────
  // Built as an ordered map so a message can look one up by name, by index, or by
  // naming a party the `actors` list forgot — the last case ADDS a column rather than
  // dropping the message, because a missing column is a cheaper error than a missing
  // half of the protocol.
  const actors: Actor[] = [];
  const index = new Map<string, number>();
  const addActor = (raw: string, note: string): number => {
    // Clip BEFORE keying, so the key and the head-box label are the same string. Keying
    // the full name and storing the clipped one lets two names that clip alike survive
    // as two columns here and collapse to one in `emit`, which draws the wrong sender.
    const label = clip(raw, 32);
    const k = key(label);
    const seen = index.get(k);
    if (seen !== undefined) return seen;
    if (actors.length >= MAX_ACTORS) return -1;
    index.set(k, actors.length);
    actors.push({ label, note });
    return actors.length - 1;
  };

  const rawActorField = r.actors ?? r.parties ?? r.participants ?? r.lifelines ?? r.columns;
  const rawActors = Array.isArray(rawActorField)
    ? rawActorField.filter((x) => x !== null && x !== undefined && x !== '')
    // `"Client, Server"` instead of a list is a JSON-mode slip, not a reason to fail.
    : typeof rawActorField === 'string' ? rawActorField.split(/[,;|]/).map((s) => s.trim()).filter(Boolean) : [];
  const declared = rawActors.length > 0;
  let derived = false;
  let over = 0;
  let junk = 0;
  for (const it of rawActors) {
    // `labelled` throws on an entry with no usable name, and one `{"note":"..."}` in an
    // otherwise good list would take the whole figure down with it. Every other bad input
    // in this parser is clamped; this one has to be too — the messages still name real
    // parties, and the columns they name get built either way.
    let label: string;
    let rec: Record<string, unknown>;
    try { ({ label, rec } = labelled(it, 'actors')); } catch { junk++; continue; }
    if (addActor(label, optStr(rec.note ?? rec.role ?? rec.sub ?? rec.detail, 28)) < 0) over++;
  }
  if (junk) {
    adjustments.push({ field: 'actors', note: `skipped ${junk} with no name — an actor is "Client", or {"label":"Client"}` });
  }
  if (over) {
    adjustments.push({ field: 'actors', note: `kept the first ${MAX_ACTORS} — more lifelines than that do not fit across the canvas` });
  }

  /** Resolve one from/to: name first, then index, then (last resort) a new column. */
  const pick = (v: unknown): number => {
    const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
    if (s) {
      const k = key(s);
      const exact = index.get(k);
      if (exact !== undefined) return exact;
      // "the client" vs "Client": accept containment only when it is unambiguous, and
      // only for keys long enough that the match means something ("as" must not eat
      // "auth server").
      if (k.length >= 3) {
        const near = [...index.entries()].filter(([ak]) => ak.length >= 3 && (ak.includes(k) || k.includes(ak)));
        if (near.length === 1) return near[0][1];
      }
    }
    // Only a real number counts. `Number('')` is 0, so an absent or object-valued
    // "from" would otherwise resolve to column 0 and draw a message nobody sent.
    const i = typeof v === 'number' ? v : /^-?\d+$/.test(s) ? Number(s) : NaN;
    // 0-based is what `shape` asks for; a 1-based list is accepted when 0-based would
    // run off the end, which is the only case where the two are distinguishable.
    if (Number.isInteger(i)) {
      if (i >= 0 && i < actors.length) return i;
      if (i > 0 && i === actors.length) return i - 1;
    }
    if (s && !/^-?\d+$/.test(s)) {
      const added = addActor(s, '');
      if (added >= 0) {
        // One adjustment for the whole figure when `actors` was simply missing; one per
        // name when it was present and incomplete, since that is the surprising case.
        if (!declared) {
          if (!derived) {
            derived = true;
            adjustments.push({ field: 'actors', note: 'took the columns from the messages, in order of first mention — send "actors" to fix the order' });
          }
        } else {
          adjustments.push({ field: 'actors', note: `added "${clip(s, 32)}" as a column — a message named it but "actors" did not list it` });
        }
        return added;
      }
    }
    return -1;
  };

  // ── Messages ──────────────────────────────────────────────────────────────
  const messages: Msg[] = [];
  let lost = 0;
  for (const it of rawMsgs) {
    let rec = obj(it);
    if (typeof it === 'string') {
      // "Client -> Server: SYN", "Server --> Client: SYN-ACK".
      const m = INLINE.exec(it.trim());
      if (!m) { lost++; continue; }
      const [, from, arrow, rest] = m;
      const colon = rest.indexOf(':');
      rec = {
        from,
        to: colon >= 0 ? rest.slice(0, colon) : rest,
        label: colon >= 0 ? rest.slice(colon + 1) : '',
        dashed: arrow === '-->',
      };
    }
    const from = pick(rec.from ?? rec.source ?? rec.src ?? rec.sender ?? rec.a);
    const to = pick(rec.to ?? rec.target ?? rec.dst ?? rec.dest ?? rec.receiver ?? rec.b);
    if (from < 0 || to < 0) { lost++; continue; }
    const style = key(optStr(rec.style ?? rec.kind ?? rec.type ?? rec.direction, 20));
    messages.push({
      // Canonicalised: from here on a message names its column exactly as the head box
      // does, which is what lets `emit` look the column up instead of trusting an index.
      from: actors[from].label,
      to: actors[to].label,
      label: optStr(rec.label ?? rec.text ?? rec.message ?? rec.name ?? rec.title, 48),
      note: optStr(rec.note ?? rec.detail ?? rec.sub ?? rec.payload, 52),
      dashed: bool(rec.dashed ?? rec.return ?? rec.reply ?? rec.isReturn, false) || RETURN_WORDS.has(style),
    });
  }

  if (actors.length < 2) {
    // "got 1" after the model sent three names that all collapsed is a message it cannot
    // act on, so say which of the two things went wrong.
    throw new SpecError(`"actors" needs 2 to ${MAX_ACTORS} DISTINCT party names; got ${actors.length}`
      + `${rawActors.length > actors.length ? ` from ${rawActors.length} entries — names differing only in case or punctuation count as one` : ''}. `
      + 'Send e.g. ["Client","Server"] and use those exact names in every message\'s "from" and "to".');
  }
  if (!messages.length) {
    throw new SpecError('No message could be placed. Each item of "messages" needs "from" and "to", '
      + `each one of ${actors.map((a) => `"${a.label}"`).join(', ')} (or a 0-based index), plus a short "label".`);
  }
  if (lost) {
    adjustments.push({ field: 'messages', note: `dropped ${lost} — each one needs a "from" and a "to" naming an actor` });
  }
  const bare = messages.filter((m) => !m.label).length;
  if (bare) {
    adjustments.push({ field: 'messages[].label', note: `${bare} drawn as an unlabelled arrow — every message wants a short "label"` });
  }
  return { spec: { actors, messages }, adjustments };
}

/**
 * Wrap to `maxCm` and make the result actually FIT `maxCm`.
 *
 * `wrap` breaks on spaces only, so one unbreakable token — an identifier, a URL, a
 * base64 blob — comes back as a single line arbitrarily wider than the width it was
 * asked for, and every size derived from that line inherits the overrun: the head box,
 * the column pitch, the right margin. Four thirty-character actor names
 * ("AuthorizationServerClusterNode") took the figure to 23cm against a 14cm canvas,
 * which ships at the 0.62 scale floor as 5.6pt type — the exact failure kit.ts says an
 * emitter must fix rather than hand to `fit`. So the RAW string is shortened until its
 * wrap fits, and `clip`'s ellipsis is what tells the reader it was shortened.
 *
 * Shortening the raw string rather than the wrapped lines is deliberate: the lines are
 * already escaped, and trimming those by character cuts `\textbackslash{}` in half.
 */
function wrapFit(raw: string, maxCm: number, maxLines: number, font: string): string[] {
  let lines = wrapCapped(raw, maxCm, maxLines, font);
  let cap = raw.length;
  // `cap` strictly decreases every pass, so this terminates; the count is belt and braces.
  for (let g = 0; g < 16 && cap > 6 && textWidth(lines, font) > maxCm * 1.03; g++) {
    // Never cut more than 40% in one pass — the ratio is measured against the widest
    // LINE but applied to the whole string, so it over-shoots when only one word is fat.
    cap = Math.max(6, Math.min(cap - 1, Math.round(cap * Math.max(0.6, maxCm / textWidth(lines, font)))));
    lines = wrapCapped(clip(raw, cap), maxCm, maxLines, font);
  }
  return lines;
}

function emit(spec: SequenceSpec): string {
  const { actors, messages } = spec;
  const N = actors.length;

  // ── Columns ───────────────────────────────────────────────────────────────
  // Names become indexes once, here, so the geometry below is pure arithmetic. `parse`
  // canonicalised every from/to to an actor's exact label, so the lookup hits; column 0
  // is the fallback because a spec that reached emit must still draw something.
  const col = new Map(actors.map((a, i) => [key(a.label), i]));
  const src = messages.map((m) => col.get(key(m.from)) ?? 0);
  const dst = messages.map((m) => col.get(key(m.to)) ?? 0);

  // ── Measure before placing ────────────────────────────────────────────────
  // Line heights, not guesses: 0.34cm per \small line and 0.30cm per \scriptsize one,
  // plus 0.12cm for a node's own inner sep. Every gap below is built out of these.
  const LINE = 0.34, LINE_S = 0.30, PAD = 0.12, ROW_GAP = 0.30, LOOP_W = 0.62;

  // Long exchanges buy their height back from the width they have to spare: past six
  // messages every label is one line, wrapped wider. Ten two-line labels stacked with
  // two-line notes is 19cm tall, which is not a figure, it is a scroll.
  const tall = messages.length > 6;
  const labMax = tall ? 4.6 : 3.8, labLines = tall ? 1 : 2;
  const notMax = tall ? 4.0 : 3.2, notLines = tall ? 1 : 2;

  const aLab = actors.map((a) => wrapFit(a.label, 2.4, 2, 'small'));
  const aNote = actors.map((a) => (a.note ? wrapFit(a.note, 2.8, 1, 'scriptsize') : []));
  // The head boxes are bold, and the metrics in kit.ts are for the regular face, so the
  // measured width is given 6% back before it becomes a box.
  const headW = Math.max(1.5, Math.max(...aLab.map((l) => textWidth(l, 'small'))) * 1.06 + 0.5);
  const headH = Math.max(0.72, LINE * Math.max(...aLab.map((l) => l.length)) + 0.42);
  const aNoteW = aNote.map((l) => textWidth(l, 'scriptsize'));
  const headBlock = aNote.some((l) => l.length) ? LINE_S + PAD : 0;
  // What the column occupies at the top: the box, or its role line if that is wider.
  const slotW = aNoteW.map((w) => Math.max(headW, w));

  const mLab = messages.map((m) => (m.label ? wrapFit(m.label, labMax, labLines, 'small') : []));
  const mNote = messages.map((m) => (m.note ? wrapFit(m.note, notMax, notLines, 'scriptsize') : []));
  const labW = mLab.map((l) => textWidth(l, 'small'));
  const notW = mNote.map((l) => textWidth(l, 'scriptsize'));
  const labH = mLab.map((l) => (l.length ? l.length * LINE + PAD : 0));
  const notH = mNote.map((l) => (l.length ? l.length * LINE_S + PAD : 0));

  // ── Column pitch ──────────────────────────────────────────────────────────
  // Each gap is at least wide enough for two head boxes to stand apart, and then wide
  // enough for every label that has to fit over it. A message spanning several gaps
  // spreads its requirement across them, so a long "Client -> Service" label does not
  // shove one pair of neighbours apart on its own.
  const gaps = Array.from({ length: Math.max(0, N - 1) }, (_, j) => Math.max(1.15, (slotW[j] + slotW[j + 1]) / 2 + 0.45));
  messages.forEach((m, i) => {
    const w = Math.max(labW[i], notW[i]);
    if (src[i] === dst[i]) {
      // A self-call's loop and its label live in the gap to the RIGHT of the lifeline.
      if (src[i] < N - 1) gaps[src[i]] = Math.max(gaps[src[i]], LOOP_W + 0.18 + w + 0.50);
      return;
    }
    // The 0.72 is clearance, not decoration: a label carries a paper knockout, and at
    // the first rendering a 30-character note ate the dashes out of the lifeline it
    // ended against.
    const a = Math.min(src[i], dst[i]), b = Math.max(src[i], dst[i]);
    for (let j = a; j < b; j++) gaps[j] = Math.max(gaps[j], (w + 0.72) / (b - a));
  });
  const X = [0];
  for (let j = 0; j < N - 1; j++) X.push(X[j] + gaps[j]);

  // The right margin only has to hold a self-call hanging off the LAST lifeline; every
  // other one was already paid for by a gap.
  let padR = slotW[N - 1] / 2;
  messages.forEach((m, i) => {
    if (src[i] === dst[i] && src[i] === N - 1) padR = Math.max(padR, LOOP_W + 0.18 + Math.max(labW[i], notW[i]) + 0.10);
  });

  // ── Rows ──────────────────────────────────────────────────────────────────
  // One pass down the page. Each row consumes exactly what it draws: label above the
  // arrow, note below it, and for a self-call the depth of its loop.
  const lifeTop = -headH / 2 - headBlock - 0.08;
  const rowY: number[] = [], drop: number[] = [];
  let cur = lifeTop - 0.30;
  messages.forEach((m, i) => {
    if (src[i] === dst[i]) {
      const d = Math.max(0.52, labH[i] + notH[i] + 0.10);
      rowY.push(cur); drop.push(d);
      cur = cur - d - ROW_GAP;
    } else {
      // The floor is for the message that arrived with no label: without it two bare
      // arrows sit 0.3cm apart and read as one double-headed line.
      const y = cur - Math.max(labH[i], 0.22) - 0.05;
      rowY.push(y); drop.push(0);
      cur = y - (notH[i] ? notH[i] + 0.05 : 0) - ROW_GAP;
    }
  });
  const lifeBot = cur - 0.05;

  // The step numbers get their own gutter left of the first column, so they never sit
  // on a lifeline or on the tail of a leftward arrow.
  const numW = textWidth([String(messages.length)], 'scriptsize');
  const xNum = X[0] - slotW[0] / 2 - 0.16;

  const out: string[] = [];
  const bb = new BBox();

  // ── Heads and lifelines ───────────────────────────────────────────────────
  actors.forEach((a, i) => {
    out.push(`  \\node[fbox, fill=${fillOf(i)}, draw=${strokeOf(i)}!35!figline, font=\\small\\bfseries, `
      + `minimum width=${n(headW)}cm, minimum height=${n(headH)}cm] (${nid('a', i)}) at ${pt(X[i], 0)} {${body(aLab[i])}};`);
    bb.addRect(X[i], 0, headW, headH);
    if (aNote[i].length) {
      out.push(`  \\node[flab, anchor=north] at ${pt(X[i], -headH / 2 - 0.05)} {${body(aNote[i])}};`);
      bb.addRect(X[i], -headH / 2 - 0.05 - LINE_S / 2, aNoteW[i], LINE_S + PAD);
    }
    // Dotted, not dashed: the lifeline must never be mistaken for a dashed reply.
    out.push(`  \\draw[fbare, draw=${strokeOf(i)}!30!figline, dash pattern=on 1.4pt off 2.2pt] `
      + `${pt(X[i], lifeTop)} -- ${pt(X[i], lifeBot)};`);
    bb.add(X[i], lifeBot);
  });

  // ── Messages ──────────────────────────────────────────────────────────────
  // The arrow is drawn in the SENDER's colour, so direction is legible before a word
  // is read. Labels carry a paper knockout because a message that skips a party (an
  // arrow from column 0 to column 3) is centred exactly over the lifeline it skips.
  messages.forEach((m, i) => {
    const y = rowY[i];
    const stroke = strokeOf(src[i]);
    const dash = m.dashed ? ', dash pattern=on 3.5pt off 2.5pt' : '';
    const nStyle = 'flab, text=figink, font=\\small, fill=figpaper';

    if (src[i] === dst[i]) {
      const x = X[src[i]], d = drop[i];
      out.push(`  \\draw[fedge, draw=${stroke}${dash}, rounded corners=1.6pt] ${pt(x, y)} -- ${pt(x + LOOP_W, y)}`
        + ` -- ${pt(x + LOOP_W, y - d)} -- ${pt(x, y - d)};`);
      bb.add(x + LOOP_W, y).add(x + LOOP_W, y - d);
      // Label (and note) stack to the right of the loop, centred on its depth.
      const total = labH[i] + notH[i];
      const midY = y - d / 2;
      const xT = x + LOOP_W + 0.16;
      if (mLab[i].length) {
        out.push(`  \\node[${nStyle}, align=left, anchor=west] at ${pt(xT, midY + total / 2 - labH[i] / 2)} {${body(mLab[i])}};`);
        bb.addRect(xT + labW[i] / 2, midY + total / 2 - labH[i] / 2, labW[i] + 0.1, labH[i]);
      }
      if (mNote[i].length) {
        out.push(`  \\node[flab, align=left, anchor=west] at ${pt(xT, midY - total / 2 + notH[i] / 2)} {${body(mNote[i])}};`);
        bb.addRect(xT + notW[i] / 2, midY - total / 2 + notH[i] / 2, notW[i] + 0.1, notH[i]);
      }
      out.push(`  \\node[flab, anchor=east] at ${pt(xNum, midY)} {${i + 1}};`);
      bb.add(xNum - numW, midY);
      return;
    }

    const xa = X[src[i]], xb = X[dst[i]], mid = (xa + xb) / 2;
    out.push(`  \\draw[fedge, draw=${stroke}${dash}] ${pt(xa, y)} -- ${pt(xb, y)};`);
    bb.add(xa, y).add(xb, y);
    if (mLab[i].length) {
      out.push(`  \\node[${nStyle}, anchor=south] at ${pt(mid, y + 0.05)} {${body(mLab[i])}};`);
      bb.addRect(mid, y + 0.05 + labH[i] / 2, labW[i] + 0.2, labH[i]);
    }
    if (mNote[i].length) {
      out.push(`  \\node[flab, fill=figpaper, anchor=north] at ${pt(mid, y - 0.05)} {${body(mNote[i])}};`);
      bb.addRect(mid, y - 0.05 - notH[i] / 2, notW[i] + 0.2, notH[i]);
    }
    out.push(`  \\node[flab, anchor=east] at ${pt(xNum, y)} {${i + 1}};`);
    bb.add(xNum - numW, y);
  });

  bb.add(X[0] - slotW[0] / 2, 0).add(X[N - 1] + padR, 0);
  return `% form: sequence\n${figure(out, bb.size)}`;
}

export const sequenceForm: Form<SequenceSpec> = {
  id: 'sequence',
  title: 'Sequence — messages between parties over time',
  when: 'an exchange BETWEEN parties in order: a TCP or TLS handshake, an OAuth or Kerberos flow, an RPC round trip, a cache miss going to the origin and back, a client polling a queue.',
  notFor: 'one party\'s own stages (use flow), dated events on a calendar (use timeline), transitions of a single machine (use state), a call hierarchy with no time axis (use tree), or a packet\'s field layout (use packet).',
  shape: `{"actors":[{"label":"Client","note":"optional role, 2-3 words"}],"messages":[{"from":"Client","to":"Server","label":"SYN","note":"optional detail","dashed":false}]}
- 2 to ${MAX_ACTORS} actors, drawn left to right; 2 to ${MAX_MSGS} messages, listed in the order they happen.
- "from"/"to": the exact actor label, or its 0-based index. from == to draws a self-call loop.
- "dashed": true for a reply/return, false for a request. Label under 5 words, note under 8.`,
  example: {
    actors: [
      { label: 'Client', note: "user's machine" },
      { label: 'AS', note: 'authentication' },
      { label: 'TGS', note: 'ticket granting' },
      { label: 'File server', note: 'the service' },
    ],
    messages: [
      { from: 'Client', to: 'AS', label: 'AS-REQ', note: 'principal + realm', dashed: false },
      { from: 'AS', to: 'Client', label: 'TGT + session key', note: 'sealed with the password hash', dashed: true },
      { from: 'Client', to: 'TGS', label: 'TGS-REQ + TGT', note: 'asks for HTTP/web01', dashed: false },
      { from: 'TGS', to: 'TGS', label: 'check TGT lifetime', note: '', dashed: false },
      { from: 'TGS', to: 'Client', label: 'service ticket', note: '', dashed: true },
      { from: 'Client', to: 'File server', label: 'AP-REQ + ticket', note: 'password never sent', dashed: false },
      { from: 'File server', to: 'Client', label: 'AP-REP', note: 'mutual auth done', dashed: true },
    ],
  },
  parse,
  emit,
};
