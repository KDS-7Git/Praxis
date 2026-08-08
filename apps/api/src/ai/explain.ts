/**
 * Explain-Back (Feynman check) — the learner explains a concept in their own words; the model
 * grades that explanation against the SOURCE lesson (ground truth), returning a score, the gaps,
 * misconceptions (with corrections), and one targeted follow-up question.
 *
 * Small-model-first: the grading is grounded in the actual lesson text, so a 7–9B model judges
 * "does the explanation match this source?" rather than recalling the topic from weights.
 * Falls back to a keyword-overlap heuristic when no model is available.
 */
import { generate, getProvider } from './provider.js';
import { parseJSON } from './generation.js';
import { query } from '../db.js';
import { config } from '../config.js';

const arr = (x: any, n = 5) => (Array.isArray(x) ? x.map((s) => String(s)).filter(Boolean).slice(0, n) : []);

export async function explainBack(input: { lessonId?: number; topic?: string; text: string }) {
  const text = String(input.text || '').trim().slice(0, 6000);
  if (text.length < 20) return { error: 'Write at least a couple of sentences explaining the concept in your own words.' };

  let source = '', title = input.topic || 'the concept';
  if (input.lessonId) {
    const r = await query<{ title: string; body: string }>('select title, body from lessons where id=$1', [input.lessonId]);
    if (r.rows[0]) { title = r.rows[0].title; source = String(r.rows[0].body || '').slice(0, 4500); }
  }

  const sys = 'You run a Feynman-technique check. The learner explains a concept in their own words; '
    + 'grade their explanation against the SOURCE material (the ground truth). Be honest and specific, and '
    + 'quote the learner where useful. Respond ONLY as JSON:\n'
    + '{"score":<0-100>,"strengths":["what they got right"],"gaps":["important points they missed or left vague"],'
    + '"misconceptions":["things they stated INCORRECTLY, each with the correction"],"followupQuestion":"one question targeting their biggest gap"}';
  const user = `Concept: ${title}\n\nSOURCE (ground truth):\n${source || '(no source text provided — grade against correct, standard knowledge of this concept)'}\n\nLEARNER'S EXPLANATION:\n${text}`;

  try {
    // A person is sitting in front of a spinner waiting for this, so it gets the INTERACTIVE
    // deadline. Without it the call inherits the 5-minute generation timeout meant for background
    // jobs, and a stalled model leaves the button disabled for the full five minutes.
    const r = parseJSON<any>(await generate(sys, user, { json: true, maxTokens: 550, temperature: 0.3, timeoutMs: config.ai.chatTimeoutMs }));
    // A missing/garbled score is a PARSE FAILURE, not a grade of zero. `Number(x) || 0` used to
    // hand the learner a real-looking 0/100 whenever the model omitted the field or wrote prose
    // into it — the heuristic below at least grades something, and now says why it had to.
    // Coercing first is not enough of a guard: null, '', false and [] are all finite 0, which is
    // the same silent zero wearing a different hat, and `"score":null` is what a model emits when
    // it declines to grade. Only a real number (or a numeric string) counts — a genuine 0 survives.
    const raw = r.score;
    const num = typeof raw === 'number' ? raw
      : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
    const score = Math.round(num);
    if (!Number.isFinite(score)) throw new Error(`the model returned no usable score (score was ${JSON.stringify(r.score)})`);
    return {
      score: Math.max(0, Math.min(100, score)),
      strengths: arr(r.strengths), gaps: arr(r.gaps), misconceptions: arr(r.misconceptions),
      // The effective provider id (ollama / anthropic / …), as the interview grader reports it, so
      // the client can say WHO graded this rather than just "an AI did".
      followupQuestion: String(r.followupQuestion || ''), provider: getProvider().id, reason: null as string | null,
    };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.warn('[explain] AI grading failed, using the offline heuristic:', reason);
    return heuristicExplain(text, source, title, reason);
  }
}

/** Offline fallback: rough overlap of the explanation with the source's salient terms. */
function heuristicExplain(text: string, source: string, title: string, reason?: string) {
  const stop = new Set('the a an and or but of to in on for with is are be as it this that these those you your they them we our can will would could not no yes if then else when what which how why into from at by so than more most less'.split(' '));
  const terms = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3 && !stop.has(w)));
  const src = terms(source || title); const exp = terms(text);
  let covered = 0; src.forEach((t) => { if (exp.has(t)) covered++; });
  const coverage = src.size ? covered / src.size : 0;
  const words = text.split(/\s+/).filter(Boolean).length;
  const score = Math.max(5, Math.min(90, Math.round(coverage * 70 + Math.min(words, 120) / 120 * 20 + (words > 40 ? 10 : 0))));
  const missed = [...src].filter((t) => !exp.has(t)).slice(0, 6);
  return {
    score,
    strengths: words > 40 ? ['You gave a substantive explanation in your own words.'] : [],
    gaps: missed.length ? ['Your explanation did not touch on: ' + missed.join(', ') + '. Re-read the lesson and weave these in.'] : ['Add a concrete example to show you can apply the idea, not just state it.'],
    misconceptions: [],
    followupQuestion: 'In one sentence, when would this concept NOT apply — what is its main limitation or failure case?',
    provider: 'heuristic',
    // Why this grade is not the model's. Without it a keyword-overlap score is indistinguishable
    // from a real one on screen.
    reason: reason ? `Graded offline by keyword overlap — the AI grade was unusable: ${reason}` : 'Graded offline by keyword overlap — no AI provider is available.',
  };
}
