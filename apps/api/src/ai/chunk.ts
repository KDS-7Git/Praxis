/**
 * Splitting a document into retrievable passages.
 *
 * The embedding index used to hold ONE vector per lesson, built from `title + body.slice(0, 1500)`.
 * Measured against the live library that indexed 840,094 of 5,950,386 prose characters — 14.1%.
 * Every one of the 543 lessons was truncated. The failure this produced is not "slightly worse
 * ranking": a question whose answer lives past paragraph two is unanswerable, and Ask the Library
 * says so honestly, which reads as the library not covering a topic it covers in depth.
 *
 * Chunk boundaries follow the document's own structure — markdown headings first, then paragraph
 * breaks, then sentence ends — because a passage that starts mid-sentence is worse than useless.
 * A naive fixed-width splitter was measured and produced exactly that: fragments like
 * "re the same idea at different layers." and a lone "." which then OUTRANKED real prose (a single
 * period scored 0.582 against "what is TCP", beating a correct 1,100-character TCP passage at
 * 0.551). Degenerate text lands near the corpus mean, and everything is near the corpus mean, so
 * near-empty chunks are attractors. Hence MIN_TOKENS below — it is a correctness guard, not tidying.
 */

/** Chunk target size in characters. ~1200 chars ≈ 300 tokens, comfortably inside nomic's window
 *  while still holding a complete idea (a heading plus its explanation). */
const MAX_CHARS = 1200;
/** A chunk with fewer real words than this cannot answer anything and is dropped — see above. */
const MIN_TOKENS = 20;

const words = (s: string) => s.toLowerCase().match(/[a-z0-9+#.]+/g) ?? [];

/**
 * Split `body` into passages, each prefixed with `title`.
 *
 * The title prefix matters: a chunk is retrieved and cited on its own, so "### The three-way
 * handshake\n\nClient sends SYN…" needs to still say it belongs to "TCP vs UDP" — both for the
 * embedding (which otherwise loses the topic) and for the model reading the passage.
 */
export function chunkDocument(title: string, body: string): string[] {
  const out: string[] = [];
  const flush = (buf: string) => { const s = buf.trim(); if (s) out.push(s); };

  for (const section of String(body || '').split(/\n(?=#{1,4} )/)) {
    const sec = section.trim();
    if (!sec) continue;
    if (sec.length <= MAX_CHARS) { flush(sec); continue; }

    // Section too long: pack whole paragraphs until the next one would overflow.
    let buf = '';
    for (const para of sec.split(/\n\n+/)) {
      if (para.length > MAX_CHARS) {
        // A single oversized paragraph (a long code block, a dense table) — split on sentence
        // ends so no chunk begins mid-sentence.
        flush(buf); buf = '';
        let sbuf = '';
        for (const sentence of para.split(/(?<=[.!?])\s+/)) {
          if (sbuf && (sbuf + ' ' + sentence).length > MAX_CHARS) { flush(sbuf); sbuf = sentence; }
          else sbuf += (sbuf ? ' ' : '') + sentence;
        }
        flush(sbuf);
      } else if (buf && (buf + '\n\n' + para).length > MAX_CHARS) { flush(buf); buf = para; }
      else buf += (buf ? '\n\n' : '') + para;
    }
    flush(buf);
  }

  const kept = out.filter((c) => words(c).length >= MIN_TOKENS);
  // A document whose every chunk is too small is still worth one row — a short lesson or a
  // resource note is legitimately brief. Falling back to the whole body keeps it retrievable.
  const chunks = kept.length ? kept : [String(body || '').trim() || String(title || '')];
  return chunks.map((c) => `${title}\n\n${c}`.slice(0, 2000));
}
