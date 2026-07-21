/**
 * Interview mode — an AI mock-interviewer. Stateless (the client holds the transcript, like
 * the mentor follow-up). Picks a weakness-relevant problem at the user's level, conducts a
 * Socratic interview (probe reasoning, small nudges, never the full solution), and scores the
 * candidate on correctness / approach / communication. LLM-preferred, heuristic fallback.
 */
import { generate } from './provider.js';
import { parseJSON } from './generation.js';
import { getSuggestions } from './mentor.js';
import { query } from '../db.js';
import { D } from '../dialect.js';

interface Msg { role: 'user' | 'assistant'; content: string; }

// Code-mode interviews carry an `exercise` (with `title`); whiteboard carries a `problem` (with
// `name`). Resolve either shape so the interviewer prompt never references "undefined".
const probName = (p: any) => String(p?.name ?? p?.title ?? 'the problem');

async function interviewerSay(sys: string, user: string, fallback: string): Promise<{ text: string; provider: string }> {
  try { return { text: String(await generate(sys, user, { maxTokens: 220, temperature: 0.5 })).trim(), provider: 'ai' }; }
  catch { return { text: fallback, provider: 'heuristic' }; }
}
const OPENING_SYS = 'You are a friendly but rigorous technical interviewer running a live coding interview. Present the problem in 2-3 sentences and ask the candidate to describe their approach BEFORE coding (brute force first, then optimization). CRITICAL: never reveal or hint at the solution/algorithm/code — just set up the problem and hand it to them.';

/** mode: 'code' = judgeable exercise (run/submit/tests); 'whiteboard' = external problem, notes only. */
export async function startInterview(userId: number, platform?: string, mode: 'code' | 'whiteboard' | 'auto' = 'auto') {
  const resolved = mode === 'code' || mode === 'whiteboard' ? mode : (Math.random() < 0.5 ? 'code' : 'whiteboard');

  if (resolved === 'code') {
    const ex = await query<{ slug: string; title: string; prompt: string; language: string; starter: string; tests: any; num_tests: number }>(
      `select slug, title, prompt, language, starter, tests, ${D.jsonLen('tests')} as num_tests from code_exercises order by ${D.rand} limit 1`);
    if (ex.rows.length) {
      const e = ex.rows[0];
      const tests: { stdin?: string; expected: string }[] = Array.isArray(e.tests) ? e.tests : (typeof e.tests === 'string' ? JSON.parse(e.tests || '[]') : (e.tests ?? []));
      const samples = tests.slice(0, 2).map((t) => ({ input: t.stdin ?? '', output: t.expected ?? '' }));
      const opening = await interviewerSay(OPENING_SYS,
        `A live CODING round. Problem: ${e.title}. The candidate will implement + test it in a code playground.`,
        `This is a coding round — you'll implement and run "${e.title}" in the playground on the right (Run against samples, then Submit to the hidden tests). But first: talk me through your approach — brute force, then how you'd optimize — before you write any code.`);
      return { mode: 'code' as const, exercise: { slug: e.slug, title: e.title, prompt: e.prompt, language: e.language, starter: e.starter, num_tests: Number(e.num_tests) || tests.length, samples }, opening };
    }
    // no exercises seeded → fall back to whiteboard
  }

  // `platform` undefined → getSuggestions draws from the user's own connected platforms.
  const s = await getSuggestions(userId, platform, 3).catch(() => ({ suggestions: [] as any[] }));
  const prob = (s.suggestions || [])[0]
    || { platform: platform ?? 'leetcode', id: '', name: 'Two Sum', url: 'https://leetcode.com/problems/two-sum/', rating: null, difficulty: 'easy', tags: ['array', 'hash-table'] };
  const opening = await interviewerSay(OPENING_SYS,
    `Problem: ${prob.name}${prob.rating ? ` (rating ${prob.rating})` : ''}${prob.tags && prob.tags.length ? ` [tags: ${prob.tags.join(', ')}]` : ''}. URL: ${prob.url}`,
    `Welcome — let's begin. Please open "${prob.name}" and, before writing any code, walk me through your approach: start with the brute-force idea, then how you'd optimize it and why.`);
  return { mode: 'whiteboard' as const, problem: prob, opening };
}

export async function interviewTurn(o: { problem: any; transcript: Msg[]; message: string; wantHint?: boolean; code?: string }) {
  const sys = `You are a technical interviewer in a LIVE coding interview for "${probName(o.problem)}". You are the INTERVIEWER, not a solver.
STRICT RULES — follow them exactly:
- NEVER reveal the solution: no algorithm/technique that solves it, no pseudocode, no code, no step-by-step method — not even partially.
- ${o.wantHint
    ? 'The candidate ASKED for a hint: give exactly ONE tiny nudge (a guiding question or a direction to think in), never the actual approach or code.'
    : 'The candidate did NOT ask for a hint: do NOT give any hint, approach, or answer. Only ask a probing question or push them to the next step.'}
- If they are stuck, ask what they have tried and why; make THEM reason. Do not solve it for them.
- Reply in 1-3 short sentences, Socratic and specific.`;
  const convo = (o.transcript || []).map((m) => `${m.role === 'user' ? 'Candidate' : 'Interviewer'}: ${m.content}`).join('\n');
  const codeCtx = o.code && o.code.trim() ? `\n[Candidate's current code]\n${o.code.slice(0, 2000)}\n` : '';
  const fb = o.wantHint
    ? 'A small nudge: think about what information you\'re recomputing — is there a structure that would let you look it up instead? What would that do to your complexity?'
    : 'Okay. What\'s the time and space complexity of that, and how would you handle the tricky cases (empty input, duplicates, overflow)?';
  return interviewerSay(sys, `${convo}${codeCtx}\nCandidate: ${o.message}`, fb);
}

const clampScore = (n: any) => Math.max(0, Math.min(10, Math.round(Number(n) || 0)));

export async function evaluateInterview(o: { problem: any; transcript: Msg[]; code?: string; hintCount?: number; submit?: { passed: number; total: number } | null; integrity?: { away: number; exits: number } }) {
  const convo = (o.transcript || []).map((m) => `${m.role === 'user' ? 'Candidate' : 'Interviewer'}: ${m.content}`).join('\n');
  const codeCtx = o.code && o.code.trim() ? `\nCandidate's code:\n${o.code.slice(0, 3000)}` : '\nCandidate wrote NO code.';
  const judgeCtx = o.submit ? `\nAutomated judge: ${o.submit.passed}/${o.submit.total} tests passed.` : '';
  const hintCtx = o.hintCount ? `\nThe candidate asked for ${o.hintCount} hint(s).` : '';
  const away = (o.integrity?.away || 0) + (o.integrity?.exits || 0);
  const integCtx = away ? `\nProctoring: the candidate left the interview screen ${away} time(s) mid-session (tab-switch / exited full-screen) — treat this as a possible integrity concern and factor it into communication/overall.` : '';
  const sys = `You are a demanding but fair technical-interview evaluator. Analyze the transcript AND the candidate's code (if any) HONESTLY — never flatter. Rules:
- Average candidates score 4-6, not 8. Reserve 8-10 for genuinely strong, near-complete solutions with sound complexity/edge-case reasoning.
- If the candidate barely engaged, gave shallow or dismissive answers, ignored complexity/edge cases, leaned on many hints, or wrote broken/empty code, say so plainly and score LOW (1-4).
- If they solved it well, credit them specifically. If they tried hard but couldn't finish, be encouraging AND concrete about what to work on.
- Name the ACTUAL mistake(s) and assess code correctness/quality. Do not praise by default — honesty helps them learn.
Respond ONLY as JSON:
{"correctness":n,"approach":n,"communication":n,"overall":n,"verdict":"strong|mixed|weak","feedback":"2-4 honest sentences naming real strengths AND real weaknesses","mistakes":["..."],"strengths":["..."]}`;
  try {
    const r = parseJSON<any>(await generate(sys, `Problem: ${probName(o.problem)}\nTranscript:\n${convo}${codeCtx}${judgeCtx}${hintCtx}${integCtx}`, { json: true, maxTokens: 420, temperature: 0.3 }));
    const overall = clampScore(r.overall ?? (Number(r.correctness) + Number(r.approach) + Number(r.communication)) / 3);
    return {
      correctness: clampScore(r.correctness), approach: clampScore(r.approach), communication: clampScore(r.communication), overall,
      verdict: ['strong', 'mixed', 'weak'].includes(r.verdict) ? r.verdict : (overall >= 7 ? 'strong' : overall >= 4 ? 'mixed' : 'weak'),
      feedback: String(r.feedback || ''),
      mistakes: Array.isArray(r.mistakes) ? r.mistakes.map(String).slice(0, 5) : [],
      strengths: Array.isArray(r.strengths) ? r.strengths.map(String).slice(0, 5) : [],
      provider: 'ai',
    };
  } catch {
    return heuristicEval(o);
  }
}

/** Genuinely analytical offline evaluation — scores VARY with the attempt and criticize honestly. */
function heuristicEval(o: { transcript: Msg[]; code?: string; hintCount?: number; submit?: { passed: number; total: number } | null }) {
  const cand = (o.transcript || []).filter((m) => m.role === 'user');
  const text = cand.map((m) => m.content).join(' ').toLowerCase();
  const words = text.split(/\s+/).filter(Boolean).length;
  const nMsgs = cand.length;
  const code = (o.code || '').trim();
  const hasCode = code.length > 20;
  const codeReadsInput = /input|scanf|cin|readline|scanner|stdin|read\(|gets|bufferedreader/i.test(code);
  const codeWrites = /print|cout|println|system\.out|process\.stdout|fmt\.print|puts|echo/i.test(code);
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
  else if (hasCode) correctness = 3 + (codeReadsInput ? 2 : 0) + (codeWrites ? 1 : 0) + (mentionsEdge ? 1 : 0);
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
  if (hasCode && !codeReadsInput) mistakes.push('code never reads input from stdin');
  if (hasCode && !codeWrites) mistakes.push('code never writes output');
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
