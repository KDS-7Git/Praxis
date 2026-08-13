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
 * ── Cosine alone cannot do it, because this space is anisotropic. ──
 * Everything is somewhat similar to everything: an off-topic question still lands on *some* passage
 * at 0.58–0.67 cosine. So a raw cosine floor high enough to reject "what is my cat thinking" also
 * rejects "what is TLS".
 *
 * ── What separates them: whether the library has the words at all. ──
 * "sourdough", "everest", "godfather", "lasagna" do not occur anywhere in 13,484 passages; "OAuth",
 * "CIDR", "SYN" do. The gate is therefore `queryCoverage(q) * bestProseCosine` — the top semantic
 * match, scaled down when the question names things the corpus has never seen.
 *
 * ── The floor is 0.61, and it is a deliberate asymmetry, not a clean split. ──
 * Measured through this exact pipeline over 55 genuine fundamentals and 14 off-topic questions, the
 * two populations OVERLAP in a narrow band: three off-topic questions land at 0.639–0.662 ("capital
 * of France" 0.662, "cat thinking" 0.646, "train for a marathon" 0.639), which is also where the
 * weakest genuine questions sit (MTU, ICMP, TLS, CIDR and ACID all within 0.664–0.669 of their best
 * prose row). No floor is error-free:
 *
 *   floor   false refusals   false admits
 *   0.55        0/55             4/14
 *   0.61        0/55             3/14
 *   0.64        0/55             2/14
 *   0.65        0/55             1/14
 *   0.675       9/55             0/14
 *
 * Read alone, that table says raise the floor to 0.65 — two fewer false admits for nothing. It is a
 * trap, and MIN_RESOURCE_LEX below is why: what clears 0.65 for MTU, ICMP, TLS, CIDR and ACID is
 * not their lesson, it is a resource blurb titled "What is DNS?" scoring a near-constant 0.664 on
 * ANY question of that shape. Bar those rows from carrying admission — which is correct
 * independently — and the same sweep refuses a genuine question ("What is a VPN?") at every floor
 * above 0.61. 0.61 is the highest floor that refuses nothing once magnet rows can no longer prop
 * admission up.
 *
 * (An earlier, smaller sweep put 0.65 at 5/35 false refusals. That measurement predates per-type
 * retrieval depth and chunking, both of which lifted the genuine band; it is superseded, not
 * contradicted — the conclusion it supported happens to be the same one.)
 *
 * A false ADMIT is cheap here, because the passages then go to a model instructed to say when they
 * do not bear on the question, and it can read what a cosine cannot; the user sees "the library
 * covers caching, not marathon training" with citations they can check. A false REFUSAL is
 * expensive: it asserts the library lacks material it contains, and there is no second chance to
 * correct it. So the floor sits just below the genuine band and the model absorbs the few that
 * slip through — all three that do are answered with a refusal in prose, not a wrong answer.
 *
 * Two calibrations that are WRONG for this index, recorded so they are not reintroduced:
 *   • Mean-centring the vectors first (a real fix for anisotropy) inverts the ranking here, because
 *     lesson chunks are the largest class by far, so the mean IS a lesson chunk and subtracting it
 *     penalises exactly the rows that should win. See embeddings.ts `loadCache`.
 *   • A global top-K depth cut before fusion starves prose entirely: all 200 of the top-200 cosine
 *     slots for "What is a CDN?" were problem rows. See `DEPTH_PER_TYPE` in embeddings.ts.
 */
const MIN_GATE = 0.61;
/**
 * The floor for being READ, once MIN_GATE has already decided the question is answerable.
 *
 * These are different questions and deserve different floors — see the block in `askLibrary` that
 * applies them. Admission is a claim about the library ("we have material on this"); context
 * selection is a retrieval detail ("here is what to read"), and it is bounded by k anyway, so the
 * floor's only job is to keep obvious noise out of the prompt.
 *
 * 0.55 is set by the worst case measured: terse one-content-word questions, where cosine has almost
 * nothing to work with and the right passage lands *below* the chunk that admitted the question.
 *
 *   "What is a VPN?"   admitted at 0.619 (Routing and Forwarding — not about VPNs)
 *                      the real answer, lesson 2310 "## VPNs", at 0.580   ← dropped by MIN_GATE
 *
 * 0.55 recovers it with margin. Lower is tempting and wrong: the off-topic questions that slip past
 * admission ("what is my cat thinking", "capital of France") have prose sitting at 0.46–0.65, so a
 * floor much under 0.55 stops excluding anything at all and just fills the prompt with whatever
 * ranked. Note this floor can only ever ADD passages to a question that was already admitted — it
 * cannot admit one, so it cannot reintroduce the sourdough failure.
 */
const MIN_CONTEXT = 0.55;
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
/**
 * Resources need the same lexical overlap, for the same reason: a resource row is `title + one-line
 * blurb`, which is short text in the same compressed high-cosine band as a problem. It is prose, so
 * nothing stopped it clearing the gate on its own.
 *
 * The failure this fixes was found by sweeping the floor, not by reading answers. Two rows behave
 * as query-SHAPE magnets rather than topic matches, because a resource whose title is itself a
 * question matches every question of that shape at a near-constant cosine, regardless of subject:
 *
 *   resource/103  "Cloudflare: What is DNS?"            cos ≈ 0.664, lex 0.00
 *   resource/43   "Khan Academy — Asymptotic Notation"  cos ≈ 0.640, lex 0.00
 *
 * Over the 69-question calibration set, a lexically-empty resource is in the retrieved set for 64
 * questions and clears MIN_GATE on 45 of them — VLAN, NAT, CDN, MTU, ICMP, TLS, CIDR, ACID. It is
 * never the SOLE row clearing it, so this rule changes no admission at 0.61; what it changes is
 * whether the floor can be RAISED, which is the argument in MIN_GATE above.
 *
 * Its effect on citations is now mostly historical, and worth stating plainly rather than
 * overclaiming: when admission and context shared one floor, magnets took 42 of 348 citation slots
 * ("What is ACID?" returned four of six lexically empty — the DNS blurb, asymptotic notation, the
 * CAP theorem and Eloquent JavaScript). MIN_CONTEXT fixed most of that on its own by admitting
 * enough real passages to crowd them out; it leaves 1 of 348, and this rule takes it to 0.
 *
 * The sharper symptom it removes is inversion: on "What is TLS?" the genuinely correct resource
 * ("The Illustrated TLS 1.3 Connection", lex 8.46) sat at 0.563 while the DNS blurb was cited at
 * 0.664 — the right source below the wrong one, by a margin cosine had no way to see.
 *
 * The split is total, so the floor is not delicate. Across 55 genuine questions every cited
 * resource was either lex 0.00 and off-topic, or lex ≥ 7.03 and correct — OSTEP on deadlock (8.02),
 * CS:APP on virtual memory (13.69), Hermitage on isolation levels (16.56), PortSwigger on SQL
 * injection (9.88). Nothing landed in between, and reusing the problem floor keeps one number to
 * reason about. Lessons and labs are deliberately exempt: they are long-form, cosine on them is
 * meaningful, and requiring word overlap there would break the synonym matching embeddings are for
 * ("What is a semaphore?" correctly cites "Synchronization Patterns & Classic Problems" at lex 0).
 */
const MIN_RESOURCE_LEX = 6.0;
/** Citation slots a problem row may occupy. Problems illustrate an answer; they never carry one. */
const PROBLEM_SLOTS = 2;
const isProse = (t: string) => t !== 'problem';
/** Short-form rows must earn their place lexically; long-form prose is judged on cosine alone. */
const hasWords = (h: { sourceType: string; lex: number }) =>
  h.sourceType !== 'resource' || h.lex >= MIN_RESOURCE_LEX;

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

  // ADMISSION and CONTEXT are two different decisions, and collapsing them into one floor is a bug.
  //
  // Admission asks "can the library answer this at all?" and must be strict — that is MIN_GATE.
  // Context asks "which passages should the model read?" and must NOT be, because the cost of
  // including a marginal passage is a few wasted tokens, while the cost of excluding the right one
  // is an answer written from the wrong material. Sharing one floor charged the second decision the
  // price of the first.
  //
  // Measured: "What is a VPN?" clears MIN_GATE on exactly one chunk — "Routing and Forwarding" at
  // 0.619 — while the passage that actually answers it, lesson 2310's "## VPNs — A VPN uses…", sits
  // at 0.580 and was dropped. The library HAS two VPN/IPsec lessons; the answer was written without
  // either of them. Cosine cannot rank a query whose only content word is "VPN": there is not enough
  // of it to embed. The fix is not a lower floor (0.55 admits "sourdough") but a lower floor for
  // context ONLY, taken after admission has already been decided on the strict one.
  const eligible = hits.filter((h) => isProse(h.sourceType) && hasWords(h));
  const admits = eligible.some((h) => gate(h) >= MIN_GATE);
  const prose = admits ? eligible.filter((h) => gate(h) >= MIN_CONTEXT) : [];
  const problems = hits.filter((h) => !isProse(h.sourceType) && h.lex >= MIN_PROBLEM_LEX);
  if (!prose.length) {
    // No prose cleared the bar ⇒ no-match, however many problem rows did. A problem title and its
    // tags cannot answer a question, and treating them as coverage is what let "how do I make
    // sourdough bread?" come back with six confident citations.
    // Report the closest passage that was ELIGIBLE to be cited. Quoting a lexically-empty resource
    // blurb here would print a score higher than the floor it was supposedly refused by.
    const bestProse = hits.find((h) => isProse(h.sourceType) && hasWords(h));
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
  // shorten the answer — it truncates it mid-sentence. The real answer measures ~1000 tokens, so the
  // cap is headroom rather than a target; what it costs is TIME, ~47 s of generation on a local 9B
  // at 21 tok/s. That is why config.ai.chatTimeoutMs is 240 s and not the 90 s it once was — see the
  // measurements there. Do not "fix" a slow Ask by lowering this: it would truncate the answer.
  const r = await chatWithFallback([{ role: 'system', content: system }, { role: 'user', content: user }], { maxTokens: 1800 });
  if (r.fellBack) return { answer: 'The AI is momentarily unavailable — here are the most relevant library passages instead.', citations, provider: 'heuristic', grounded: false, status: 'retrieval-only' };
  return { answer: r.text, citations, provider: r.provider, grounded: true, status: 'ok' };
}
