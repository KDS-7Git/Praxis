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
import { semanticSearch, queryCoverage } from './embeddings.js';
import { query } from '../db.js';
import { config } from '../config.js';

export interface Citation { n: number; sourceType: string; sourceId: string; title: string; link: string | null; score: number; }

/** Machine-readable outcome. The empty results below are NOT the same event — "nothing in the
 *  library is about this", "nothing is indexed yet", "the embedding backend is down" and "the
 *  database did not answer" used to reach the client as one identical shrug. */
export type AskStatus = 'ok' | 'retrieval-only' | 'too-short' | 'embeddings-disabled' | 'index-empty' | 'embed-unavailable' | 'db-unavailable' | 'no-match';

/**
 * The relevance gate: is this question answerable from the library at all?
 *
 * Nearest-neighbour search always returns SOMETHING, so without a gate an unrelated library answers
 * every question with its least-unrelated rows — a wrong answer wearing citations. The gate has to
 * reject that without rejecting real questions, and getting it wrong in the *other* direction is
 * what produced "the provided library passages do not contain any information about TCP" for a
 * library that contains a lesson called "TCP vs UDP: Handshake and Reliability".
 *
 * ── Cosine alone cannot do this job. ──
 * Measured over the chunked index (10,366 passages), best prose cosine per question:
 *
 *   genuine, worst cases            off-library, best cases
 *   what is cross site scripting  0.641   what is my cat thinking      0.609
 *   what is a race condition      0.691   how do I change a car tyre   0.609
 *   how does DNS resolution work  0.705   recommend a romance novel    0.580
 *
 * Those bands overlap: an off-topic question still lands on *some* passage at 0.58–0.61, because in
 * this space everything is somewhat similar to everything. A floor placed to admit 0.641 also admits
 * three of the nonsense probes.
 *
 * ── What does separate them: whether the library has the words at all. ──
 * "sourdough", "everest", "tyre", "godfather", "pharmacy" do not occur anywhere in 10,366 passages.
 * "OAuth", "CIDR", "SYN" do. Weighting the top cosine by the fraction of the question's content
 * words present in the corpus (see `queryCoverage`) pulls the off-topic band down while leaving the
 * genuine band untouched: genuine-min 0.641, off-library-max 0.609.
 *
 * The floor sits at 0.625 — midway between those, where a small shift in either direction costs
 * nothing. Note that the model reading the passages is a second gate and can see what cosine
 * cannot, so a marginal question is better passed through to it than refused here.
 *
 * A previous iteration mean-centred the vectors before scoring (correcting for this space's
 * anisotropy) and calibrated a floor of 0.28 against those numbers. That is wrong on a chunked
 * index — see the note in embeddings.ts `loadCache` — and the floor here is calibrated against
 * plain cosine. Do not reintroduce one without the other.
 */
const MIN_GATE = 0.625;
/** Problems are indexed as `name + tags` — a handful of words, whose cosine sits in a compressed
 *  high band no matter what you ask. "What is the capital of France" scored 0.703 against a problem
 *  row, higher than a genuine deadlock question. They illustrate an answer; they never evidence one,
 *  so prose must clear the gate on its own before any problem is cited. */
/**
 * Problems are cited on LEXICAL overlap, not cosine — cosine cannot judge them at all.
 *
 * A problem row is indexed as `name + tags`: a handful of words, whose cosine sits in a compressed
 * high band no matter what is asked. Measured against this index, "What is the difference between
 * TCP and UDP?" scores 0.819 against the problem "Count and Say" and 0.809 against "Longest
 * Strictly Increasing Subarray" — higher than the correct TCP lesson's 0.724. Any cosine floor that
 * admits genuinely-illustrative problems also admits those, which is how a networking answer came
 * back citing two unrelated array puzzles as sources.
 *
 * BM25 separates the two populations completely, because a problem is only relevant here when it
 * shares actual vocabulary with the question:
 *
 *   should be citable                             should NOT be citable
 *   "two pointers"      → lex 10.43  cos 0.826    "TCP vs UDP"   → lex 0.55  cos 0.819
 *   "binary search"     → lex 12.24  cos 0.836    "DNS"          → lex 0.00  cos 0.666
 *   "cycle linked list" → lex 14.02  cos 0.730    "OAuth"        → lex 0.00  cos 0.778
 *   "sliding window"    → lex  7.02  cos 0.602    "XSS"          → lex 0.00  cos 0.504
 *
 * The floor is 6.0. The weakest genuinely-illustrative case measured 7.02 ("sliding window") and
 * the strongest spurious one 0.70 ("TCP vs UDP"), so anywhere in between separates them — but the
 * gap is not where the risk lies. A LOW floor lets a single common word carry a citation: at 3.0,
 * "How do I use the two-pointer technique?" cited "LCM of two numbers" and "Multiply two linked
 * lists" (lex 3.83, matching only the word "two"), because `perType` ranks problems by the fused
 * score and those outranked the real two-pointer problems (lex 10.43). 6.0 requires overlap that a
 * stopword-adjacent term cannot supply on its own.
 */
const MIN_PROBLEM_LEX = 6.0;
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

  // Coverage weights the gate: a question naming things the library has never heard of is scaled
  // down, one asking about its own subject matter is not. See MIN_GATE above for the measurements.
  const coverage = await queryCoverage(q);
  const gate = (h: { score: number }) => coverage * h.score;

  const prose = hits.filter((h) => isProse(h.sourceType) && gate(h) >= MIN_GATE);
  const problems = hits.filter((h) => !isProse(h.sourceType) && h.lex >= MIN_PROBLEM_LEX);
  if (!prose.length) {
    // No prose cleared the bar ⇒ no-match, however many problem rows did. A problem title and its
    // tags cannot answer a question, and treating them as coverage is what let "how do I make
    // sourdough bread?" come back with six confident citations.
    const bestProse = hits.find((h) => isProse(h.sourceType));
    const near = problems.length
      ? ' Some practice problems look superficially close, but a problem title and its tags cannot answer a question.'
      : '';
    const unknown = coverage < 1 ? ' Some of the words you used do not appear anywhere in the library.' : '';
    const scored = bestProse
      ? `the closest written passage scored ${Math.round(gate(bestProse) * 1000) / 1000} against a ${MIN_GATE} relevance floor, so answering from it would be guesswork.`
      : 'no lesson, lab, or resource is indexed to answer from.';
    return {
      answer: `Nothing in your library explains that — ${scored}${unknown}${near} Try rephrasing in the library's own vocabulary, or add material on this topic.`,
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
    // Resolve on docId, not sourceId: sourceId now carries a `#chunk` suffix, and `Number('5549#3')`
    // is NaN, which would silently turn every lesson citation into an unlinked content snippet.
    const { title, link } = await resolve(h.sourceType, h.docId, h.content);
    citations.push({ n: i + 1, sourceType: h.sourceType, sourceId: h.docId, title, link, score: h.score });
  }

  // No chat model available → return retrieval only (still useful).
  if (getProvider().id === 'heuristic') {
    return { answer: 'AI synthesis needs a chat model (set AI_PROVIDER=ollama with a small model). Here are the most relevant passages from your library:', citations, provider: 'heuristic', grounded: false, status: 'retrieval-only' };
  }

  const context = relevant.map((h, i) => `[${i + 1}] (${h.sourceType} · ${citations[i].title})\n${h.content}`).join('\n\n');
  // The instruction to refuse has to be narrow. Told broadly to "say so if the passages do not
  // contain the answer", a 7–9B model reaches for that sentence whenever a passage does not restate
  // the question's own wording — which is how a question about TCP versus UDP was answered with
  // "the provided passages do not contain any information about TCP" while a passage two slots down
  // was the handshake explanation. Refusal is for a topic that is genuinely absent, not for one that
  // has to be assembled out of more than one passage.
  const system = 'You are a precise tutor answering from the provided Praxis library passages. '
    + 'Ground every claim in those passages and cite it with its bracket number, e.g. [1], [2]. '
    + 'Answer the question completely and precisely: define the terms, explain the mechanism, and '
    + 'give the concrete details (numbers, field names, commands, complexities) that the passages '
    + 'contain. Synthesise across several passages when the answer spans them, and if the question '
    + 'compares two things, cover both sides. '
    + 'Do not invent facts, APIs, commands, or numbers that are not in the passages. '
    + 'Only say the library does not cover something when NO passage bears on it. Never end with a '
    + 'list of what the passages omit: you are shown a handful of retrieved passages, not the whole '
    + 'library, so absence from them is not absence from it — asserting otherwise tells the reader '
    + 'their own material is missing when it is one search away.';
  const user = `Question: ${q}\n\nLibrary passages:\n${context}`;
  // 1800, not 900. A complete grounded answer to a comparison question ("difference between TCP and
  // UDP") runs past 900 tokens once it covers both sides with concrete details, and the cap does not
  // shorten the answer — it truncates it mid-sentence. Measured at ~20 s for a 9B local model on a
  // six-passage context, comfortably inside the 90 s chat timeout.
  const r = await chatWithFallback([{ role: 'system', content: system }, { role: 'user', content: user }], { maxTokens: 1800 });
  if (r.fellBack) return { answer: 'The AI is momentarily unavailable — here are the most relevant library passages instead.', citations, provider: 'heuristic', grounded: false, status: 'retrieval-only' };
  return { answer: r.text, citations, provider: r.provider, grounded: true, status: 'ok' };
}
