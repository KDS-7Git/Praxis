import { query } from '../db.js';
import { upsert, D } from '../dialect.js';
import { config } from '../config.js';
import { embedOne } from './provider.js';
import { chunkDocument } from './chunk.js';
import { buildLexical, rrf, type Lexical } from './lexical.js';

// MySQL 8 has no vector type, so embeddings are stored as JSON arrays and cosine
// similarity is computed in JS over a small in-memory cache.

interface Row { sourceType: string; sourceId: string; docId: string; content: string; vec: number[]; }
let cache: Row[] | null = null;
let cacheAt = 0;
let lexical: Lexical | null = null;

function parseVec(v: unknown): number[] {
  if (Array.isArray(v)) return v as number[];
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return []; } }
  return [];
}

/**
 * nomic-embed-text is trained with task prefixes and expects them; passages get `search_document:`
 * and questions get `search_query:`. Measured on properly-chunked content this is worth roughly
 * two places of top-1 accuracy. (An earlier measurement here concluded the prefixes *hurt* and the
 * code dropped them. That measurement was taken against the truncated single-vector index, where
 * degenerate half-sentence chunks dominated the ranking and swamped the effect.)
 */
const DOC_PREFIX = 'search_document: ';
const QUERY_PREFIX = 'search_query: ';

async function loadCache(force = false): Promise<Row[]> {
  if (!force && cache && Date.now() - cacheAt < 60_000) return cache;
  const res = await query<{ source_type: string; source_id: string; doc_id: string | null; content: string; embedding: unknown }>(
    'select source_type, source_id, doc_id, content, embedding from embeddings');
  const rows = res.rows.map((r) => ({
    sourceType: r.source_type,
    sourceId: r.source_id,
    docId: r.doc_id || String(r.source_id).replace(/#\d+$/, ''),
    content: r.content,
    vec: parseVec(r.embedding),
  })).filter((r) => r.vec.length > 0);

  // Plain cosine, deliberately — mean-centring was tried here and is WRONG for this index.
  //
  // The reasoning for centring is real (nomic's space is anisotropic, so a common direction inflates
  // every similarity), and on the OLD truncated index it helped. On the chunked index it inverts the
  // ranking, because the corpus is no longer homogeneous: 7,949 of 13,484 rows are lesson passages
  // (543 lessons cut into ~800-character pieces), so the mean IS approximately "a lesson passage" —
  // one document class outweighing 5,269 problems, 230 resources and 36 labs put together.
  // Subtracting it annihilates exactly the rows
  // that should win. Measured — the correct lesson for "difference between TCP and UDP" scored
  // 0.022 centred while unrelated one-line problem titles scored 0.59, because short problem rows
  // sit far from a mean built out of prose. Per-type means were tried as the obvious repair and are
  // worse still (top-1 5/12, gate margin −0.011). Raw cosine: top-1 7/12, gate margin +0.034.
  cache = rows;
  lexical = buildLexical(rows.map((r) => r.content));
  cacheAt = Date.now();
  return cache;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/** Embed and upsert one passage. No-op if embeddings are disabled/unavailable. */
export async function upsertEmbedding(sourceType: string, sourceId: string, content: string, docId = sourceId, chunkIdx = 0): Promise<boolean> {
  if (!config.ai.embedEnabled) return false;
  const vec = await embedOne(DOC_PREFIX + content);
  if (!vec) return false;
  await query(
    `insert into embeddings (source_type, source_id, doc_id, chunk_idx, content, embedding, updated_at)
     values ($1,$2,$3,$4,$5,$6, now())
     ${upsert('source_type, source_id',
       'doc_id=excluded.doc_id, chunk_idx=excluded.chunk_idx, content=excluded.content, embedding=excluded.embedding, updated_at=now()',
       'doc_id=values(doc_id), chunk_idx=values(chunk_idx), content=values(content), embedding=values(embedding), updated_at=now()')}`,
    [sourceType, sourceId, docId, chunkIdx, content.slice(0, 2000), JSON.stringify(vec)],
  );
  cache = null; // invalidate
  return true;
}

/**
 * Chunk a document and embed every passage, replacing any passages it used to have.
 *
 * Use this for anything with a body (lessons, long-form resources). `upsertEmbedding` embeds one
 * passage and is right for short items — a problem name, a lab summary.
 */
export async function upsertDocument(sourceType: string, docId: string, title: string, body: string): Promise<number> {
  if (!config.ai.embedEnabled) return 0;
  const chunks = chunkDocument(title, body);
  let n = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (await upsertEmbedding(sourceType, `${docId}#${i}`, chunks[i], docId, i)) n++;
  }
  // An edited document can get shorter. Delete the tail its previous version left behind, or a
  // stale passage keeps being retrieved and cited as if it were still in the lesson.
  await query(
    `delete from embeddings where source_type=$1 and doc_id=$2 and chunk_idx >= $3`,
    [sourceType, docId, chunks.length],
  ).catch(() => {});
  cache = null;
  return n;
}
export type Hit = {
  sourceType: string; sourceId: string; docId: string; content: string;
  /** Cosine of the best chunk against the query. Interpretable, and what the relevance gate reads. */
  score: number;
  /** BM25 score of the best chunk. */
  lex: number;
};

/**
 * Hybrid search over embedded passages: BM25 and vector similarity, fused by reciprocal rank.
 *
 * Neither signal is sufficient alone here. Vector-only ranking put the right document first for 5
 * of 15 fact-seeking questions about the library's own core topics, because the cosine spread on
 * this corpus is narrower than the spread between two phrasings of one question. BM25 alone is
 * precise on exact terms ("CIDR", "SYN", "B-tree") and blind to paraphrase. Fused: 8 of 15 first,
 * 14 of 15 inside the top five.
 *
 * Chunks are grouped back to documents with the best chunk winning, so a long lesson does not
 * crowd out everything else by contributing eight passages to a six-slot context window.
 *
 * `perType` caps how many hits any one source type may contribute, which matters more than it
 * sounds: problems outnumber prose ~2:1 here and are indexed as just `name + tags`, so their
 * cosines sit in a narrow high band. A top-60 for "what is the two pointer technique?" came back
 * sixty problems and zero explanations.
 */
export async function semanticSearch(queryText: string, opts: { sourceType?: string; limit?: number; perType?: number } = {}): Promise<Hit[]> {
  if (!config.ai.embedEnabled) return [];
  const vec = await embedOne(QUERY_PREFIX + queryText);
  if (!vec) return [];
  const rows = await loadCache();
  const lex = lexical;
  if (!rows.length || !lex) return [];

  const terms = lex.terms(queryText);
  const idx: number[] = [];
  for (let i = 0; i < rows.length; i++) if (!opts.sourceType || rows[i].sourceType === opts.sourceType) idx.push(i);

  const vs = new Map<number, number>();
  const ls = new Map<number, number>();
  for (const i of idx) { vs.set(i, cosine(vec, rows[i].vec)); ls.set(i, lex.score(terms, i)); }

  // Rank each signal independently, then fuse. Only the top slice of each list can contribute —
  // beyond that a signal is expressing noise, and letting it vote adds noise to the fusion.
  //
  // The slice is PER SOURCE TYPE, which is not a refinement but a correctness requirement. Problem
  // rows are `name + tags`, and short text sits at an inflated cosine against anything: measured on
  // this index, ALL 200 of the top-200 cosine slots for "What is a CDN?" were problems, the first
  // prose chunk appearing at rank 1,708. A global cut therefore fed the fusion zero prose, so the
  // vector signal contributed nothing to any prose ranking and prose survived only via BM25.
  const DEPTH_PER_TYPE = 120;
  const takeTop = (pool: number[], score: (i: number) => number) => {
    const byType = new Map<string, number[]>();
    for (const i of pool) {
      const t = rows[i].sourceType;
      let a = byType.get(t); if (!a) { a = []; byType.set(t, a); }
      a.push(i);
    }
    const out: number[] = [];
    for (const list of byType.values()) {
      list.sort((a, b) => score(b) - score(a));
      out.push(...list.slice(0, DEPTH_PER_TYPE));
    }
    // One global order across the kept candidates, so RRF ranks stay comparable between types.
    return out.sort((a, b) => score(b) - score(a));
  };
  const byVec = takeTop(idx, (i) => vs.get(i)!);
  const byLex = takeTop(idx.filter((i) => ls.get(i)! > 0), (i) => ls.get(i)!);
  const fused = new Map<number, number>();
  byVec.forEach((i, r) => fused.set(i, (fused.get(i) ?? 0) + rrf(r)));
  byLex.forEach((i, r) => fused.set(i, (fused.get(i) ?? 0) + rrf(r)));

  // Collapse chunks to documents. A document is ORDERED by its best fused chunk, but the score it
  // REPORTS is its best cosine over all of its chunks — those are two different questions and the
  // same number cannot answer both.
  //
  // Ordering wants the fused score, where the lexical signal earns its place. But `score` is what
  // the relevance gate reads, and the fused winner is often a chunk that merely repeats the term
  // most: for "What is a VLAN?" the best-fused chunk of the VLAN lesson was "### Configuring VLANs"
  // at cosine 0.525, while the lesson's definitional chunk sat at 0.734. Reporting 0.525 put a
  // lesson that squarely answers the question below the gate and produced "nothing in your library
  // explains that" — the exact false refusal this whole change exists to remove. Same for CDN and
  // NAT. So: rank by fusion, gate on the document's strongest semantic match.
  const best = new Map<string, { i: number; f: number; bestCos: number }>();
  for (const [i, f] of fused) {
    const key = `${rows[i].sourceType}:${rows[i].docId}`;
    const prev = best.get(key);
    const cosHere = vs.get(i)!;
    if (!prev) best.set(key, { i, f, bestCos: cosHere });
    else {
      if (f > prev.f) { prev.i = i; prev.f = f; }
      if (cosHere > prev.bestCos) prev.bestCos = cosHere;
    }
  }

  const ordered = [...best.values()].sort((a, b) => b.f - a.f).map(({ i, bestCos }) => ({
    sourceType: rows[i].sourceType,
    sourceId: rows[i].sourceId,
    docId: rows[i].docId,
    content: rows[i].content,
    score: Math.round(bestCos * 1000) / 1000,
    lex: Math.round(ls.get(i)! * 100) / 100,
  }));

  if (opts.perType && opts.perType > 0) {
    // Cap per type, and rank PROBLEMS lexically rather than by the fused score.
    //
    // A problem row is `name + tags`, so its cosine carries no usable signal (see MIN_PROBLEM_LEX in
    // ask.ts) and the fused score inherits that noise. Selecting problem candidates by fused score
    // therefore offers the wrong ones: "How do I use the two-pointer technique?" filled both problem
    // slots with "LCM of two numbers" and "Multiply two linked lists" (lex 3.83 — they match only
    // the word "two"), while the actual two-pointer problems at lex 10.43 never reached the caller.
    // Prose keeps the fused order, where the vector signal is doing real work.
    const problemsByLex = ordered.filter((r) => r.sourceType === 'problem').sort((a, b) => b.lex - a.lex);
    let nextProblem = 0;
    const seen = new Map<string, number>();
    const capped: Hit[] = [];
    for (const r of ordered) {
      // Each time the fused order reaches a problem slot, spend it on the best-by-lex problem
      // instead of this particular row — same count, better choice.
      const pick = r.sourceType === 'problem' ? problemsByLex[nextProblem++] : r;
      if (!pick) continue;
      const n = seen.get(pick.sourceType) ?? 0;
      if (n >= opts.perType) continue;
      seen.set(pick.sourceType, n + 1);
      capped.push(pick);
    }
    return capped.slice(0, opts.limit ?? capped.length);
  }
  return ordered.slice(0, opts.limit ?? 10);
}

/**
 * Fraction of a question's content words that appear anywhere in the library, in [0,1].
 *
 * This is what separates "the library has no passage about this" from "the library covers this",
 * and cosine alone cannot do it. Off-topic questions still land on a passage at 0.48–0.61 cosine
 * (everything is somewhat similar to everything in this space), overlapping the genuine band
 * outright. But "sourdough", "everest", "tyre" and "godfather" do not occur in 13,484 passages
 * while "OAuth", "CIDR" and "SYN" do. Weighting the top cosine by coverage separates the two
 * populations almost completely: over 55 genuine and 14 off-topic questions, every genuine one
 * lands at ≥ 0.664 and eleven of fourteen off-topic ones at ≤ 0.575, because they are scaled by a
 * coverage of 0.00–0.67 rather than 1.00. See MIN_GATE in ask.ts for the three that are not.
 */
export async function queryCoverage(question: string): Promise<number> {
  await loadCache();
  return lexical ? lexical.coverage(question) : 1;
}
/**
 * Backfill embeddings for existing content. Bounded per call; run repeatedly (the scheduler does)
 * until everything is covered. Content strings are assembled in JS (no SQL array funcs).
 *
 * Lessons and long-form resources go through `upsertDocument`, so one row here becomes as many
 * index rows as the document has passages. The `not exists` guards match on doc_id rather than
 * source_id for exactly that reason — source_id now carries a `#chunk` suffix.
 *
 * The per-type limit is a document count, and a lesson can be twenty passages, so a single call can
 * issue a few hundred embed requests. That is why lessons use a smaller slice than the rest.
 */
export async function backfillEmbeddings(limitPerType = 40): Promise<{ embedded: number }> {
  if (!config.ai.embedEnabled) return { embedded: 0 };
  let embedded = 0;

  const problems = await query<{ id: string; name: string; tags: unknown }>(
    `select concat(platform,':',platform_problem_id) as id, coalesce(name,'') as name, tags
       from problems p where name is not null
         and not exists (select 1 from embeddings e where e.source_type='problem' and e.doc_id=concat(p.platform,':',p.platform_problem_id))
       limit $1`, [limitPerType]);
  for (const r of problems.rows) {
    const tags = Array.isArray(r.tags) ? r.tags.join(' ') : '';
    if (await upsertEmbedding('problem', r.id, `${r.name} ${tags}`.trim())) embedded++;
  }

  const labs = await query<{ id: string; title: string; summary: string; category: string }>(
    `select l.slug as id, l.title, coalesce(l.summary,'') as summary, l.category from labs l
      where not exists (select 1 from embeddings e where e.source_type='lab' and e.doc_id=l.slug)
      limit $1`, [limitPerType]);
  for (const r of labs.rows) {
    if (await upsertEmbedding('lab', r.id, `${r.title} ${r.summary} ${r.category}`)) embedded++;
  }

  const resources = await query<{ id: number; title: string; note: string; topic: string }>(
    `select r.id as id, r.title, coalesce(r.note,'') as note, r.topic from resources r
      where not exists (select 1 from embeddings e where e.source_type='resource' and e.doc_id=${D.asText('r.id')})
      limit $1`, [limitPerType]);
  for (const r of resources.rows) {
    embedded += await upsertDocument('resource', String(r.id), r.title, `${r.note} ${r.topic}`);
  }

  const lessons = await query<{ id: number; title: string; body: string }>(
    `select l.id as id, l.title as title, coalesce(l.body,'') as body from lessons l
      where not exists (select 1 from embeddings e where e.source_type='lesson' and e.doc_id=${D.asText('l.id')})
      limit $1`, [Math.max(1, Math.floor(limitPerType / 4))]);
  for (const r of lessons.rows) {
    embedded += await upsertDocument('lesson', String(r.id), r.title, String(r.body));
  }

  return { embedded };
}
