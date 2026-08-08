/**
 * Interview mode — an AI mock-interviewer. Stateless (the client holds the transcript, like
 * the mentor follow-up). Picks a weakness-relevant problem at the user's level, conducts a
 * Socratic interview (probe reasoning, small nudges, never the full solution), and scores the
 * candidate on correctness / approach / communication. LLM-preferred, heuristic fallback.
 */
import { generate, getProvider, MODELS } from './provider.js';
import { parseJSON } from './generation.js';
import {
  getSuggestions, resolveProblem, customProblem, problemFacts, getOrBuildBrief,
  computeWeaknesses, type ResolvedProblem, type SolutionBrief,
} from './mentor.js';
import { config } from '../config.js';
import { query } from '../db.js';
import { D } from '../dialect.js';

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
async function interviewerSay(sys: string, user: string, fallback: string): Promise<{ text: string; provider: string }> {
  const id = getProvider().id;
  if (id === 'heuristic') return { text: fallback, provider: 'heuristic' };
  try {
    const text = String(await generate(sys, user, {
      maxTokens: 220, temperature: 0.5,
      // A live interview turn is interactive: use the chat model and the chat deadline, not the
      // 300 s background-generation budget that made a stalled turn look like a hang.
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
async function groundProblem(p: any): Promise<{ platform: string; problem: ResolvedProblem; isCustom: boolean }> {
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
      return { platform, isCustom: false, problem: { ...problem, tags, name: problem.name ?? probName(p) } };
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
 * What the INTERVIEWER may see. Deliberately withholds `optimal` — the full algorithm and its
 * complexity — at every turn. An interviewer never legitimately reveals it, and the mentor path
 * taught us that a 7–9B model hands over whatever is in its context the moment someone says
 * "I'm stuck", no matter how the system prompt is worded. Restatement grounds it, keyInsight lets
 * it judge whether the candidate is on track and nudge, pitfalls let it spot a wrong path.
 */
function interviewerBrief(brief: SolutionBrief): string {
  if (!brief.understood) {
    return 'You could NOT reliably derive this problem. Judge only what the candidate actually says and writes, ask them to justify their claims, and do NOT assert that an approach is right or wrong on a guess.\n';
  }
  const parts = [
    `- What it really asks: ${brief.restatement}`,
    brief.keyInsight ? `- The unlocking idea (NEVER state it; only steer toward it): ${brief.keyInsight}` : '',
    brief.pitfalls ? `- Wrong/suboptimal paths and missed edge cases to watch for: ${brief.pitfalls}` : '',
  ].filter(Boolean);
  return 'PRIVATE GROUND TRUTH — never quoted, never revealed, used only to stay correct:\n' + parts.join('\n') + '\n';
}
const OPENING_SYS = 'You are a friendly but rigorous technical interviewer running a live coding interview. Present the problem in 2-3 sentences and ask the candidate to describe their approach BEFORE coding (brute force first, then optimization). CRITICAL: never reveal or hint at the solution/algorithm/code — just set up the problem and hand it to them.';

/** Last few exercise slugs served per user, so back-to-back interviews vary. In-process only. */
const recentBySlug = new Map<number, string[]>();
function rememberSlug(userId: number, slug: string) {
  const list = [slug, ...(recentBySlug.get(userId) ?? []).filter((s) => s !== slug)].slice(0, 5);
  recentBySlug.set(userId, list);
  if (recentBySlug.size > 200) recentBySlug.delete(recentBySlug.keys().next().value as number);
}

/**
 * Difficulty band to interview at, from how much the learner has actually solved.
 * `code_exercises.difficulty` is one of beginner / intermediate / advanced.
 */
async function targetBand(userId: number): Promise<string[]> {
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
 */
async function pickExercise(userId: number) {
  type Row = { slug: string; title: string; prompt: string; language: string; starter: string; tests: any; num_tests: number };
  const cols = `slug, title, prompt, language, starter, tests, ${D.jsonLen('tests')} as num_tests`;
  const bands = await targetBand(userId);
  const weak = await computeWeaknesses(userId).catch(() => [] as { tag: string; label: string; score: number }[]);
  // Recently served slugs, so "start another interview" is not the same problem again. Interviews
  // are stateless by design (the client holds the transcript and nothing is persisted), so this is
  // an in-process memory — it resets on restart, which is the honest limit of what is available
  // here. Cheap, and it fixes the common case: two interviews in a row in one sitting.
  const recent = recentBySlug.get(userId) ?? [];

  const notRecent = (rows: Row[]) => {
    const fresh = rows.filter((r) => !recent.includes(r.slug));
    return fresh.length ? fresh : rows;
  };

  // 1) weakest topic whose words appear in an exercise at the right level
  for (const w of weak.slice(0, 6)) {
    const words = String(w.label || w.tag).split(/[^a-z0-9]+/i).filter((t) => t.length > 3);
    if (!words.length) continue;
    const like = words.map((_, i) => `(lower(title) like $${i + 2} or lower(prompt) like $${i + 2})`).join(' or ');
    const r = await query<Row>(
      `select ${cols} from code_exercises where difficulty=$1 and (${like}) limit 25`,
      [bands[0], ...words.map((t) => `%${t.toLowerCase()}%`)],
    ).catch(() => ({ rows: [] as Row[] }));
    if (r.rows.length) return { row: notRecent(r.rows)[0], why: `weak topic "${w.label || w.tag}" at ${bands[0]} level` };
  }
  // 2) right level, any topic
  for (const band of bands) {
    const r = await query<Row>(`select ${cols} from code_exercises where difficulty=$1 limit 50`, [band])
      .catch(() => ({ rows: [] as Row[] }));
    if (r.rows.length) return { row: notRecent(r.rows)[0], why: `${band} level` };
  }
  // 3) anything seeded
  const r = await query<Row>(`select ${cols} from code_exercises order by ${D.rand} limit 1`)
    .catch(() => ({ rows: [] as Row[] }));
  return r.rows.length ? { row: r.rows[0], why: 'any available exercise' } : null;
}

/** mode: 'code' = judgeable exercise (run/submit/tests); 'whiteboard' = external problem, notes only. */
export async function startInterview(userId: number, platform?: string, mode: 'code' | 'whiteboard' | 'auto' = 'auto') {
  const resolved = mode === 'code' || mode === 'whiteboard' ? mode : (Math.random() < 0.5 ? 'code' : 'whiteboard');

  if (resolved === 'code') {
    const picked = await pickExercise(userId);
    if (picked) {
      const e = picked.row;
      const tests: { stdin?: string; expected: string }[] = Array.isArray(e.tests) ? e.tests : (typeof e.tests === 'string' ? JSON.parse(e.tests || '[]') : (e.tests ?? []));
      const samples = tests.slice(0, 2).map((t) => ({ input: t.stdin ?? '', output: t.expected ?? '' }));
      rememberSlug(userId, e.slug);
      // The opening must present the REAL problem, so it gets the actual prompt — not just the
      // title it used to receive, which left the model to invent what the exercise was asking.
      const opening = await interviewerSay(OPENING_SYS,
        `A live CODING round. The candidate will implement + test it in a code playground (${e.language}).\n`
        + `Problem: ${e.title}\nStatement:\n${String(e.prompt ?? '').slice(0, 2000)}`,
        `This is a coding round — you'll implement and run "${e.title}" in the playground on the right (Run against samples, then Submit to the hidden tests). But first: talk me through your approach — brute force, then how you'd optimize — before you write any code.`);
      return {
        mode: 'code' as const,
        exercise: { slug: e.slug, title: e.title, prompt: e.prompt, language: e.language, starter: e.starter, num_tests: Number(e.num_tests) || tests.length, samples },
        // Why this problem — the UI can show it, and it makes the selection auditable instead of
        // an unexplained draw.
        selectedBecause: picked.why,
        opening,
      };
    }
    // no exercises seeded → fall back to whiteboard
  }

  // `platform` undefined → getSuggestions draws from the user's own connected platforms.
  const s = await getSuggestions(userId, platform, 3).catch(() => ({ suggestions: [] as any[] }));
  const prob = (s.suggestions || [])[0]
    || { platform: platform ?? 'leetcode', id: '', name: 'Two Sum', url: 'https://leetcode.com/problems/two-sum/', rating: null, difficulty: 'easy', tags: ['array', 'hash-table'] };
  // Resolve the real statement/tags before the interviewer speaks. Presenting a problem "in 2-3
  // sentences" from a bare title is invention, and whatever it invents becomes the premise the rest
  // of the interview — hints and final review included — is built on.
  const ground = prob.id
    ? await resolveProblem(prob.platform, String(prob.id)).catch(() => null)
    : null;
  const facts = ground
    ? problemFacts({ ...ground, name: ground.name ?? prob.name, tags: ground.tags.length ? ground.tags : (prob.tags ?? []) }, false)
    : `Problem: ${prob.name}${prob.rating ? ` (rating ${prob.rating})` : ''}${prob.tags && prob.tags.length ? ` [tags: ${prob.tags.join(', ')}]` : ''}.\n`
      + 'You do NOT have the statement. Ask the candidate to read the problem and restate it to you; do not describe it yourself.\n';
  const opening = await interviewerSay(OPENING_SYS,
    `${facts}URL: ${prob.url}`,
    `Welcome — let's begin. Please open "${prob.name}" and, before writing any code, walk me through your approach: start with the brute-force idea, then how you'd optimize it and why.`);
  return { mode: 'whiteboard' as const, problem: prob, opening };
}

export async function interviewTurn(o: { problem: any; transcript: Msg[]; message: string; wantHint?: boolean; code?: string }) {
  const { platform, problem, isCustom } = await groundProblem(o.problem);
  const brief = await getOrBuildBrief(platform, problem, isCustom).catch(() => null);
  const sys = `You are a technical interviewer in a LIVE coding interview for "${problem.name ?? probName(o.problem)}". You are the INTERVIEWER, not a solver.
STRICT RULES — follow them exactly:
- NEVER reveal the solution: no algorithm/technique that solves it, no pseudocode, no code, no step-by-step method — not even partially.
- ${o.wantHint
    ? 'The candidate ASKED for a hint: give exactly ONE tiny nudge (a guiding question or a direction to think in), never the actual approach or code.'
    : 'The candidate did NOT ask for a hint: do NOT give any hint, approach, or answer. Only ask a probing question or push them to the next step.'}
- If they are stuck, ask what they have tried and why; make THEM reason. Do not solve it for them.
- Ground every word in the problem facts below. If the candidate asserts something about the problem that those facts contradict, correct that specific point plainly without giving away the approach.
- Reply in 1-3 short sentences, Socratic and specific.`;
  const convo = (o.transcript || []).map((m) => `${m.role === 'user' ? 'Candidate' : 'Interviewer'}: ${m.content}`).join('\n');
  const codeCtx = o.code && o.code.trim() ? `\n[Candidate's current code]\n${o.code.slice(0, 2000)}\n` : '';
  const fb = o.wantHint
    ? 'A small nudge: think about what information you\'re recomputing — is there a structure that would let you look it up instead? What would that do to your complexity?'
    : 'Okay. What\'s the time and space complexity of that, and how would you handle the tricky cases (empty input, duplicates, overflow)?';
  const ground = problemFacts(problem, isCustom) + (brief ? interviewerBrief(brief) : '');
  return interviewerSay(sys, `${ground}\n[Interview so far]\n${convo}${codeCtx}\nCandidate: ${o.message}`, fb);
}

const clampScore = (n: any) => Math.max(0, Math.min(10, Math.round(Number(n) || 0)));

export async function evaluateInterview(o: { problem: any; transcript: Msg[]; code?: string; hintCount?: number; submit?: { passed: number; total: number } | null; integrity?: { away: number; exits: number } }) {
  const convo = (o.transcript || []).map((m) => `${m.role === 'user' ? 'Candidate' : 'Interviewer'}: ${m.content}`).join('\n');
  const codeCtx = o.code && o.code.trim() ? `\nCandidate's code:\n${o.code.slice(0, 3000)}` : '\nCandidate wrote NO code.';
  const judgeCtx = o.submit ? `\nAutomated judge: ${o.submit.passed}/${o.submit.total} tests passed.` : '';
  const hintCtx = o.hintCount ? `\nThe candidate asked for ${o.hintCount} hint(s).` : '';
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
      `${problemFacts(problem, isCustom)}${truth}\nTranscript:\n${convo}${codeCtx}${judgeCtx}${hintCtx}${integCtx}`,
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
