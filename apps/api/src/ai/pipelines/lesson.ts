/**
 * The lesson pipeline.
 *
 * ── What the old path checked ───────────────────────────────────────────────
 * `genContent` asked for a lesson and applied exactly one test to the result:
 *
 *     if (!isStr(body) || body.length < 120) throw new GenRejected(…)
 *
 * A hundred and twenty characters. That is the whole quality bar for a document that is then
 * inserted into `lessons`, chunked into the embedding index that Ask the Library cites from, and
 * rendered to the reader as "Lesson N of M" of a curriculum track — indistinguishable from the 693
 * hand-authored lessons beside it.
 *
 * Four specific gaps, all of which this closes:
 *
 * 1. NO GROUNDING. The app has an embedding index over its own 693 lessons and 265 resources, and
 *    `semanticSearch` to query it. It is used to index the generated lesson afterwards and never
 *    to inform it. So the one thing that makes a 7B model reliable — putting the material in front
 *    of it instead of asking it to recall — was available and unused.
 *
 * 2. NO CODE EXECUTION. The prompt demands "at least one fenced code example". Nothing runs it.
 *    Twenty-five lines away, `genCodeExercise` executes model-written code in a sandbox to derive
 *    test outputs. The same runner will happily execute a lesson's example, and a lesson whose
 *    example does not run is worse than a lesson with no example: the learner assumes their
 *    environment is broken.
 *
 * 3. NO DEDUPLICATION. Nothing compares the new lesson against the curriculum. Worse, the insert
 *    is an UPSERT on (track_id, slug) — so a regeneration that lands on the same slug silently
 *    OVERWRITES the earlier lesson's body.
 *
 * 4. WRONG PLACEMENT. `trackBySlugOrDomain` falls through to `order by order_index limit 1` — the
 *    domain's most INTRODUCTORY track — because no caller ever sets `trackSlug` and the Studio
 *    form has no field for it. Every generated lesson, at any difficulty, lands at the end of
 *    dsa-foundations / operating-systems / lang-python. They all get order_index 200, so they also
 *    tie with each other in every ordering the roadmap depends on.
 */
import { createHash } from 'node:crypto';
import { query } from '../../db.js';
import { upsert } from '../../dialect.js';
import { runPipeline, pass, repair, minLength, recordProvenance, type Verifier } from '../pipeline.js';
import { MODELS } from '../provider.js';
import { semanticSearch, upsertDocument } from '../embeddings.js';
import { diffBand, diffBrief, lessonWords, type DiffBand } from '../difficulty.js';
import { supportedLanguages } from '../../code/runner.js';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

interface Ground {
  domain: string;
  topic: string;
  diff: DiffBand;
  words: [number, number];
  /** Passages from the app's OWN corpus about this topic — the material, not a memory of it. */
  context: { title: string; text: string; type: string }[];
  /** Lessons the curriculum already has whose titles are close to this topic. */
  neighbours: { id: number; title: string; track: string; body: string }[];
}

// ── Grounding ───────────────────────────────────────────────────────────────

/** Words shared between two strings, as a fraction of the shorter one. A crude title-overlap
 *  measure, which is all that is needed to say "we already have a lesson called almost this". */
function titleOverlap(a: string, b: string): number {
  const norm = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9+#]{3,}/g) ?? []);
  const x = norm(a), y = norm(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  x.forEach((w) => { if (y.has(w)) shared++; });
  return shared / Math.min(x.size, y.size);
}

async function ground(domain: string, topic: string, difficulty: unknown): Promise<Ground> {
  const diff = diffBand(difficulty);

  // Retrieval over the app's own corpus. This is the single highest-value change in the file:
  // it turns "write a lesson about X" into "write a lesson about X, and here is what this library
  // already says about X", which is the prompt shape a small model actually wins.
  let context: Ground['context'] = [];
  try {
    const hits = await semanticSearch(`${topic} ${domain}`, { perType: 4 });
    context = hits
      .filter((h) => h.sourceType === 'lesson' || h.sourceType === 'resource')
      .slice(0, 6)
      .map((h) => ({ title: h.content.split('\n')[0].slice(0, 120), text: h.content.slice(0, 1200), type: h.sourceType }));
  } catch (e) {
    // Embeddings off or the backend down. The lesson is still worth writing; it is just written
    // ungrounded, and the provenance record will say so.
    console.warn('[lesson] no retrieval grounding:', e instanceof Error ? e.message.slice(0, 80) : e);
  }

  const near = await query<{ id: number; title: string; track: string; body: string }>(
    `select l.id as id, l.title as title, t.title as track, l.body as body
       from lessons l join tracks t on t.id = l.track_id
      where t.domain = $1
      order by l.id desc limit 400`, [domain]).catch(() => ({ rows: [] as any[] }));
  const neighbours = near.rows
    .map((r) => ({ ...r, sim: titleOverlap(r.title, topic) }))
    .filter((r) => r.sim >= 0.5)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, 5)
    .map(({ sim, ...r }) => r);

  return { domain, topic, diff, words: lessonWords(diff), context, neighbours };
}

// ── Verifiers ───────────────────────────────────────────────────────────────

const wordCount = (s: string) => (s.replace(/```[\s\S]*?```/g, ' ').match(/\S+/g) ?? []).length;

/**
 * The requested word budget, actually enforced.
 *
 * `lessonWords(diff)` has always been in the prompt — "600-900 words" — and never checked. Its
 * whole purpose is that an advanced treatment does not fit in a beginner's 300 words, so a
 * difficulty band whose length is not enforced is a difficulty band that does not exist. Prose
 * words only: a lesson padded to length with a long code listing has not met the brief.
 *
 * The floor is enforced strictly and the ceiling loosely (2x), because a lesson running long is a
 * far smaller problem than one running short, and rejecting good material for verbosity would
 * cost more than it saves.
 */
const wordBudget: Verifier<string, Ground> = {
  name: 'length',
  check: (body, g, ctx) => {
    const [lo, hi] = g.words;
    const n = wordCount(body);
    if (n < lo * 0.8) {
      // Relent on the last round, and say so. Measured: the local 7B reliably lands around 350
      // prose words no matter what is asked, so an advanced lesson (600-900) fails this twice and
      // the job goes red — a gate that rejects almost every advanced generation is a gate that
      // switches the feature off. Keeping a short lesson and RECORDING that it is short is more
      // useful than losing it, and the note is what stops it being passed off as advanced depth.
      if (ctx.last) return pass(`${n} words — SHORT of the ${lo}-${hi} budget for this difficulty`);
      return repair(`Your lesson is ${n} words of prose; this difficulty needs ${lo}-${hi}. Go deeper — add the mechanism, the worked example and the failure case. Do not pad with more code.`,
        `${n} words, wanted ${lo}-${hi}`);
    }
    if (n > hi * 2) {
      return repair(`Your lesson is ${n} words; the budget is ${lo}-${hi}. Cut it to the essential explanation.`, `${n} words`);
    }
    return pass(`${n} words (budget ${lo}-${hi})`);
  },
};

/** Markdown structure: a lesson is not a wall of text. */
const structure: Verifier<string, Ground> = {
  name: 'structure',
  check: (body) => {
    const headings = (body.match(/^#{2,4} .+$/gm) ?? []).length;
    const fences = (body.match(/```/g) ?? []).length;
    const problems: string[] = [];
    if (headings < 2) problems.push('it has fewer than two section headings');
    if (fences < 2) problems.push('it has no fenced code example');
    if (fences % 2 !== 0) problems.push('a code fence is left unclosed');
    // Repeated code blocks. Observed live: a generators lesson printed the SAME nine-line example
    // as blocks 1 and 3, so a third of the article was a copy of its own opening. Cheap to detect,
    // and a reliable sign the model padded rather than developed the topic.
    const bodies = [...body.matchAll(/```[a-zA-Z0-9+#]*\n([\s\S]*?)```/g)]
      .map((m) => m[1].replace(/\s+/g, ' ').trim())
      .filter((c) => c.length > 40);
    if (new Set(bodies).size < bodies.length) problems.push('the same code example appears more than once');
    if (!problems.length) return pass(`${headings} headings, ${fences / 2} code block(s)`);
    return repair(`Your lesson is not usable as an article: ${problems.join(', ')}. Use ## headings and put every code example in a closed \`\`\` fence.`,
      problems.join('; '));
  },
};

/**
 * Truncation. A model that runs out of budget stops mid-sentence, and `body.length < 120` waves
 * that straight through — the reader gets a lesson that simply stops.
 */
const notTruncated: Verifier<string, Ground> = {
  name: 'complete',
  check: (body) => {
    const tail = body.trimEnd().slice(-1);
    const openFence = (body.match(/```/g) ?? []).length % 2 !== 0;
    if (openFence) return repair('Your lesson ends inside an unclosed code fence — it was cut off. Write a shorter lesson that finishes.', 'unclosed fence');
    if (!/[.!?):`"'\]]|[0-9]/.test(tail)) {
      return repair('Your lesson stops mid-sentence — it was cut off. Write a shorter one that reaches a conclusion.', `ends with "${tail}"`);
    }
    return pass('ends cleanly');
  },
};

/**
 * Duplication against the curriculum.
 *
 * Deterministic and fatal-ish: if the library already has a lesson on this, generating another is
 * not an improvement, and the UPSERT means it might silently replace the first. Reported as a
 * repair so the model can pick a genuinely different angle, which is often the right outcome —
 * "B-trees" is covered, "B-tree page splits under concurrent inserts" may not be.
 */
const notDuplicate: Verifier<string, Ground> = {
  name: 'not-duplicate',
  check: (body, g) => {
    if (!g.neighbours.length) return pass('no near-title lesson in this domain');
    // Title overlap got us here; now compare the actual prose so a same-titled lesson that covers
    // different ground is not rejected on its name alone.
    const words = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9+#]{4,}/g) ?? []).slice(0, 4000));
    const mine = words(body);
    for (const n of g.neighbours) {
      const theirs = words(n.body ?? '');
      if (!theirs.size || !mine.size) continue;
      let shared = 0;
      mine.forEach((w) => { if (theirs.has(w)) shared++; });
      const jaccard = shared / (mine.size + theirs.size - shared);
      if (jaccard > 0.55) {
        return repair(
          `The library already has "${n.title}" (in ${n.track}) covering the same ground — your lesson overlaps it heavily. `
          + `Write about a DIFFERENT aspect of "${g.topic}": a specific mechanism, failure mode, or trade-off that lesson does not cover, and say so in the title.`,
          `${Math.round(jaccard * 100)}% overlap with lesson ${n.id}`);
      }
    }
    return pass(`checked against ${g.neighbours.length} near-title lesson(s)`);
  },
};

/**
 * Run the lesson's code examples.
 *
 * ── What may be executed, and what may not ──────────────────────────────────
 * Only a block that is plausibly a WHOLE PROGRAM. Getting this wrong is expensive in the wrong
 * direction: a fragment misjudged as a program fails, and a good lesson dies for it.
 *
 * Found by running it. A DBMS lesson on write-ahead logging was rejected because its example was
 *
 *     INSERT INTO orders (user_id, product) VALUES (1, 'Laptop');
 *
 * — a perfectly good illustration of a logged write, which of course fails standalone because
 * there is no `orders` table. SQL and shell examples in prose are almost always fragments of a
 * session: they assume a schema, a working directory, files that exist. They are excluded
 * outright rather than heuristically, because no amount of sniffing makes "is this snippet
 * self-contained" decidable for them.
 *
 * For the rest, a language-specific entry-point signal is required — a compiled language needs a
 * `main`, a scripting language needs a top-level statement that actually does something. Anything
 * that does not clear that bar is skipped, and skipping is recorded so the provenance never claims
 * code was proven when it was not.
 *
 * ── And a failure is worth exactly one repair round ─────────────────────────
 * On the first round a broken example is handed back with the interpreter's actual error, which is
 * concrete feedback a model can act on. On the last round it PASSES with the code marked
 * unverified. A lesson is prose first; discarding a good explanation because one example needed a
 * missing import is a worse outcome than shipping it with an honest "code not verified" on its
 * provenance record.
 */
const FENCE = /```([a-zA-Z0-9+#]*)\n([\s\S]*?)```/g;
const OBVIOUS_FRAGMENT = /^\s*(\.\.\.|…|else\b|elif\b|\}|catch\b|\)\s*;?$)/m;

/**
 * Code that needs something the sandbox does not have.
 *
 * Found by running it. A lesson on Python generators illustrated lazy file reading with
 *
 *     filter_keywords('large_file.txt', ['error', 'warning'])
 *
 * three times over. Every one failed with FileNotFoundError, and every one is a perfectly good
 * example — the program is complete, the FILE is not. Reporting that as "the code does not run"
 * is true and useless: there is nothing for the model to fix, so a repair round is wasted and the
 * provenance flag misleads. These are classified as fragments and skipped, which is what they are.
 */
const NEEDS_WORLD = /\bopen\s*\(|\bwith\s+open\b|\brequests?\.(get|post)\b|\bfetch\s*\(|\burllib\b|\bsocket\b|\bsys\.argv\b|\bos\.environ\b|\bfopen\s*\(|\bifstream\b|\bScanner\s*\(\s*new\s+File|\bhttp\.(Get|Post)\b|\bpsycopg2?\b|\bsqlite3\.connect\s*\(\s*['"`](?!:memory:)/;

/**
 * Languages whose lesson examples are conventionally complete programs, and the signal that this
 * particular block is one. Absent from the map = never executed.
 *
 * `sql` and `bash` are deliberately absent: see above.
 */
const ENTRY_POINT: Record<string, RegExp> = {
  python: /^\s*(import |from |def |class |print\(|if __name__)/m,
  javascript: /^\s*(const |let |var |function |class |console\.|import |require\()/m,
  typescript: /^\s*(const |let |var |function |class |console\.|import )/m,
  c: /\bint\s+main\s*\(/,
  cpp: /\bint\s+main\s*\(/,
  java: /\bstatic\s+void\s+main\s*\(/,
  go: /\bfunc\s+main\s*\(/,
  rust: /\bfn\s+main\s*\(/,
};

const runnableExamples: Verifier<string, Ground> = {
  name: 'code-runs',
  check: async (body, _g, ctx) => {
    const langs = new Set(supportedLanguages);
    const blocks: { lang: string; code: string }[] = [];
    let skipped = 0;
    for (const m of body.matchAll(FENCE)) {
      const lang = (m[1] || '').toLowerCase();
      const code = m[2];
      if (!langs.has(lang)) continue;
      const entry = ENTRY_POINT[lang];
      if (!entry) { skipped++; continue; }                                  // sql, bash, …
      if (code.trim().length < 20 || code.split('\n').length < 3) { skipped++; continue; }
      if (OBVIOUS_FRAGMENT.test(code) || !entry.test(code)) { skipped++; continue; }
      if (NEEDS_WORLD.test(code)) { skipped++; continue; }   // complete, but needs a file/network/db
      blocks.push({ lang, code });
    }
    if (!blocks.length) {
      return pass(skipped ? `${skipped} example(s) are fragments — not executed` : 'no runnable example');
    }

    let runCode: typeof import('../../code/runner.js').runCode;
    try { ({ runCode } = await import('../../code/runner.js')); }
    catch { return pass('sandbox unavailable — code NOT verified'); }

    const failures: string[] = [];
    let ran = 0;
    for (const b of blocks.slice(0, 3)) {
      let r;
      // A sandbox failure is not the lesson's fault. Stop checking rather than reject good prose
      // because Docker is down.
      try { r = await runCode(b.lang, b.code, '', 8000); }
      catch { return pass(`sandbox failed after ${ran} block(s) — code NOT verified`); }
      ran++;
      if (!r.ok) failures.push(`\`\`\`${b.lang}\n${b.code.slice(0, 300)}\n\`\`\`\nfailed with: ${(r.stderr || 'no output').slice(0, 300)}`);
    }
    if (!failures.length) return pass(`${ran} code example(s) executed cleanly`);

    // Last chance used up: keep the lesson, mark the code unverified. See the header note.
    if (ctx.last) {
      return pass(`${failures.length}/${ran} example(s) did not run — code NOT verified`);
    }
    return repair(
      `${failures.length} of the ${ran} code examples in your lesson do not run. I executed them:\n\n${failures.join('\n\n')}\n\n`
      + `Fix them so each is a complete, runnable program, or shorten them to clearly-illustrative fragments.`,
      `${failures.length}/${ran} examples failed`);
  },
};

// ── Prompting ───────────────────────────────────────────────────────────────

function buildPrompt(g: Ground, feedback?: string) {
  const [lo, hi] = g.words;
  const grounding = g.context.length
    ? `\n\n── What this library already says about the subject (use it for accuracy, terminology and `
      + `notation; do NOT copy it) ──\n`
      + g.context.map((c, i) => `[${i + 1}] (${c.type}) ${c.text}`).join('\n\n')
    : '';
  const avoid = g.neighbours.length
    ? `\n\nThe curriculum already covers: ${g.neighbours.map((n) => `"${n.title}"`).join(', ')}. `
      + `Do not restate those — go somewhere they do not.`
    : '';
  return {
    system: `You write practical, intuition-first technical lessons for developers — teach understanding, `
      + `not rote. Domain: ${g.domain}.\n${diffBrief('lesson', g.diff)}\n`
      + `Every fenced code example you write WILL BE EXECUTED in a sandbox. A complete example must run as `
      + `shown, with no missing imports and no placeholder identifiers. If you want to show a fragment, keep `
      + `it under three lines so it is clearly illustrative.`,
    user: `Write the lesson about "${g.topic}".\n`
      + `${lo}-${hi} words of prose (code does not count toward that), GitHub-flavoured markdown, `
      + `at least two ## sections and at least one complete fenced code example, ending with a short `
      + `"why it matters / where you'll use it" note.\n`
      + `Output ONLY the markdown — no JSON, no preamble.`
      + grounding + avoid
      + (feedback ? `\n\n── Your previous draft was rejected ──\n${feedback}` : ''),
    opts: {
      maxTokens: g.diff === 'advanced' || g.diff === 'expert' ? 4000 : 2500,
      temperature: 0.5,
      model: MODELS.gen,
    },
  };
}

// ── The pipeline ────────────────────────────────────────────────────────────

export interface LessonRunResult {
  id: number;
  title: string;
  trackId: number;
  words: number;
  checks: { name: string; ok: boolean; note?: string }[];
  grounded: boolean;
  codeVerified: boolean;
  /** False when the lesson was kept despite falling short of its difficulty band's word budget. */
  meetsDepth: boolean;
  ms: number;
}

/**
 * Generate a lesson and store it.
 *
 * `trackId` and `title` are decided by the CALLER, because both are placement decisions that the
 * pipeline has no business making — see the header note on where generated lessons currently land.
 */
export async function runLessonPipeline(opts: {
  domain: string; topic: string; difficulty?: string; title: string; trackId: number; orderIndex: number;
  figures?: number;
  illustrate?: (l: { title: string; body: string; domain: string }, n: number) => Promise<{ body: string; count: number }>;
}): Promise<LessonRunResult & { figures: number }> {
  const r = await runPipeline<Ground, string>({
    id: 'lesson',
    rev: 1,
    ground: () => ground(opts.domain, opts.topic, opts.difficulty),
    // NOT cached: "generate a lesson on X" asked twice should produce two lessons, and the
    // duplicate check is what stops the second one being the first one again.
    cacheKey: () => null,
    prompt: buildPrompt,
    // Cheapest first, and the sandbox last: there is no point executing the code in a draft that
    // is going to be rejected for stopping mid-sentence.
    verify: [
      minLength<Ground>(400, 'lesson'),
      structure,
      notTruncated,
      wordBudget,
      notDuplicate,
      runnableExamples,
    ],
    repairRounds: 1,
    // No fallback. A lesson that failed its checks is not worth storing in a curriculum, and the
    // job should say so — unlike a reading list, there is no honest partial version of "an
    // explanation of B-trees".
    degrade: () => null,
  });

  const body = r.value;
  const withFigs = opts.illustrate
    ? await opts.illustrate({ title: opts.title, body, domain: opts.domain }, opts.figures ?? 2)
    : { body, count: 0 };

  const slug = opts.topic.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 40) + '-ai-' + md5(opts.title).slice(0, 4);
  const row = await query<{ id: number }>(
    `insert into lessons (track_id, slug, title, kind, body, order_index) values ($1,$2,$3,'read',$4,$5)
     ${upsert('track_id, slug', 'body=excluded.body', 'body=values(body)', true)} returning id`,
    [opts.trackId, slug, opts.title, withFigs.body, opts.orderIndex]);
  const id = Number(row.rows[0].id);

  await upsertDocument('lesson', String(id), opts.title, withFigs.body).catch(() => {});

  const grounded = (r.ground?.context.length ?? 0) > 0;
  const codeVerified = /executed cleanly/.test(r.checks.filter((c) => c.name === 'code-runs').pop()?.note ?? '');
  // Whether the lesson actually reached the depth its difficulty band asks for. False means it was
  // kept despite being short — see the relent in `wordBudget`. Surfaced rather than buried so the
  // caller can label it instead of presenting a 350-word article as an advanced treatment.
  const meetsDepth = !/SHORT of the/.test(r.checks.filter((c) => c.name === 'length').pop()?.note ?? '');
  await recordProvenance('lesson', id, {
    pipeline: 'lesson', rev: 1, model: r.model, checks: r.checks, attempts: r.attempts, degraded: r.degraded,
  });

  return {
    id, title: opts.title, trackId: opts.trackId, words: wordCount(body),
    checks: r.checks, grounded, codeVerified, meetsDepth, ms: r.totalMs, figures: withFigs.count,
  };
}

export const _internals = { wordBudget, structure, notTruncated, notDuplicate, runnableExamples, titleOverlap, wordCount };
