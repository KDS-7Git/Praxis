/**
 * Ask the Library — grounded RAG Q&A over Praxis's OWN content (lessons, labs, resources,
 * problems). Retrieves top-k passages via the local embedding index, then has the chat model
 * answer STRICTLY from those passages with inline [n] citations that deep-link into the app.
 *
 * Small-model-first: grounding the answer in retrieved text is exactly what a 7–9B local model
 * needs to be trustworthy — it summarizes provided passages instead of recalling from weights.
 * Degrades to pure retrieval when the provider is heuristic or embeddings are off.
 */
import { chatWithFallback, getProvider } from './provider.js';
import { semanticSearch } from './embeddings.js';
import { query } from '../db.js';
import { config } from '../config.js';

export interface Citation { n: number; sourceType: string; sourceId: string; title: string; link: string | null; score: number; }

/** Machine-readable outcome. The empty results below are NOT the same event — "nothing in the
 *  library is about this", "nothing is indexed yet", "the embedding backend is down" and "the
 *  database did not answer" used to reach the client as one identical shrug. */
export type AskStatus = 'ok' | 'retrieval-only' | 'too-short' | 'embeddings-disabled' | 'index-empty' | 'embed-unavailable' | 'db-unavailable' | 'no-match';

/**
 * Relevance floors, and why there are two of them.
 *
 * Nearest-neighbour search always returns SOMETHING, so without a floor an unrelated library
 * answers every question with its least-unrelated rows — a wrong answer wearing citations.
 * But a single floor does not work here, because the two kinds of indexed row do not live on
 * the same scale. Measured over this library (1680 problems, ~800 prose passages):
 *
 *              best PROSE score   best PROBLEM score
 *   deadlock         0.791              0.602        ← genuine question
 *   two pointers     0.743              0.852        ← genuine question
 *   SQL injection    0.724              0.649        ← genuine question
 *   hash maps        0.635              0.663        ← genuine question
 *   sourdough        0.562              0.609        ← nothing in the library is about this
 *   capital of France 0.565             0.703        ← nothing in the library is about this
 *
 * Prose separates cleanly (real ≥ 0.635, nonsense ≤ 0.565). Problems do not separate at all:
 * "what is the capital of France" scores 0.703 against a problem row, HIGHER than the genuine
 * deadlock question does. That is because problems are indexed as just `name + tags` — a handful
 * of words, whose cosine sits in a compressed high band no matter what you ask. So problem rows
 * are useless as evidence that the library covers a topic, and are admitted only as supporting
 * material alongside prose that already clears its own bar.
 *
 * ── Why the prose floor is 0.58 and not 0.60 ──
 * Re-measured against the full index (825 prose rows, 2245 problems, coverage confirmed 100%:
 * 543/543 lessons, 246/246 resources, 36/36 labs). 0.60 was rejecting the CORRECT top hit:
 *
 *   "what is cross site scripting?"          → lesson 10 "Cross-Site Scripting (XSS)", 0.587, rank #1 of 825
 *   "explain dynamic programming memoization" → 0.586, rank #1
 *
 * Both are the right answer, ranked first, refused by the floor. Meanwhile the worst case across
 * five off-library questions (sourdough, capital of France, 1998 world cup, shady garden bed,
 * changing a tyre) is 0.566. So 0.60 spent 0.034 of unused headroom to refuse real answers;
 * 0.58 admits both and still excludes every nonsense probe.
 *
 * Two alternatives were measured and are WORSE — do not re-litigate them without new numbers:
 *   • nomic-embed-text's documented `search_query:` / `search_document:` prefixes INVERT the
 *     ordering. Nonsense gains more from them (+0.068…+0.090) than genuine questions do
 *     (+0.025…+0.043): separation goes +0.004 → −0.024. Not applied (and applying them would
 *     also invalidate the whole index).
 *   • A relative test (top-vs-corpus z-score, or top-minus-p99) is worse still: a question far
 *     from EVERYTHING collapses the mean and sd, so "who won the 1998 world cup?" scores z=5.15
 *     against genuine memoization's z=2.66. Separation −2.492. Absolute cosine, for all its
 *     compression, is the best discriminator available here.
 *
 * Title weighting was also tested as a way to lift the genuine cases instead of lowering the
 * floor; it is not the lever (title×3 + 1200b body: 0.597, title + 400b: 0.599, vs 0.587 today —
 * about +0.01, and it would need a full re-embed to collect).
 */
const MIN_RELEVANCE_PROSE = 0.58;
const MIN_RELEVANCE_PROBLEM = 0.7;
/** Citation slots a problem row may occupy. Problems illustrate an answer; they never carry one. */
const PROBLEM_SLOTS = 2;
const isProse = (t: string) => t !== 'problem';

/** Rows currently in the embedding index; `null` when the DB itself would not answer (a third
 *  failure, not an empty index). A non-numeric count is treated the same way — inventing a row
 *  count here would pick one of the two user-facing explanations at random. */
async function indexSize(): Promise<number | null> {
  try {
    const r = await query<{ n: number }>('select count(*) as n from embeddings');
    const n = Number(r.rows[0]?.n);
    return Number.isFinite(n) ? n : null;
  } catch (e) {
    // The cause only ever reaches the server log: the client is told the index is unreadable, and
    // a raw driver error is not something to render into a Q&A answer.
    console.warn('[ask] could not read the embedding index size:', e instanceof Error ? e.message : e);
    return null;
  }
}

async function resolve(sourceType: string, sourceId: string, content: string): Promise<{ title: string; link: string | null }> {
  const snippet = content.replace(/\s+/g, ' ').slice(0, 70).trim();
  try {
    if (sourceType === 'lesson') {
      const r = await query<{ title: string }>('select title from lessons where id=$1', [Number(sourceId)]);
      return { title: r.rows[0]?.title ?? snippet, link: `#/lesson/${sourceId}` };
    }
    if (sourceType === 'lab') {
      const r = await query<{ title: string }>('select title from labs where slug=$1', [sourceId]);
      return { title: r.rows[0]?.title ?? sourceId, link: `#/cyber/${sourceId}` };
    }
    if (sourceType === 'resource') {
      const r = await query<{ title: string; url: string }>('select title, url from resources where id=$1', [Number(sourceId)]);
      return { title: r.rows[0]?.title ?? snippet, link: r.rows[0]?.url || '#/resources' };
    }
    if (sourceType === 'problem') {
      // backfillEmbeddings() indexes problems under "<platform>:<platform_problem_id>", so problem
      // citations were reaching the UI as a raw content snippet with no link at all. Platform ids
      // never contain a colon; problem ids can, so split on the FIRST one only.
      const sep = sourceId.indexOf(':');
      if (sep > 0) {
        const r = await query<{ name: string; url: string }>(
          'select name, url from problems where platform=$1 and platform_problem_id=$2',
          [sourceId.slice(0, sep), sourceId.slice(sep + 1)]);
        return { title: r.rows[0]?.name ?? snippet, link: r.rows[0]?.url || '#/practice' };
      }
    }
  } catch { /* fall through */ }
  return { title: snippet || sourceId, link: null };
}

export async function askLibrary(question: string, opts: { k?: number } = {}): Promise<{ answer: string; citations: Citation[]; provider: string; grounded: boolean; status: AskStatus }> {
  const q = String(question || '').trim().slice(0, 500);
  if (q.length < 3) return { answer: 'Please ask a longer question.', citations: [], provider: 'none', grounded: false, status: 'too-short' };
  if (!config.ai.embedEnabled) return { answer: 'Semantic search is disabled (AI_EMBED_ENABLED=false), so library Q&A is unavailable.', citations: [], provider: 'none', grounded: false, status: 'embeddings-disabled' };

  const k = Math.max(3, Math.min(8, opts.k ?? 6));
  // `perType` rather than a bigger top-k. Problems outnumber prose ~2:1 and score in a high
  // compressed band, so ANY fixed window fills with them: a plain top-k, and then a top-60, both
  // came back all-problems for "what is the two pointer technique?" — the library's own explainer
  // ("USACO Guide — Two Pointers", 0.743) never reached the model, which then correctly reported
  // that the passages did not define anything. Capping per class is what puts it back on screen.
  const hits = await semanticSearch(q, { perType: k + PROBLEM_SLOTS });
  if (!hits.length) {
    // semanticSearch() returns [] both when the QUESTION could not be embedded (backend down) and
    // when nothing is indexed. Telling someone to "let the backfill finish" while their embedding
    // server is unreachable is an error path rendering as advice — the index size splits them.
    const n = await indexSize();
    if (n === null) return { answer: 'The embedding index could not be read (the database did not answer), so library Q&A is unavailable right now.', citations: [], provider: 'none', grounded: false, status: 'db-unavailable' };
    if (n === 0) return { answer: 'Nothing in your library has been embedded yet, so there is nothing to search. Let the embedding backfill run, then ask again.', citations: [], provider: 'none', grounded: false, status: 'index-empty' };
    return {
      answer: `Your question could not be embedded, so it could not be matched against the ${n} indexed passages — the embedding backend did not answer. Check that ${config.ai.embedEndpoint} is reachable and the "${config.ai.embedModel}" model is available.`,
      citations: [], provider: 'none', grounded: false, status: 'embed-unavailable',
    };
  }

  // Apply the floors BEFORE anything is presented as a source, per class (see the constants above).
  const prose = hits.filter((h) => isProse(h.sourceType) && h.score >= MIN_RELEVANCE_PROSE);
  const problems = hits.filter((h) => !isProse(h.sourceType) && h.score >= MIN_RELEVANCE_PROBLEM);
  if (!prose.length) {
    // No prose cleared the bar ⇒ no-match, however many problem rows did. A problem title and its
    // tags cannot answer a question, and treating them as coverage is what let "how do I make
    // sourdough bread?" come back with six confident citations.
    const bestProse = hits.find((h) => isProse(h.sourceType));
    const near = problems.length
      ? ' Some practice problems look superficially close, but a problem title and its tags cannot answer a question.'
      : '';
    const scored = bestProse
      ? `the closest written passage scored ${bestProse.score} against a ${MIN_RELEVANCE_PROSE} relevance floor, so answering from it would be guesswork.`
      : 'no lesson, lab, or resource is indexed to answer from.';
    return {
      answer: `Nothing in your library explains that — ${scored}${near} Try rephrasing in the library's own vocabulary, or add material on this topic.`,
      citations: [], provider: 'none', grounded: false, status: 'no-match',
    };
  }
  // Prose first, with a couple of slots held for problems — and prose takes the lot when no
  // problem clears its floor, so the reservation never costs a citation.
  const picked = problems.slice(0, PROBLEM_SLOTS);
  const relevant = [...prose.slice(0, k - picked.length), ...picked];

  const citations: Citation[] = [];
  for (let i = 0; i < relevant.length; i++) {
    const h = relevant[i];
    const { title, link } = await resolve(h.sourceType, h.sourceId, h.content);
    citations.push({ n: i + 1, sourceType: h.sourceType, sourceId: h.sourceId, title, link, score: h.score });
  }

  // No chat model available → return retrieval only (still useful).
  if (getProvider().id === 'heuristic') {
    return { answer: 'AI synthesis needs a chat model (set AI_PROVIDER=ollama with a small model). Here are the most relevant passages from your library:', citations, provider: 'heuristic', grounded: false, status: 'retrieval-only' };
  }

  const context = relevant.map((h, i) => `[${i + 1}] (${h.sourceType} · ${citations[i].title})\n${h.content}`).join('\n\n');
  const system = 'You are a precise tutor answering ONLY from the provided Praxis library passages. '
    + 'Use ONLY those passages; if they do not contain the answer, say so plainly rather than guessing. '
    + 'Cite every claim with its bracket number, e.g. [1], [2]. Be concise (1–3 short paragraphs). '
    + 'Never invent facts, APIs, commands, or numbers that are not in the passages.';
  const user = `Question: ${q}\n\nLibrary passages:\n${context}`;
  const r = await chatWithFallback([{ role: 'system', content: system }, { role: 'user', content: user }], { maxTokens: 650 });
  if (r.fellBack) return { answer: 'The AI is momentarily unavailable — here are the most relevant library passages instead.', citations, provider: 'heuristic', grounded: false, status: 'retrieval-only' };
  return { answer: r.text, citations, provider: r.provider, grounded: true, status: 'ok' };
}
