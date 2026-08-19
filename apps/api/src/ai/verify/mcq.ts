/**
 * Proving a multiple-choice question is answerable, and that the marked answer is the right one.
 *
 * ── What is actually checked today ──────────────────────────────────────────
 * `validQuestions` (ai/generation.ts) checks that `prompt` is a string, that `options` is an array
 * of 2–6, and that `answer` is an integer inside that range. That is the shape of an MCQ, not the
 * truth of one. Nothing has ever checked that the option the model marked is the correct answer to
 * the question it wrote — and that key is not decorative: `practice/service.ts` and
 * `learn/service.ts` grade against it, and the result feeds mastery, decay and the daily plan. A
 * mis-keyed question does not merely annoy a learner, it teaches them the wrong thing and then
 * records their correct answer as a failure.
 *
 * Two adjacent safeguards exist and are worth naming so they are not re-invented here:
 * `shuffleQuestionOptions` really does enforce answer POSITION after generation, and
 * `MCQ_BALANCE_RULE` addresses answer LENGTH — but only as prompt text, and the file's own comment
 * concedes the split ("the length balance is enforced by MCQ_BALANCE_RULE in the prompt"). Prompts
 * lose. This module is the post-generation half.
 *
 * ── Baseline, measured ──────────────────────────────────────────────────────
 * Over the 865 hand-authored questions in content/practice/*.json:
 *
 *   correct option is uniquely the longest   256 / 865  =  29.6%   (chance ≈ 25%)
 *   duplicate options                          0
 *   "none/all of the above"                    1
 *   answer position                            0:211  1:271  2:205  3:178
 *
 * That is a healthy corpus, and it is the bar generated questions have to clear. The thresholds
 * below are set against it rather than against a guess: 29.6% is the observed rate for questions
 * written by a careful human, so a batch is only flagged well above it.
 */

export interface MCQ {
  prompt: string;
  options: string[];
  answer: number;
  explain?: string;
}

export interface MCQIssue {
  index: number;
  kind: 'duplicate-options' | 'meta-option' | 'empty-option' | 'duplicate-prompt'
    | 'answer-in-prompt' | 'explain-contradicts-key' | 'key-disputed';
  detail: string;
}

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** "None of the above" and friends: the prompt forbids them; this is what enforces it. */
const META_OPTION = /^\s*(none|all|both|any)\s+of\s+(the\s+)?(above|these|them)\s*\.?\s*$/i;

/**
 * Deterministic defects — no model involved, so these are free and always run.
 *
 * Each one is a question that cannot be a good question regardless of subject matter:
 *   • two identical options — one of them is unmarkable, and if the duplicate IS the key the
 *     learner is marked wrong for picking the identical text. The comment on
 *     `shuffleQuestionOptions` records that local models emit this "often enough", and nothing
 *     rejected it.
 *   • "none of the above" — explicitly forbidden by the authoring rule, never enforced.
 *   • an empty or one-character option — a throwaway distractor, which the rule also forbids.
 *   • the answer restated in the prompt — the question answers itself.
 *   • an `explain` that quotes a DIFFERENT option than the one marked correct — the single most
 *     reliable signal of an off-by-one key, which is the dominant failure mode when a model is
 *     asked for a 0-based index.
 */
export function structuralIssues(qs: MCQ[]): MCQIssue[] {
  const issues: MCQIssue[] = [];
  const seenPrompt = new Map<string, number>();

  qs.forEach((q, i) => {
    const opts = q.options ?? [];

    const p = norm(q.prompt);
    if (p) {
      const first = seenPrompt.get(p);
      if (first !== undefined) issues.push({ index: i, kind: 'duplicate-prompt', detail: `same question as #${first + 1}` });
      else seenPrompt.set(p, i);
    }

    const normed = opts.map(norm);
    const dupes = normed.filter((o, j) => o && normed.indexOf(o) !== j);
    if (dupes.length) issues.push({ index: i, kind: 'duplicate-options', detail: `"${opts[normed.indexOf(dupes[0])]}" appears twice` });

    opts.forEach((o) => {
      if (META_OPTION.test(String(o))) issues.push({ index: i, kind: 'meta-option', detail: String(o) });
    });

    const empty = opts.findIndex((o) => String(o ?? '').trim().length < 2);
    if (empty >= 0) issues.push({ index: i, kind: 'empty-option', detail: `option ${empty + 1} is empty` });

    const key = opts[q.answer];
    if (key != null) {
      // The answer restated in the question. Only meaningful for a substantial option — a
      // one-word key like "TCP" legitimately appears in a question about TCP.
      const k = norm(key);
      if (k.split(' ').length >= 4 && p.includes(k)) {
        issues.push({ index: i, kind: 'answer-in-prompt', detail: `the prompt contains the answer verbatim` });
      }

      // `explain` quoting a different option than the key.
      const ex = norm(q.explain);
      if (ex) {
        // Two words is enough when the phrase is long — "serializable isolation" quoted in an
        // explanation is unambiguous, and requiring three words missed exactly that case. The
        // length floor is what keeps a short generic term ("binary search" in an explanation
        // about binary search) from carrying an accusation.
        const quoted = opts
          .map((o, j) => ({ j, n: norm(o) }))
          .filter((o) => o.n.length >= 12 && o.n.split(' ').length >= 2 && ex.includes(o.n));
        if (quoted.length === 1 && quoted[0].j !== q.answer) {
          issues.push({
            index: i, kind: 'explain-contradicts-key',
            detail: `the explanation quotes option ${quoted[0].j + 1} but option ${q.answer + 1} is marked correct`,
          });
        }
      }
    }
  });

  return issues;
}

/**
 * The "pick the longest" tell, as a batch statistic.
 *
 * Per-question this signal is meaningless — sometimes the true answer really is the wordiest — so
 * it is only judged across a batch, against the 29.6% measured on the hand-authored corpus. The
 * threshold is 60%: comfortably above anything a careful author produces, low enough to catch the
 * failure the rule describes (a detailed correct answer beside terse throwaway distractors), and
 * it needs at least four questions before it says anything at all.
 */
export function longestAnswerRate(qs: MCQ[]): { rate: number; n: number; gameable: boolean } {
  const scored = qs.filter((q) => Array.isArray(q.options) && q.options.length > 1
    && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < q.options.length);
  if (scored.length < 4) return { rate: 0, n: scored.length, gameable: false };
  let hits = 0;
  for (const q of scored) {
    const lens = q.options.map((o) => String(o).length);
    const mx = Math.max(...lens);
    if (lens[q.answer] === mx && lens.filter((l) => l === mx).length === 1) hits++;
  }
  const rate = hits / scored.length;
  return { rate, n: scored.length, gameable: rate >= 0.6 };
}

/**
 * The prompt for an INDEPENDENT re-solve of the batch.
 *
 * This is the only check here that costs a model call, and it is the only one that can speak to
 * whether the key is actually right. The design constraint is that the second call must not be
 * able to copy the first: it is shown the questions and the options, never the marked answer, and
 * never the explanation (which usually gives the key away). What comes back is compared with the
 * key, and a disagreement is a DISPUTE, not a verdict — see `reconcile`.
 */
export function resolvePrompt(qs: MCQ[]): { system: string; user: string } {
  return {
    system: 'You are answering a multiple-choice test. For each question, choose the single best option. '
      + 'Answer from your own knowledge — no option is marked and no hint is given. '
      + 'Respond ONLY as JSON: {"answers":[{"q":1,"choice":<1-based option number>,"confident":true|false}]}',
    user: qs.map((q, i) =>
      `Q${i + 1}. ${q.prompt}\n${q.options.map((o, j) => `  ${j + 1}. ${o}`).join('\n')}`).join('\n\n'),
  };
}

/**
 * Compare an independent re-solve against the stored key.
 *
 * ── Why disagreement is not proof of a wrong key ────────────────────────────
 * The re-solve uses the same model that wrote the question, so its errors are correlated with the
 * author's — it is a consistency check, not an oracle. Treating every disagreement as a bug would
 * throw away good hard questions, which is the opposite of what a difficulty ladder needs.
 *
 * What it IS reliable for is the off-by-one: a model asked for a 0-based index into an array it
 * just wrote gets the index wrong far more often than it gets the subject wrong, and that failure
 * has a fingerprint this can see — the re-solve consistently lands one position away from the key
 * across the whole batch. `offByOne` reports that, and it is worth acting on where a single
 * disagreement is not.
 *
 * So: individual disagreements are surfaced as `key-disputed` for a human or a repair round to
 * look at, and only the batch-level shift is called out as a defect.
 */
export function reconcile(qs: MCQ[], answers: { q: number; choice: number; confident?: boolean }[]): {
  issues: MCQIssue[];
  agreed: number;
  scored: number;
  offByOne: boolean;
} {
  const byQ = new Map(answers.filter((a) => Number.isInteger(a.q)).map((a) => [a.q - 1, a]));
  const issues: MCQIssue[] = [];
  let agreed = 0, scored = 0, shifted = 0;

  qs.forEach((q, i) => {
    const a = byQ.get(i);
    if (!a || !Number.isInteger(a.choice)) return;
    const chose = a.choice - 1;                       // the re-solve answers 1-based
    if (chose < 0 || chose >= q.options.length) return;
    scored++;
    if (chose === q.answer) { agreed++; return; }
    if (chose === q.answer + 1 || chose === q.answer - 1) shifted++;
    // Only a CONFIDENT disagreement is worth reporting. An unsure second opinion on a hard
    // question is exactly what a hard question should produce.
    if (a.confident !== false) {
      issues.push({
        index: i, kind: 'key-disputed',
        detail: `answered independently as option ${a.choice}, but option ${q.answer + 1} is marked correct`,
      });
    }
  });

  // A batch where most disagreements are exactly one position away is an indexing bug, not a
  // knowledge gap. Needs a real sample before it means anything.
  const disagreed = scored - agreed;
  const offByOne = scored >= 4 && disagreed >= 3 && shifted / disagreed >= 0.8;
  return { issues, agreed, scored, offByOne };
}

/** One line for the provenance record. */
export function summariseMcq(issues: MCQIssue[], n: number): string {
  if (!issues.length) return `${n} questions, no defects found`;
  const byKind = new Map<string, number>();
  for (const i of issues) byKind.set(i.kind, (byKind.get(i.kind) ?? 0) + 1);
  return `${n} questions, ${issues.length} defect(s): `
    + [...byKind].map(([k, c]) => `${c}× ${k}`).join(', ');
}
