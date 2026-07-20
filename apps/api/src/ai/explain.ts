/**
 * Explain-Back (Feynman check) — the learner explains a concept in their own words; the model
 * grades that explanation against the SOURCE lesson (ground truth), returning a score, the gaps,
 * misconceptions (with corrections), and one targeted follow-up question.
 *
 * Small-model-first: the grading is grounded in the actual lesson text, so a 7–9B model judges
 * "does the explanation match this source?" rather than recalling the topic from weights.
 * Falls back to a keyword-overlap heuristic when no model is available.
 */
import { generate } from './provider.js';
import { parseJSON } from './generation.js';
import { query } from '../db.js';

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
    const r = parseJSON<any>(await generate(sys, user, { json: true, maxTokens: 550, temperature: 0.3 }));
    return {
      score: Math.max(0, Math.min(100, Math.round(Number(r.score) || 0))),
      strengths: arr(r.strengths), gaps: arr(r.gaps), misconceptions: arr(r.misconceptions),
      followupQuestion: String(r.followupQuestion || ''), provider: 'ai',
    };
  } catch {
    return heuristicExplain(text, source, title);
  }
}

/** Offline fallback: rough overlap of the explanation with the source's salient terms. */
function heuristicExplain(text: string, source: string, title: string) {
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
  };
}
