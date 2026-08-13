/**
 * Interview mode — an AI mock-interviewer. Stateless (the client holds the transcript, like
 * the mentor follow-up). Picks a weakness-relevant problem at the user's level, conducts a
 * Socratic interview (probe reasoning, small nudges, never the full solution), and scores the
 * candidate on correctness / approach / communication. LLM-preferred, heuristic fallback.
 */
import { chat, generate, getProvider, MODELS, type ChatMessage } from './provider.js';
import { parseJSON } from './generation.js';
import {
  getSuggestions, resolveProblem, customProblem, problemFacts, getOrBuildBrief,
  computeWeaknesses, type ResolvedProblem, type SolutionBrief,
} from './mentor.js';
import { config } from '../config.js';
import { query } from '../db.js';
import { D } from '../dialect.js';
import { levelSpec, preferHard, byHardness, type LevelSpec } from './levels.js';
import { twistProblem, twistedProblemId, generateCompanyProblem, type TwistedProblem } from './twist.js';
import { gfgProblemsByCompany } from './problemsets.js';
import {
  gfgTagFor, companyStyleBrief, companyProfile, companyProblems, companyProbeStyle,
  type CompanyProblem,
} from './companies.js';
import { RICH_ENOUGH } from './company-data.js';
import {
  PHASES, advancePhase, composeTurn, escalateUnclear, fallbackTurn, initialState, isSatisfied,
  leakedTech, maxTurnsFor, mergeProbed, normalizeState, oneQuestion, phaseIndexOf, phaseSpec,
  redactTech, stripPrivate,
  type IvState, type Phase,
} from './interview-phase.js';
import { assessAnswer, noAssessment } from './interview-examiner.js';

interface Msg { role: 'user' | 'assistant'; content: string; }

// Code-mode interviews carry an `exercise` (with `title`); whiteboard carries a `problem` (with
// `name`). Resolve either shape so the interviewer prompt never references "undefined".
const probName = (p: any) => String(p?.name ?? p?.title ?? 'the problem');

/**
 * One interviewer utterance.
 *
 * `provider` is the REAL provider id, not the constant 'ai' this used to report — the UI shows it,
 * so claiming "ai" while actually serving the canned fallback is exactly the kind of silent lie
 * that made "the interview gives wrong hints" so hard to pin down. A blank model reply now throws
 * inside generate() (EmptyResponseError), so this catch finally fires instead of rendering "".
 */
/**
 * `publicText` is what the CANDIDATE can see — the problem name and statement — and it is a
 * separate parameter because the prompt is not it: the standard path's prompt embeds problemFacts,
 * whose official topic tags name the solution ("Dynamic Programming, Trie, Memoization…" for Word
 * Break). Guarding against the prompt let the model open with "a classic dynamic programming
 * challenge" — caught live — because the tag had made the term look already-public. Defaults to ''
 * (nothing unlocked), so a call site that forgets is strict rather than leaky.
 */
async function interviewerSay(sys: string, user: string, fallback: string, publicText = ''): Promise<{ text: string; provider: string }> {
  const said = await interviewerTurnChat([{ role: 'user', content: user }], sys, fallback);
  // Openings name techniques out of the model's own knowledge ("a classic two-pointer warm-up…"),
  // before the candidate has said a word. Anything beyond the candidate-visible text is the model
  // editorialising, and it is redacted the same way a mid-round leak is. The fallback opening is
  // always clean by construction.
  const leaks = leakedTech(said.text, publicText);
  if (leaks.length) {
    console.warn(`[interview] opening named ${leaks.join(', ')} unprompted — redacted`);
    return { text: redactTech(said.text, leaks) || fallback, provider: said.provider };
  }
  return said;
}

/**
 * One interviewer utterance from a REAL multi-turn conversation.
 *
 * The transcript used to be flattened into a single user message ("[Interview so far] …"), which
 * left the model with no structural record of what IT had already said. A 7B local model handed
 * that blob reliably re-asked its previous question almost verbatim — the "it repeats itself /
 * ignores my answer" bug. Passing genuine alternating user/assistant messages is what makes the
 * model treat its own prior questions as already asked.
 */
async function interviewerTurnChat(
  msgs: ChatMessage[], sys: string, fallback: string,
  opts: { maxTokens?: number; temperature?: number; json?: boolean } = {},
): Promise<{ text: string; provider: string }> {
  const id = getProvider().id;
  if (id === 'heuristic') return { text: fallback, provider: 'heuristic' };
  try {
    const text = String(await chat([{ role: 'system', content: sys }, ...msgs], {
      // 320, not 220: the speaking turn now returns {"ack","question"} and two JSON fields do not
      // fit in 220. A truncated JSON reply is not a harmless degradation — on Ollama it lands in the
      // reasoning-trace salvage path, which returns the model's *thinking* as the interviewer's line
      // under the real provider id, so it looks like a genuine turn and is replayed forever.
      maxTokens: opts.maxTokens ?? 320,
      // Back down from 0.7. That was raised to fight repetition, but temperature only varies
      // WORDING — which is how the repeat slipped past the already-asked list in the first place
      // (fresh phrasing, same question). Repetition is the topic ledger's job now.
      temperature: opts.temperature ?? 0.5,
      json: opts.json,
      model: MODELS.chat, timeoutMs: config.ai.chatTimeoutMs,
    })).trim();
    return text ? { text, provider: id } : { text: fallback, provider: 'heuristic' };
  } catch (e) {
    // Falling back is correct and `provider: 'heuristic'` already tells the UI the truth — but the
    // REASON belongs in the log. Swallowing it made a chat timeout, an EmptyResponseError from a
    // reasoning model, and a provider that is simply down all look like one identical canned reply,
    // with nothing anywhere to say which. The interview still degrades rather than failing.
    console.warn(`[interview] "${id}" turn fell back to the canned interviewer:`,
      e instanceof Error ? e.message : e);
    return { text: fallback, provider: 'heuristic' };
  }
}

/**
 * Resolve whatever the client posted back into REAL problem facts, server-side.
 *
 * The turn/evaluate endpoints take `problem` from the request body, and the interviewer prompt used
 * only its *title*. So the model was interviewing on a name — inventing the statement, the
 * constraints and therefore the "right" answer, which is why its hints and its review did not match
 * the actual problem. Everything the interviewer says is now grounded in the same resolved
 * statement + private brief the mentor uses.
 */
async function groundProblem(p: any): Promise<{ platform: string; problem: ResolvedProblem; isCustom: boolean; extension?: string }> {
  // A twisted problem exists nowhere upstream — the statement the client holds IS the problem.
  // It must be checked BEFORE the slug and platform branches, both of which would try to
  // re-resolve it and hand back the original the twist was derived from.
  if (p?.platform === 'twist') {
    const text = String(p?.statement ?? '').trim();
    if (text) {
      return {
        platform: 'twist', isCustom: true,
        // The twist's verbal follow-up survives the rebuild. groundProblem reconstructs the problem
        // field-by-field, which is why `extension` — generated at start, documented as the
        // interviewer's mid-round escalation, advertised in the UI — reached no prompt at all.
        extension: String(p?.extension ?? '').trim() || undefined,
        problem: {
          problemId: String(p?.id ?? 'twist'), name: probName(p), rating: null,
          tags: [], difficulty: p?.difficulty ?? null, statement: text.slice(0, 4000),
        },
      };
    }
  }
  const slug = typeof p?.slug === 'string' ? p.slug.trim() : '';
  if (slug) {
    const ex = await query<{ slug: string; title: string; prompt: string }>(
      'select slug, title, prompt from code_exercises where slug=$1', [slug]).catch(() => ({ rows: [] as any[] }));
    const e = ex.rows[0];
    if (e) {
      return {
        platform: 'exercise', isCustom: true,
        problem: { problemId: e.slug, name: e.title, rating: null, tags: [], difficulty: null, statement: String(e.prompt ?? '').slice(0, 4000) },
      };
    }
  }
  const platform = typeof p?.platform === 'string' && p.platform.trim() ? p.platform.trim() : '';
  const pid = String(p?.id ?? p?.problemId ?? '').trim();
  if (platform && pid) {
    const problem = await resolveProblem(platform, pid).catch(() => null);
    if (problem) {
      // Keep any tags the client already had if resolution came back bare.
      const tags = problem.tags.length ? problem.tags : (Array.isArray(p?.tags) ? p.tags.map(String) : []);
      // Same for the statement. startInterview resolved it with `needStatement` and shipped it to
      // the client; this call has no such flag, so a cached problem resolves to metadata only. The
      // candidate is reading that text on screen — dropping it here is how the interviewer ends up
      // discussing a problem it cannot see.
      const statement = problem.statement ?? (String(p?.statement ?? '').trim() || null);
      return { platform, isCustom: false, problem: { ...problem, tags, statement, name: problem.name ?? probName(p) } };
    }
  }
  const text = String(p?.statement ?? p?.prompt ?? '').trim();
  if (text) return { platform: 'custom', isCustom: true, problem: customProblem(text) };
  // Nothing usable — a name only. Say so honestly rather than letting the brief invent a problem.
  return {
    platform: platform || 'custom', isCustom: false,
    problem: { problemId: pid || probName(p), name: probName(p), rating: p?.rating ?? null,
      tags: Array.isArray(p?.tags) ? p.tags.map(String) : [], difficulty: p?.difficulty ?? null, statement: null },
  };
}

/**
 * What the SPEAKING interviewer may see. Deliberately withholds `optimal` — the full algorithm and
 * its complexity — at every turn. An interviewer never legitimately reveals it, and the mentor path
 * taught us that a 7–9B model hands over whatever is in its context the moment someone says
 * "I'm stuck", no matter how the system prompt is worded. Correctness judgement is not lost by this:
 * it moved to `assessAnswer`, a call that sees `optimal` and never speaks (interview-examiner.ts).
 *
 * `pitfalls` is now phase-gated, and that is a bug fix rather than a tidy-up. It is defined as
 * "common WRONG approaches / edge cases", so during the approach discussion it was the only
 * concrete material in the speaker's context — and an interviewer told to probe, holding nothing but
 * a list of edge cases, probes edge cases. That is the mechanical origin of the "it keeps asking
 * about k > n" loop. Edge cases belong to the phases where edge cases are the point.
 */
function interviewerBrief(brief: SolutionBrief, phase: Phase, extension?: string): string {
  // `understood` is a hardcoded literal in normalizeBrief, not a measurement, so it cannot gate
  // this: an empty brief arrives flagged `understood: true` and used to render the header
  // "PRIVATE GROUND TRUTH" above the single line "- What it really asks: " with nothing after the
  // colon — maximum asserted confidence over zero content. Gate on actual content instead.
  if (!brief.restatement.trim() && !brief.optimal.trim()) {
    return 'You could NOT reliably derive this problem. Judge only what the candidate actually says and writes, ask them to justify their claims, and do NOT assert that an approach is right or wrong on a guess.\n';
  }
  const edgePhase = phase === 'complexity' || phase === 'dryrun';
  const parts = [
    `- What it really asks: ${brief.restatement}`,
    brief.keyInsight ? `- The unlocking idea (NEVER state it; only steer toward it): ${brief.keyInsight}` : '',
    edgePhase && brief.pitfalls ? `- Wrong/suboptimal paths and missed edge cases to watch for: ${brief.pitfalls}` : '',
    // The L5 twist's follow-up was generated, documented as "the interviewer's follow-up to raise
    // verbally", advertised in the UI — and read by nobody. It reaches a prompt now, gated so it
    // cannot leak into the statement before the candidate has committed to an approach.
    extension && !edgePhase && phase !== 'clarify' && phase !== 'approach'
      ? `- A FOLLOW-UP you may raise once their approach is committed (never before, never as part of the statement): ${extension}` : '',
    extension && edgePhase
      ? `- A FOLLOW-UP you may raise now that their approach is committed: ${extension}` : '',
  ].filter(Boolean);
  return 'PRIVATE GROUND TRUTH — never quoted, never revealed, used only to stay correct:\n' + parts.join('\n') + '\n';
}
const OPENING_SYS = 'You are a friendly but rigorous technical interviewer running a live coding interview. Present the problem in 2-3 sentences and ask the candidate to describe their approach BEFORE coding (brute force first, then optimization). CRITICAL: never reveal or hint at the solution/algorithm/code — just set up the problem and hand it to them.';

/** Last few problems served per user, so back-to-back interviews vary. In-process + durable.
 *  Keys are exercise slugs for coding rounds and `platform:id` for whiteboard rounds — distinct
 *  namespaces sharing one table, so neither can shadow the other. */
const recentBySlug = new Map<number, string[]>();

/** Record a served problem. Fire-and-forget on the DB half: an interview must never fail because
 *  the anti-repeat bookkeeping did. Old rows are trimmed so the table cannot grow without bound. */
function rememberKey(userId: number, key: string) {
  const list = [key, ...(recentBySlug.get(userId) ?? []).filter((s) => s !== key)].slice(0, 12);
  recentBySlug.set(userId, list);
  // Evict some OTHER user's entry when the map gets large. `keys().next()` can be this very user
  // (insertion order survives `set` on an existing key), which would drop what we just recorded.
  if (recentBySlug.size > 200) {
    for (const k of recentBySlug.keys()) { if (k !== userId) { recentBySlug.delete(k); break; } }
  }
  void (async () => {
    try {
      await query('insert into interview_seen (user_id, slug) values ($1,$2)', [userId, key]);
      await query(
        `delete from interview_seen where user_id=$1 and id not in
           (select id from (select id from interview_seen where user_id=$1 order by seen_at desc limit 40) keep)`,
        [userId],
      );
    } catch { /* best-effort: the in-process list still covers the common case */ }
  })();
}
const rememberSlug = rememberKey;
const rememberProblem = rememberKey;

/** Everything this user has been interviewed on lately: in-process list ∪ durable table. */
async function recentlySeen(userId: number): Promise<Set<string>> {
  const seen = new Set(recentBySlug.get(userId) ?? []);
  const r = await query<{ slug: string }>(
    `select slug from interview_seen where user_id=$1 order by seen_at desc limit 40`, [userId],
  ).catch(() => ({ rows: [] as { slug: string }[] }));
  for (const row of r.rows) seen.add(row.slug);
  return seen;
}

/**
 * Difficulty band to interview at.
 *
 * `code_exercises.difficulty` is one of beginner / intermediate / advanced. An explicit interview
 * LEVEL wins outright: the whole point of asking for L5 is to be given a hard problem, and deriving
 * the band from solve-count alone is what pinned every new account to beginner exercises — which is
 * why interviews kept serving FizzBuzz. With no level given, fall back to the learner's history.
 */
async function targetBand(userId: number, spec?: LevelSpec): Promise<string[]> {
  if (spec) return spec.bands;
  const r = await query<{ n: number }>(
    `select count(distinct concat(platform,':',problem_id)) as n from submissions where user_id=$1 and verdict='OK'`,
    [userId]).catch(() => ({ rows: [] as { n: number }[] }));
  const solved = Number(r.rows[0]?.n ?? 0);
  if (solved < 50) return ['beginner', 'intermediate'];
  if (solved < 300) return ['intermediate', 'beginner', 'advanced'];
  return ['advanced', 'intermediate'];
}

/**
 * Pick a code exercise that is actually worth interviewing on: matched to the learner's weakest
 * topics and to their level, preferring one they have not just been interviewed on.
 *
 * This used to be `order by rand() limit 1` — a uniform draw over all 32 exercises — while the
 * module docstring claimed "a weakness-relevant problem at the user's level". Exercises carry no
 * tag column, so the topic match is a text match of weak-tag words against title/prompt; when
 * nothing matches it degrades to level-appropriate, then to random. Every step is a real narrowing
 * rather than a promise the code did not keep.
 *
 * Across all three steps an UNSEEN exercise beats a recently-served one, even when the seen row
 * came from a better-matched strategy — a sharper topic match is not worth handing the candidate
 * the same interview twice.
 */
async function pickExercise(userId: number, spec?: LevelSpec) {
  type Row = { slug: string; title: string; prompt: string; language: string; starter: string; tests: any; num_tests: number; difficulty: string | null };
  const cols = `slug, title, prompt, language, starter, difficulty, tests, ${D.jsonLen('tests')} as num_tests`;
  const bands = await targetBand(userId, spec);
  const weak = await computeWeaknesses(userId).catch(() => [] as { tag: string; label: string; score: number }[]);
  // Recently served slugs, so "start another interview" is not the same problem again. Interviews
  // are stateless by design (the client holds the transcript and nothing is persisted), so this is
  // an in-process memory — it resets on restart, which is the honest limit of what is available
  // here. Cheap, and it fixes the common case: two interviews in a row in one sitting.
  // In-process memory PLUS a durable one. The in-process list alone reset on every restart, and
  // the candidate queries below had no ORDER BY — so the DB returned rows in the same physical
  // order and `[0]` handed back the identical exercise every session. That is the "interview always
  // gives the same question" bug. `interview_seen` makes recency survive a restart.
  const recent = await recentlySeen(userId);

  // A strategy only "wins" if it offers something UNSEEN. Falling back to already-seen rows inside
  // the first strategy is what made a weak topic that matches a single exercise repeat forever: the
  // narrowest query won every time and handed back the one row it had. Seen rows are kept aside and
  // only used if no strategy anywhere turns up something fresh.
  const fresh = (rows: Row[]) => rows.filter((r) => !recent.has(r.slug));
  const rand = (rows: Row[]) => rows[Math.floor(Math.random() * rows.length)];
  const seenFallback: { row: Row; why: string }[] = [];

  // 1) weakest topic whose words appear in an exercise at the right level
  for (const w of weak.slice(0, 6)) {
    const words = String(w.label || w.tag).split(/[^a-z0-9]+/i).filter((t) => t.length > 3);
    if (!words.length) continue;
    const like = words.map((_, i) => `(lower(title) like $${i + 2} or lower(prompt) like $${i + 2})`).join(' or ');
    const r = await query<Row>(
      `select ${cols} from code_exercises where difficulty=$1 and (${like}) order by ${D.rand} limit 25`,
      [bands[0], ...words.map((t) => `%${t.toLowerCase()}%`)],
    ).catch(() => ({ rows: [] as Row[] }));
    const why = `weak topic "${w.label || w.tag}" at ${bands[0]} level`;
    const f = fresh(r.rows);
    if (f.length) return { row: rand(f), why };
    if (r.rows.length) seenFallback.push({ row: rand(r.rows), why });
  }
  // 2) right level, any topic
  for (const band of bands) {
    const r = await query<Row>(`select ${cols} from code_exercises where difficulty=$1 order by ${D.rand} limit 50`, [band])
      .catch(() => ({ rows: [] as Row[] }));
    const f = fresh(r.rows);
    if (f.length) return { row: rand(f), why: `${band} level` };
    if (r.rows.length) seenFallback.push({ row: rand(r.rows), why: `${band} level` });
  }
  // 3) anything seeded, still preferring unseen
  const r = await query<Row>(`select ${cols} from code_exercises order by ${D.rand} limit 50`)
    .catch(() => ({ rows: [] as Row[] }));
  const f = fresh(r.rows);
  if (f.length) return { row: rand(f), why: 'any available exercise' };
  // Everything has been seen recently. Repeat the most level-appropriate one rather than nothing.
  if (seenFallback.length) return seenFallback[0];
  return r.rows.length ? { row: rand(r.rows), why: 'any available exercise' } : null;
}

/**
 * Merge a twist (or the absence of one) into the problem object the client will hold.
 *
 * A twisted problem is a DIFFERENT problem from its original, and must not inherit its identity:
 *   • no `slug` — groundProblem() re-reads code_exercises by slug and would discard the rewrite,
 *   • a derived `id` — briefCacheKey() is `platform:problemId`, so sharing an id would hand the
 *     interviewer the ORIGINAL's cached solution brief and steer it toward the wrong answer,
 *   • `platform: 'twist'` — nothing to re-resolve against, so the statement we ship is the one
 *     that survives every later turn.
 * `extension` rides along for the interviewer to raise verbally; it is never shown as statement text.
 */
function whiteboardProblem(tw: TwistedProblem | null, original: Record<string, any>, level: number, spec?: LevelSpec) {
  if (!tw) {
    return {
      problem: original,
      meta: {
        twisted: false,
        // Say so when a variant was WANTED but could not be produced (heuristic provider, model
        // down, or three unusable generations). Serving the textbook problem while the UI implies
        // a level-5 variant would misrepresent what the candidate is being tested on — and it is
        // the difference the candidate most needs to know, since a memorised answer may now work.
        twistNote: spec && spec.twist
          ? 'Could not generate a rewritten variant for this level, so this is the original problem. A real AI provider (AI_PROVIDER=ollama or anthropic) is needed for level-scaled variants.'
          : '',
      },
    };
  }
  const baseId = String(original.id ?? original.slug ?? original.name ?? 'problem');
  return {
    problem: {
      platform: 'twist',
      id: twistedProblemId(baseId, level, tw.statement),
      name: tw.name,
      statement: tw.statement,
      tags: [], rating: null, difficulty: original.difficulty ?? null, url: '',
      // The interviewer's follow-up, deliberately NOT part of the statement the candidate reads.
      extension: tw.extension,
    },
    meta: { twisted: true, twistNote: tw.changed, basedOn: tw.basedOn },
  };
}

/** mode: 'code' = judgeable exercise (run/submit/tests); 'whiteboard' = external problem, notes only.
 *
 *  `level` (1–5) raises BOTH the difficulty of the problem chosen and how far it is rewritten.
 *  Judged coding rounds are never rewritten — their hidden tests belong to the original statement,
 *  so a twisted prompt would fail correct code. There the level still selects a harder exercise,
 *  and the interviewer does the twisting verbally. */
/**
 * Choose which of a company's problems to ask at this level.
 *
 * Difficulty is a hard filter, not a preference: `spec.lcDifficulty` is the level's whole point, so
 * an L5 round draws from HARD and an L1 round from EASY. Only when a company has nothing in any of
 * the level's bands does it fall back to the full pool — a slightly-off-level company problem still
 * beats abandoning the company target.
 *
 * Within a band the draw is weighted rather than deterministic. Ranking alone would serve the same
 * problem every round; uniform random would ignore everything the recency data bought us. Weighting
 * by recency (dominant) and frequency (tiebreak) means the same company gives a different — but
 * still plausible — problem each time.
 *
 * Acceptance rate is NOT used: the source column is corrupt (0.0057 for Two Sum), so `preferHard`
 * cannot be applied to this pool the way it is to GfG's.
 */
export function pickCompanyProblem(pool: CompanyProblem[], spec: LevelSpec): CompanyProblem | null {
  if (!pool.length) return null;
  const bands = spec.lcDifficulty.map((d) => d.toLowerCase());
  let tier: CompanyProblem[] = [];
  for (const band of bands) {
    tier = pool.filter((p) => p.difficulty === band);
    if (tier.length) break;
  }
  if (!tier.length) tier = pool;

  // recency 1 (last 30 days) is worth far more than recency 4 (over six months ago).
  const weight = (p: CompanyProblem) => (5 - p.recency) * 25 + p.frequency;
  const total = tier.reduce((n, p) => n + weight(p), 0);
  let r = Math.random() * total;
  for (const p of tier) {
    r -= weight(p);
    if (r <= 0) return p;
  }
  return tier[tier.length - 1];
}

/** How the pick is explained to the candidate. Vague provenance is what makes a company round feel
 *  fake, so this says which company, how recently they asked it, and out of how many. */
function whyThisProblem(company: string, p: CompanyProblem, poolSize: number): string {
  const when = p.recency === 1 ? 'asked in the last 30 days'
    : p.recency === 2 ? 'asked within three months'
    : p.recency === 3 ? 'asked within six months'
    : 'from their older question set';
  return `tagged as a ${company} problem · ${when} · 1 of ${poolSize} we hold for them`;
}

/**
 * A round targeted at one company.
 *
 * Three sources, tried in order of how well grounded the result is:
 *   1. LeetCode company tags — the broadest by far (440 of 509 companies) and the only source that
 *      knows how RECENTLY a company asked something. The statement is fetched first-party from
 *      LeetCode at this point; only the tag metadata is held locally.
 *   2. GfG company tags — narrower but first-party end to end, and stronger on Indian employers.
 *   3. A problem generated in the company's house style.
 *
 * Returns null only when all three fail, so the caller can fall back to a normal interview and say
 * so — a company interview that quietly serves an unrelated problem is worse than none.
 */
async function companyRound(userId: number, company: string, spec: LevelSpec) {
  const seen = await recentlySeen(userId);

  // ── 1. LeetCode-tagged ────────────────────────────────────────────────────
  const lcAll = companyProblems(company);
  const lcPool = lcAll.filter((p) => !seen.has(`leetcode:${p.slug}`));
  if (lcPool.length) {
    const pick = pickCompanyProblem(lcPool, spec);
    // A slug we hold but LeetCode will not serve (renamed, or gone premium) must not sink the round:
    // fall through to GfG and then to generation rather than failing the company target.
    const got = pick ? await resolveProblem('leetcode', pick.slug, { needStatement: true }).catch(() => null) : null;
    const stmt = (got?.statement ?? '').trim();
    if (pick && stmt) {
      const tags = got?.tags?.length ? got.tags : pick.topics;
      const tw = await twistProblem({ name: pick.title, statement: stmt, tags, spec });
      const shown = whiteboardProblem(tw, {
        platform: 'leetcode', id: pick.slug, name: pick.title, statement: stmt,
        tags, rating: null, difficulty: got?.difficulty ?? pick.difficulty,
        url: `https://leetcode.com/problems/${pick.slug}/`,
      }, spec.level, spec);
      rememberProblem(userId, `leetcode:${pick.slug}`);
      const opening = await interviewerSay(OPENING_SYS,
        `A live WHITEBOARD round for a ${company} interview at level ${spec.level} (${spec.label}).\n`
        + `Problem: ${shown.problem.name}\nStatement:\n${String(shown.problem.statement ?? '').slice(0, 2500)}`,
        `Welcome — this is a ${company}-style round. Read "${shown.problem.name}" on your right, then restate it to me and walk me through your approach before writing anything.`,
        `${shown.problem.name}\n${shown.problem.statement ?? ''}`);
      return {
        mode: 'whiteboard' as const,
        problem: shown.problem,
        company,
        companySource: 'tagged' as const,
        selectedBecause: whyThisProblem(company, pick, lcAll.length),
        level: spec.level,
        ...shown.meta,
        opening,
      };
    }
  }

  // ── 2. GfG-tagged ─────────────────────────────────────────────────────────
  const tag = gfgTagFor(company);
  const rows = await gfgProblemsByCompany(tag, 3).catch(() => [] as any[]);
  const unseen = rows.filter((p) => !seen.has(`gfg:${p.id}`));
  // GfG is thin for most companies: of 509, only ~31 have 20+ tagged problems and ~53 have between
  // 1 and 19. A thin company runs dry after a round or two, and the old code then fell back to
  // `rows` — re-serving a problem the candidate had just sat, in a mode whose whole promise is a
  // fresh company-relevant question. When a thin company has nothing unseen left and we know its
  // house style, writing a new problem in that style is the better answer.
  const dry = !unseen.length && rows.length < RICH_ENOUGH && !!companyProfile(company);

  if (rows.length && !dry) {
    // Level drives which of this company's problems gets asked: the acceptance ceiling picks out
    // the ones their candidates actually fail, which is what a senior round should reach for.
    const pool = preferHard(unseen.length ? unseen : rows, spec);
    const ranked = byHardness(pool);
    const drawFrom = spec.level >= 4 ? ranked.slice(0, Math.max(1, Math.ceil(ranked.length / 3))) : pool;
    const pick = drawFrom[Math.floor(Math.random() * drawFrom.length)];
    if (pick) {
      const got = await resolveProblem('gfg', String(pick.id), { needStatement: true }).catch(() => null);
      const stmt = (got?.statement ?? '').trim();
      if (stmt) {
        const tw = await twistProblem({ name: pick.name, statement: stmt, tags: pick.tags ?? [], spec });
        const shown = whiteboardProblem(tw, {
          platform: 'gfg', id: pick.id, name: pick.name, statement: stmt,
          tags: pick.tags ?? [], rating: null, difficulty: pick.difficulty ?? null, url: pick.url,
        }, spec.level, spec);
        rememberProblem(userId, `gfg:${pick.id}`);
        const opening = await interviewerSay(OPENING_SYS,
          `A live WHITEBOARD round for a ${company} interview at level ${spec.level} (${spec.label}).\n`
          + `Problem: ${shown.problem.name}\nStatement:\n${String(shown.problem.statement ?? '').slice(0, 2500)}`,
          `Welcome — this is a ${company}-style round. Read "${shown.problem.name}" on your right, then restate it to me and walk me through your approach before writing anything.`,
          `${shown.problem.name}\n${shown.problem.statement ?? ''}`);
        return {
          mode: 'whiteboard' as const,
          problem: shown.problem,
          company,
          companySource: 'tagged' as const,
          selectedBecause: `tagged as a ${company} problem${rows.length ? ` · 1 of ${rows.length} tagged` : ''}${pick.acceptance != null ? ` · ${pick.acceptance}% acceptance` : ''}`,
          level: spec.level,
          ...shown.meta,
          opening,
        };
      }
    }
  }

  // ── 3. generated in their house style ─────────────────────────────────────
  // Nothing tagged anywhere (or both sources are down) → write one, if we know how they interview.
  const brief = companyStyleBrief(company);
  const gen = brief ? await generateCompanyProblem({ company, styleBrief: brief, spec }) : null;
  if (gen) {
    const shown = whiteboardProblem(gen, { id: `company-${company}`, name: gen.name, difficulty: null }, spec.level);
    const opening = await interviewerSay(OPENING_SYS,
      `A live WHITEBOARD round for a ${company} interview at level ${spec.level} (${spec.label}).\n`
      + `Problem: ${gen.name}\nStatement:\n${gen.statement.slice(0, 2500)}`,
      `Welcome — this is a ${company}-style round. Read "${gen.name}" on your right, then restate it to me and walk me through your approach before writing anything.`,
      `${gen.name}\n${gen.statement}`);
    return {
      mode: 'whiteboard' as const,
      problem: shown.problem,
      company,
      companySource: 'generated' as const,
      selectedBecause: `written in ${company}'s interview style (no tagged problem was available)`,
      level: spec.level,
      ...shown.meta,
      opening,
    };
  }
  return null;
}

export async function startInterview(
  userId: number, platform?: string, mode: 'code' | 'whiteboard' | 'auto' = 'auto', level?: number,
  company?: string,
) {
  const spec = levelSpec(level);
  const resolved = mode === 'code' || mode === 'whiteboard' ? mode : (Math.random() < 0.5 ? 'code' : 'whiteboard');

  // A company target governs the whole round: it is a whiteboard interview drawn from that
  // company's tagged problems, or — when nothing is tagged for them — an original problem written
  // in their house style. Coding rounds cannot honour it (the judged exercise pool carries no
  // company tags), so asking for a company implies a whiteboard round.
  const co = String(company ?? '').trim();
  if (co) {
    const built = await companyRound(userId, co, spec);
    if (built) return built;
    // Fall through to the normal path only after saying why, so the UI never implies a company
    // interview it could not actually source.
  }

  if (resolved === 'code') {
    const picked = await pickExercise(userId, spec);
    if (picked) {
      const e = picked.row;
      const tests: { stdin?: string; expected: string }[] = Array.isArray(e.tests) ? e.tests : (typeof e.tests === 'string' ? JSON.parse(e.tests || '[]') : (e.tests ?? []));
      const samples = tests.slice(0, 2).map((t) => ({ input: t.stdin ?? '', output: t.expected ?? '' }));
      rememberSlug(userId, e.slug);
      // The opening must present the REAL problem, so it gets the actual prompt — not just the
      // title it used to receive, which left the model to invent what the exercise was asking.
      const opening = await interviewerSay(OPENING_SYS,
        `A live CODING round at interview level ${spec.level} (${spec.label}). The candidate will implement + test it in a code playground (${e.language}).\n`
        + `Problem: ${e.title}\nStatement:\n${String(e.prompt ?? '').slice(0, 2000)}`,
        `This is a coding round — you'll implement and run "${e.title}" in the playground on the right (Run against samples, then Submit to the hidden tests). But first: talk me through your approach — brute force, then how you'd optimize — before you write any code.`,
        `${e.title}\n${e.prompt ?? ''}`);
      return {
        mode: 'code' as const,
        exercise: { slug: e.slug, title: e.title, prompt: e.prompt, language: e.language, starter: e.starter, difficulty: e.difficulty, num_tests: Number(e.num_tests) || tests.length, samples },
        // Why this problem — the UI can show it, and it makes the selection auditable instead of
        // an unexplained draw.
        selectedBecause: picked.why,
        level: spec.level,
        // Judged rounds are deliberately untwisted; say so rather than letting the UI imply a
        // variant the candidate is not actually being given.
        twisted: false,
        twistNote: spec.twist
          ? 'Coding rounds are judged against fixed hidden tests, so the statement is the original. Your interviewer will push on the variations verbally.'
          : '',
        opening,
      };
    }
    // no exercises seeded → fall back to whiteboard
  }

  // `platform` undefined → getSuggestions draws from the user's own connected platforms.
  const s = await getSuggestions(userId, platform, 24).catch(() => ({ suggestions: [] as any[] }));
  // Draw from the whole shortlist, not `[0]`. Taking the first suggestion every time made the
  // whiteboard round as repetitive as the coding round was — same weakness profile in, same
  // problem out, session after session. Skip what this user was recently interviewed on.
  const cands: any[] = (s.suggestions || []).filter(Boolean);
  const seenIds = await recentlySeen(userId);
  const key = (p: any) => `${p.platform}:${p.id}`;
  const fresh = cands.filter((p) => !seenIds.has(key(p)));
  // Level first, recency second: at L5 a genuinely hard problem the user saw last week beats an
  // easy unseen one. `preferHard` keeps the acceptance ceiling advisory so this cannot empty out.
  const poolWb = preferHard(fresh.length ? fresh : cands, spec);
  // Among the level-appropriate set, weight toward the least-solved third — that is where the
  // problems whose obvious approach fails actually live.
  const ranked = byHardness(poolWb);
  const hardSlice = ranked.slice(0, Math.max(1, Math.ceil(ranked.length / 3)));
  const drawFrom = spec.level >= 4 && hardSlice.length ? hardSlice : poolWb;
  const prob = drawFrom.length
    ? drawFrom[Math.floor(Math.random() * drawFrom.length)]
    : { platform: platform ?? 'leetcode', id: '', name: 'Two Sum', url: 'https://leetcode.com/problems/two-sum/', rating: null, difficulty: 'easy', tags: ['array', 'hash-table'] };
  // Resolve the real statement/tags before the interviewer speaks. Presenting a problem "in 2-3
  // sentences" from a bare title is invention, and whatever it invents becomes the premise the rest
  // of the interview — hints and final review included — is built on.
  // `needStatement` because this text is also what the candidate READS: the pane shows it, so a
  // cached-metadata-only resolve would leave them with a link and nothing to solve.
  const ground = prob.id
    ? await resolveProblem(prob.platform, String(prob.id), { needStatement: true }).catch(() => null)
    : null;
  const statement = (ground?.statement ?? '').trim();

  // No statement means no question in the room — only an "Open problem ↗" link, which is exactly
  // what used to throw the candidate out of full-screen mid-interview. Rather than ship that,
  // fall back to a seeded exercise: it always carries its own prompt, so the question is always
  // readable in-pane. Same whiteboard round, just a problem we can actually show.
  if (!statement) {
    const picked = await pickExercise(userId, spec);
    if (picked) {
      const e = picked.row;
      rememberSlug(userId, e.slug);
      const tw = await twistProblem({ name: e.title, statement: String(e.prompt ?? ''), spec });
      const shown = whiteboardProblem(tw, {
        // No slug when twisted: groundProblem() re-reads code_exercises by slug and would throw
        // the rewritten statement away on the very next turn.
        slug: e.slug, platform: 'exercise', id: e.slug, name: e.title,
        statement: String(e.prompt ?? ''), tags: [], rating: null,
        difficulty: e.difficulty ?? null, url: '',
      }, spec.level, spec);
      const opening = await interviewerSay(OPENING_SYS,
        `A live WHITEBOARD round at interview level ${spec.level} (${spec.label}) — no code execution; the candidate explains and sketches.\n`
        + `Problem: ${shown.problem.name}\nStatement:\n${String(shown.problem.statement ?? '').slice(0, 2000)}`,
        `Let's begin with "${shown.problem.name}" — the statement is on your right. Before any code: restate the problem back to me, then walk me through a brute force and how you'd improve on it.`,
        `${shown.problem.name}\n${shown.problem.statement ?? ''}`);
      return {
        mode: 'whiteboard' as const,
        problem: shown.problem,
        selectedBecause: picked.why,
        level: spec.level,
        ...shown.meta,
        opening,
      };
    }
  }

  // Twist the real platform problem before the interviewer ever speaks, so the opening presents
  // the VARIANT rather than the textbook problem the candidate may already have memorised.
  const tw = statement
    ? await twistProblem({ name: prob.name, statement, tags: prob.tags ?? [], spec })
    : null;
  const shown = whiteboardProblem(tw, {
    ...prob,
    statement,
    tags: ground && ground.tags.length ? ground.tags : (prob.tags ?? []),
    difficulty: ground?.difficulty ?? prob.difficulty ?? null,
  }, spec.level, spec);
  const shownName = String(shown.problem.name ?? prob.name);
  const shownStatement = String(shown.problem.statement ?? '').trim();

  const facts = shown.meta.twisted
    // A twisted problem has no upstream record — the rewritten text IS the ground truth, and
    // pointing the interviewer at the original would ground it on a problem nobody is solving.
    ? `Problem: ${shownName} (an original variant written for this interview).\nStatement:\n${shownStatement.slice(0, 3000)}\n`
    : ground
      ? problemFacts({ ...ground, name: ground.name ?? prob.name, tags: ground.tags.length ? ground.tags : (prob.tags ?? []) }, false)
      : `Problem: ${prob.name}${prob.rating ? ` (rating ${prob.rating})` : ''}${prob.tags && prob.tags.length ? ` [tags: ${prob.tags.join(', ')}]` : ''}.\n`
        + 'You do NOT have the statement. Ask the candidate to read the problem and restate it to you; do not describe it yourself.\n';
  // Only promise the statement is in the room when it actually is. With no statement AND no seeded
  // exercise to fall back to, the link is genuinely all there is — say that instead of sending the
  // candidate looking for a pane that is empty.
  const opening = await interviewerSay(OPENING_SYS,
    `${facts}${shown.meta.twisted ? '' : `URL: ${prob.url}`}`,
    shownStatement
      ? `Welcome — let's begin. Please read "${shownName}" on your right and, before writing any code, walk me through your approach: start with the brute-force idea, then how you'd optimize it and why.`
      : `Welcome — let's begin with "${shownName}". I could not load the statement into the room, so open it from the link when you're ready, then restate it back to me and walk me through your approach — brute force first, then how you'd optimize it.`,
    // NOT `facts` — facts embeds the official topic tags, which name the solution. This is the
    // call site the live leak came through ("a classic dynamic programming challenge", Word Break).
    `${shownName}\n${shownStatement}`);
  rememberProblem(userId, key(prob));
  // The statement rides along so the candidate reads the question inside the room. Tags and
  // difficulty come from the resolve when it had them — the suggestion row is often barer.
  return {
    mode: 'whiteboard' as const,
    problem: shown.problem,
    level: spec.level,
    ...shown.meta,
    opening,
  };
}

/**
 * One interviewer turn: JUDGE, then SPEAK.
 *
 * The old single call could not do this job. It had no reference solution (withheld on purpose), no
 * notion of where in the round it was, and an action set of exactly {probe, push} — so "yes, that's
 * correct, now write it" was not a producible output and the round never advanced. Now:
 *
 *   1. `assessAnswer` judges the last message against `optimal` and never speaks. It must produce a
 *      witness input before it may call anything wrong, and it answers "unclear" when the candidate
 *      was merely imprecise — which is what stops the interviewer objecting to a reading of the
 *      candidate's words that the candidate did not mean.
 *   2. `isSatisfied` decides in CODE whether the phase closes; a flawed answer cannot close one.
 *   3. The speaker gets the verdict, the credit, the symptom and the witness — never the fix, never
 *      the reference algorithm — plus one explicit MOVE for that verdict.
 */
export async function interviewTurn(o: {
  problem: any; transcript: Msg[]; message: string; wantHint?: boolean; code?: string;
  state?: unknown; mode?: 'code' | 'whiteboard'; level?: number; company?: string; hintCount?: number;
}) {
  const { platform, problem, isCustom, extension } = await groundProblem(o.problem);
  const brief = await getOrBuildBrief(platform, problem, isCustom).catch(() => null);
  const mode = o.mode === 'code' ? 'code' : 'whiteboard';
  const modeWord = mode === 'code' ? 'coding' : 'whiteboard';

  // The client pushes the candidate's message into its transcript AND posts it as `message`, so the
  // assembled array used to end with the same user turn twice — with the operator-level directives
  // glued to the duplicate. Drop the echo.
  let hist = (o.transcript || []).filter((m) => (m?.content ?? '').trim());
  const last = hist[hist.length - 1];
  if (last && last.role === 'user' && last.content.trim() === String(o.message ?? '').trim()) {
    hist = hist.slice(0, -1);
  }

  const state = normalizeState(o.state, hist);
  const spec = phaseSpec(state.phase);
  const a = await assessAnswer({
    problem, isCustom, brief, spec, state, transcript: hist,
    message: o.message, code: o.code, wantHint: o.wantHint,
  });
  const adv = advancePhase({ ...state, probed: mergeProbed(state.probed, a.settles, a.opens) },
    { satisfied: isSatisfied(a), mode });
  // Two unresolved verdicts in a row means the pin-down question did not land. Asking it a third
  // time is the original bug wearing a different hat, so hand the work back instead.
  const escalate = escalateUnclear(state, a.verdict);
  const nextState: IvState = { ...adv.state, lastVerdict: a.verdict };
  const speakingPhase = adv.advanced ? adv.spec : adv.prevSpec;

  // Facts and the private brief live in the SYSTEM message now. They used to sit in a `user` message
  // while the system prompt said "Ground every word in the problem facts below" — a deictic that
  // resolved to nothing, since the system message ended two lines later. Worse, it meant the block
  // headed "PRIVATE GROUND TRUTH — never revealed" was spoken in the candidate's own voice.
  const sys = `You are the interviewer in a live ${modeWord} interview for "${problem.name ?? probName(o.problem)}". You are the INTERVIEWER, not a solver and not a grader — you speak to the candidate.

WHAT YOU MAY NEVER DO:
- NEVER reveal the solution: no algorithm/technique that solves it, no pseudocode, no code, no step-by-step method — not even partially.
- NEVER state the fix for a mistake. Name the symptom, or hand them the input that breaks it, and let them find it themselves.
- NEVER contradict the EXAMINER'S JUDGEMENT you are given below. It was produced by tracing the candidate's own words against the reference solution, which you do not have. Your own hunch about their approach does not override it. If it says their answer is correct, you say so out loud.
- NEVER re-raise a topic listed as settled, in any wording.

EVERY TURN HAS EXACTLY TWO PARTS:
1. "ack" — one short sentence naming, specifically, what the candidate just got right, in their own terms. Not flattery, not a summary: name the thing. If the judgement credits nothing, say briefly what is still not established instead — never invent credit.
2. "question" — ONE question. Not two. No "also", no "and how would you…", no second question mark. It must move the CURRENT PHASE forward, and it must not touch a settled topic.

Reply ONLY as JSON: {"ack":"...","question":"..."}
Each field is at most two sentences of plain speech — no markdown, no lists, no code.

${problemFacts(problem, isCustom)}${brief ? interviewerBrief(brief, speakingPhase.id, extension) : ''}${o.company ? companyProbeStyle(o.company) : ''}`;

  const codeCtx = o.code && o.code.trim() ? `\n[Candidate's current code]\n${o.code.slice(0, 2000)}\n` : '';
  const idx = phaseIndexOf(speakingPhase.id);
  const budget = maxTurnsFor(adv.prevSpec, mode);
  const settled = nextState.probed.filter((p) => p.settled).map((p) => p.topic);
  const open = nextState.probed.filter((p) => !p.settled).map((p) => p.topic);
  const witnessLine = a.witness
    ? `${a.witness.input} → their algorithm returns ${a.witness.theirs}, the correct answer is ${a.witness.expected}`
    : '—';

  // The already-asked list, un-decapitated. `slice(0, 160)` kept each turn's OPENING and threw away
  // its trailing clause — which, in English and emphatically in this interviewer's voice ("Wait, I
  // think there's a misunderstanding about…"), is where the question lives. Measured on the round
  // that motivated this: two consecutive entries whose kept slice contained no question mark at all,
  // so the model was shown a list of preambles, dutifully varied its phrasing, and re-asked the same
  // question. Taking the TAIL keeps the question and drops the framing.
  const tails = hist.filter((m) => m.role === 'assistant').slice(-3)
    .map((m) => `- ${m.content.replace(/\s+/g, ' ').slice(-200)}`).join('\n');

  const move = turnMove(a, adv, mode, !!o.wantHint, o.hintCount || 0, escalate);
  const directive = `

[EXAMINER'S JUDGEMENT of the message above — private, never quote or mention it]
Verdict: ${a.verdict}${a.precision === 'ambiguous' ? ' — their statement is not precise enough to be judged' : ''}
Genuinely correct: ${a.correct.join(' | ') || 'nothing yet'}
Not yet committed to: ${a.missing.join(' | ') || '—'}
Flaw to raise: ${a.flaw || '—'}
Input that breaks it: ${witnessLine}
${a.note ? `Examiner's note: ${a.note}\n` : ''}[ROUND STATE]
Phase ${idx + 1}/${PHASES.length}: ${speakingPhase.label} — ${speakingPhase.goal}
This phase closes when: ${speakingPhase.satisfied}
This is turn ${adv.advanced ? 1 : state.turnsInPhase + 1} of ${budget} in this phase.
SETTLED — never raise again, in any wording: ${settled.join(', ') || 'nothing yet'}
Still open: ${open.join(', ') || 'nothing'}${tails ? `\nQuestions you have already asked (do not repeat them or paraphrase them):\n${tails}` : ''}

${move}`;

  // msgs[0] must stay `user` (Anthropic requires a user-first array). What it must NOT say is that
  // the interview is starting — that clause was the only temporal statement in the whole turn path,
  // it asserted t=0 on every single call, and it is why turn four still opened like turn one.
  const msgs: ChatMessage[] = [{
    role: 'user',
    content: `[Round context] A live ${modeWord} round${o.level ? ` at level ${o.level}` : ''}${o.company ? ` for a ${o.company} interview` : ''}. You are MID-INTERVIEW, at phase ${idx + 1} of ${PHASES.length} (${speakingPhase.label}). Do not greet, do not restate the problem, do not start over.`,
  }];
  for (const m of hist) msgs.push({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content });
  msgs.push({ role: 'user', content: `${o.message}${codeCtx}${directive}` });

  const fb = fallbackTurn(a, adv.prevSpec, adv.spec, adv.advanced, escalate);
  const said = await interviewerTurnChat(msgs, sys, fb, { json: true, maxTokens: 320 });

  let text = said.text;
  if (said.provider !== 'heuristic') {
    try {
      const j = parseJSON<{ ack?: string; question?: string }>(said.text);
      const composed = composeTurn(j?.ack, j?.question, a);
      // A JSON reply that parses to nothing usable — or one whose whole content was a leak of the
      // private directive — is worse than the prose it replaced. Fall through to the canned line
      // rather than shipping an empty interviewer turn.
      text = composed || stripPrivate(oneQuestion(said.text)) || fb;
    } catch {
      text = stripPrivate(oneQuestion(said.text)) || fb;
    }
  }

  // The answer-leak boundary, enforced the way stripPrivate enforces the machinery boundary. The
  // speaker's context names the solution twice (keyInsight, official topic tags) and a hint turn
  // invites a "leading" question — the model may not NAME a technique the candidate has not named.
  // Public text is the statement, the problem name and the CANDIDATE's messages only; past
  // interviewer turns are excluded so one leak cannot launder the next. The fallback is built from
  // the phase table and the examiner's own fields, so it is clean by construction.
  const publicText = [
    String(problem.statement ?? ''), String(problem.name ?? ''),
    ...hist.filter((m) => m.role === 'user').map((m) => m.content), o.message,
  ].join('\n');
  const leaks = leakedTech(text, publicText);
  if (leaks.length) {
    console.warn(`[interview] turn named ${leaks.join(', ')} unprompted${o.wantHint ? ' (hint turn)' : ''} — redacted`);
    text = redactTech(text, leaks) || fb;
    // The fallback is not automatically clean: it interpolates the examiner's `missing` items, and
    // the examiner writes with `optimal` in view. Hold it to the same bar; the phase opener is the
    // floor — pure table text, no model output, cannot leak.
    const fbLeaks = leakedTech(text, publicText);
    if (fbLeaks.length) text = redactTech(text, fbLeaks) || speakingPhase.opener;
  }

  return {
    text, provider: said.provider,
    state: nextState,
    phase: nextState.phase,
    phaseLabel: speakingPhase.label,
    phaseIndex: idx + 1,
    phaseCount: PHASES.length,
    verdict: a.verdict,
    done: nextState.phase === 'wrapup' && adv.forcedByBudget,
    // Deliberately NOT returned: flaw, witness, missing, note. The client mirrors its whole state
    // into localStorage, so shipping the witness would hand the candidate the counterexample and
    // its expected answer.
  };
}

/**
 * The per-verdict action set, generated adjacent to the turn.
 *
 * This replaces the old standing order — "Only ask a probing question or push them to the next
 * step" — which is the sentence that made agreement unrenderable. The `unclear` branch is the one
 * that fixes the specific failure that started this: when the examiner could not pin the answer
 * down, the interviewer is forbidden from challenging at all, because any objection it makes is a
 * guess about which reading the candidate meant.
 */
function turnMove(
  a: ReturnType<typeof noAssessment>,
  adv: { advanced: boolean; forcedByBudget: boolean; prevSpec: { label: string; satisfied: string }; spec: { label: string; goal: string } },
  mode: 'code' | 'whiteboard', wantHint: boolean, hintCount: number, escalate = false,
): string {
  const lines: string[] = [];
  if (escalate) {
    // Deliberately ahead of the `unclear` branch: the point is to NOT ask the pin-down again.
    lines.push('YOUR MOVE: you have already asked them to commit once and it did not resolve. Do NOT ask for a commitment again and do NOT re-ask anything from earlier — instead make them execute their own algorithm: name one small concrete input and ask them to walk it step by step and tell you the value it returns. Their trace is what will settle this.');
  } else if (a.verdict === 'unclear' || a.precision === 'ambiguous') {
    lines.push(`YOUR MOVE: challenge NOTHING this turn — the examiner could not pin their answer down, so any objection you make now is a guess. Ask them to commit to exactly one of the items under "Not yet committed to", quoting the alternatives back to them so it is answerable in one line.`);
  } else if (a.verdict === 'correct' && adv.advanced) {
    lines.push(`YOUR MOVE: confirm plainly that this is correct, and CLOSE this phase in your ack. Your question must open the next phase: ${adv.spec.label} — ${adv.spec.goal}. Ask nothing further about ${adv.prevSpec.label}.`);
  } else if (a.verdict === 'correct') {
    lines.push(`YOUR MOVE: confirm the part that is right, then ask for the one thing still missing before this phase can close: ${adv.prevSpec.satisfied}`);
  } else if (a.verdict === 'partly-correct') {
    lines.push('YOUR MOVE: credit the part that is right FIRST and by name. Then raise the flaw as a question: hand them the input that breaks it and ask what their algorithm returns on it. Do not tell them the answer, and do not tell them what to change.');
  } else if (a.verdict === 'wrong') {
    lines.push('YOUR MOVE: credit whatever the examiner listed as correct — say it even if it is small. Then hand them the input that breaks it and ask them to trace their own algorithm on it out loud. Do not name the bug; the trace is what should show it to them.');
  } else {
    lines.push(`YOUR MOVE: if that was a legitimate clarification about the problem, answer it in one line, then bring them back to ${adv.prevSpec.label}.`);
  }
  if (adv.forcedByBudget) {
    lines.push(`PHASE BUDGET SPENT: this is the last turn of ${adv.prevSpec.label}. Close it in your ack with one line on where they got to — including what is still unresolved — and make your question the opening of ${adv.spec.label}.`);
  }
  if (adv.advanced && adv.spec.label === 'Code') {
    lines.push(mode === 'code'
      ? 'They may now write code in the editor — say so explicitly.'
      : 'This is a whiteboard round: ask for pseudocode on the pad, not compilable code.');
  }
  if (wantHint) {
    lines.push('THE CANDIDATE ASKED FOR A HINT: your question may be a leading one — point at the property they should look at — but it must still be a question, and it must not name the technique or the fix.'
      + (hintCount >= 3 ? ` They have asked for ${hintCount} hints now; make this nudge smaller than the last one.` : ''));
  }
  return lines.join('\n');
}

const clampScore = (n: any) => Math.max(0, Math.min(10, Math.round(Number(n) || 0)));

export async function evaluateInterview(o: { problem: any; transcript: Msg[]; code?: string; hintCount?: number; submit?: { passed: number; total: number } | null; integrity?: { away: number; exits: number }; state?: unknown }) {
  const convo = (o.transcript || []).map((m) => `${m.role === 'user' ? 'Candidate' : 'Interviewer'}: ${m.content}`).join('\n');
  const codeCtx = o.code && o.code.trim() ? `\nCandidate's code:\n${o.code.slice(0, 3000)}` : '\nCandidate wrote NO code.';
  const judgeCtx = o.submit ? `\nAutomated judge: ${o.submit.passed}/${o.submit.total} tests passed.` : '';
  const hintCtx = o.hintCount ? `\nThe candidate asked for ${o.hintCount} hint(s).` : '';
  // A phase can close on its turn budget rather than on a correct answer. When that happens the
  // unresolved topic stays on the ledger instead of being silently dropped, and this is where it
  // lands: the scorecard is the one place a concern the round moved past still has to be answered
  // for. Without it, "the interviewer moved on" would read to the candidate as "I got that right".
  const unresolved = (normalizeState(o.state, o.transcript).probed || [])
    .filter((p) => !p.settled).map((p) => p.topic);
  const openCtx = unresolved.length
    ? `\nTopics the interviewer raised and the candidate did NOT resolve: ${unresolved.join(', ')}.`
    : '';
  const away = (o.integrity?.away || 0) + (o.integrity?.exits || 0);
  const integCtx = away ? `\nProctoring: the candidate left the interview screen ${away} time(s) mid-session (tab-switch / exited full-screen) — treat this as a possible integrity concern and factor it into communication/overall.` : '';
  // Grade against the REAL problem and its real optimal solution. Previously the evaluator saw only
  // the problem's title, so "is this approach correct?" and "did they miss the optimal?" were
  // guesses — the direct cause of reviews that praised wrong answers and faulted right ones. Unlike
  // the live turn, the evaluator DOES get `optimal`: the interview is over, and you cannot score
  // correctness without knowing what correct was.
  const { platform, problem, isCustom } = await groundProblem(o.problem);
  const brief = await getOrBuildBrief(platform, problem, isCustom).catch(() => null);
  const truth = brief?.understood
    ? 'PRIVATE GROUND TRUTH for grading (do not quote it back):\n'
      + `- What it really asks: ${brief.restatement}\n`
      + (brief.optimal ? `- The OPTIMAL approach and its complexity: ${brief.optimal}\n` : '')
      + (brief.bruteForce ? `- Brute force for contrast: ${brief.bruteForce}\n` : '')
      + (brief.pitfalls ? `- Known wrong paths / missed edge cases: ${brief.pitfalls}\n` : '')
    : 'No reliable reference solution was available. Grade ONLY what the candidate demonstrably said and wrote; do NOT claim an approach is right or wrong on a guess, and do not invent the optimal complexity.\n';
  const sys = `You are a demanding but fair technical-interview evaluator. Analyze the transcript AND the candidate's code (if any) HONESTLY — never flatter. Rules:
- Average candidates score 4-6, not 8. Reserve 8-10 for genuinely strong, near-complete solutions with sound complexity/edge-case reasoning.
- If the candidate barely engaged, gave shallow or dismissive answers, ignored complexity/edge cases, leaned on many hints, or wrote broken/empty code, say so plainly and score LOW (1-4).
- If they solved it well, credit them specifically. If they tried hard but couldn't finish, be encouraging AND concrete about what to work on.
- Name the ACTUAL mistake(s) and assess code correctness/quality. Do not praise by default — honesty helps them learn.
- Judge against the reference solution given below, NOT against your own guess at the problem. If the candidate's approach differs from the reference but is genuinely correct and equally efficient, credit it as correct.
Respond ONLY as JSON:
{"correctness":n,"approach":n,"communication":n,"overall":n,"verdict":"strong|mixed|weak","feedback":"2-4 honest sentences naming real strengths AND real weaknesses","mistakes":["..."],"strengths":["..."]}`;
  try {
    const r = parseJSON<any>(await generate(
      sys,
      `${problemFacts(problem, isCustom)}${truth}\nTranscript:\n${convo}${codeCtx}${judgeCtx}${hintCtx}${integCtx}${openCtx}`,
      { json: true, maxTokens: 420, temperature: 0.3, timeoutMs: config.ai.chatTimeoutMs },
    ));
    const overall = clampScore(r.overall ?? (Number(r.correctness) + Number(r.approach) + Number(r.communication)) / 3);
    return {
      correctness: clampScore(r.correctness), approach: clampScore(r.approach), communication: clampScore(r.communication), overall,
      verdict: ['strong', 'mixed', 'weak'].includes(r.verdict) ? r.verdict : (overall >= 7 ? 'strong' : overall >= 4 ? 'mixed' : 'weak'),
      feedback: String(r.feedback || ''),
      mistakes: Array.isArray(r.mistakes) ? r.mistakes.map(String).slice(0, 5) : [],
      strengths: Array.isArray(r.strengths) ? r.strengths.map(String).slice(0, 5) : [],
      provider: getProvider().id,
    };
  } catch (e) {
    // Falling back is correct — a scorecard is better than an error page — but doing it SILENTLY
    // meant nobody could tell a model timeout from a malformed reply, and the fallback's own
    // scores then looked like the AI's. The client already labels the heuristic; log the cause so
    // the reason is recoverable from the server side too.
    console.warn('[interview] AI evaluation failed, using the offline heuristic:', e instanceof Error ? e.message : e);
    return heuristicEval({ ...o, problem: o.problem });
  }
}

/** Genuinely analytical offline evaluation — scores VARY with the attempt and criticize honestly. */
function heuristicEval(o: { problem?: any; transcript: Msg[]; code?: string; hintCount?: number; submit?: { passed: number; total: number } | null }) {
  const cand = (o.transcript || []).filter((m) => m.role === 'user');
  const text = cand.map((m) => m.content).join(' ').toLowerCase();
  const words = text.split(/\s+/).filter(Boolean).length;
  const nMsgs = cand.length;
  const code = (o.code || '').trim();
  const hasCode = code.length > 20;
  const codeReadsInput = /input|scanf|cin|readline|scanner|stdin|read\(|gets|bufferedreader/i.test(code);
  const codeWrites = /print|cout|println|system\.out|process\.stdout|fmt\.print|puts|echo/i.test(code);
  // Only competitive-judge problems are solved by reading stdin and printing. LeetCode-style
  // problems hand you a function or class signature and grade its RETURN value, so faulting that
  // code for "never reads input from stdin" was scoring a correct solution as a defect.
  const stdinStyle = String(o.problem?.platform || '').toLowerCase() !== 'leetcode'
    && !/\bclass\s+\w+|\bdef\s+\w+\s*\(\s*self\b|->\s*(List|int|bool|str)\b/.test(code);
  const mentionsComplexity = /o\(|complexity|time |space |optimal/.test(text);
  const mentionsEdge = /edge|boundary|empty|duplicate|overflow|corner/.test(text);
  const mentionsDS = /hash|map |set |stack|queue|heap|tree|graph|two.?pointer|binary.?search|\bdp\b|dynamic|greedy|sort|recursion|sliding/.test(text);
  const silly = /(idk|i don'?t know|no idea|just give|tell me the answer|give me the (code|solution|answer)|whatever|dunno|skip)/.test(text);
  const hints = o.hintCount || 0;
  const submit = o.submit && o.submit.total ? o.submit : null;

  const effort = Math.min(1, nMsgs * 0.18 + (words > 60 ? 0.3 : words / 200) + (hasCode ? 0.3 : 0));
  let communication = Math.round(2 + effort * 6 + (mentionsComplexity ? 1 : 0));
  let approach = 2 + (mentionsDS ? 3 : 0) + (mentionsComplexity ? 2 : 0) + (mentionsEdge ? 1 : 0);
  let correctness: number;
  if (submit) correctness = Math.round((submit.passed / submit.total) * 10);
  else if (hasCode) correctness = 3 + (!stdinStyle || codeReadsInput ? 2 : 0) + (!stdinStyle || codeWrites ? 1 : 0) + (mentionsEdge ? 1 : 0);
  else correctness = (mentionsComplexity && mentionsDS) ? 4 : 2;

  // Penalties for low effort / dismissiveness / hint-leaning
  if (silly) { approach -= 3; communication -= 2; }
  if (nMsgs <= 1 && !hasCode) { approach = Math.min(approach, 2); correctness = Math.min(correctness, 2); communication = Math.min(communication, 3); }
  if (hints >= 3) approach -= 2;
  const clamp = (n: number) => Math.max(1, Math.min(10, Math.round(n)));
  correctness = clamp(correctness); approach = clamp(approach); communication = clamp(communication);
  const overall = clamp(correctness * 0.45 + approach * 0.35 + communication * 0.2);

  const mistakes: string[] = [], strengths: string[] = [];
  if (!hasCode && !submit) mistakes.push("didn't write any code");
  if (hasCode && stdinStyle && !codeReadsInput) mistakes.push('code never reads input from stdin');
  if (hasCode && stdinStyle && !codeWrites) mistakes.push('code never writes output');
  if (!mentionsComplexity) mistakes.push('never analyzed time/space complexity');
  if (!mentionsEdge) mistakes.push("didn't discuss edge cases");
  if (silly) mistakes.push('gave low-effort or dismissive answers');
  if (hints >= 3) mistakes.push(`leaned on ${hints} hints`);
  if (submit && submit.passed < submit.total) mistakes.push(`code passed only ${submit.passed}/${submit.total} tests`);
  if (mentionsDS) strengths.push('identified a relevant technique');
  if (mentionsComplexity) strengths.push('reasoned about complexity');
  if (mentionsEdge) strengths.push('considered edge cases');
  if (submit && submit.passed === submit.total) strengths.push('code passed all tests');
  if (nMsgs >= 3 && !silly) strengths.push('stayed engaged and communicated');

  let verdict: string, feedback: string;
  if (overall >= 7) { verdict = 'strong'; feedback = `Strong attempt — ${strengths.slice(0, 2).join('; ') || 'you demonstrated real competence'}. To reach the top tier, tighten: ${mistakes.slice(0, 2).join('; ') || 'edge cases and optimality'}.`; }
  else if (overall >= 4) { verdict = 'mixed'; feedback = `Mixed showing: genuine effort but clear gaps. ${strengths.length ? 'Good: ' + strengths[0] + '. ' : ''}Work on: ${mistakes.slice(0, 3).join('; ') || 'depth of analysis'}. Always state a brute force, its complexity, and the edge cases before coding.`; }
  else { verdict = 'weak'; feedback = `${silly ? 'This was low-effort — dismissive answers won\'t build skill. ' : 'This attempt fell well short. '}${mistakes.slice(0, 3).join('; ') || 'Very little was demonstrated'}. Re-attempt: articulate an approach, analyze complexity, handle edge cases, then implement and test it.`; }

  return { correctness, approach, communication, overall, verdict, feedback, mistakes, strengths, provider: 'heuristic' };
}
