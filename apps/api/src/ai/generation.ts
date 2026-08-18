import { createHash } from 'node:crypto';
import { query } from '../db.js';
import { upsert, upsertNothing } from '../dialect.js';
import { generate, providerStatus, EmptyResponseError } from './provider.js';
import { upsertEmbedding, upsertDocument } from './embeddings.js';
import { generateDiagrams, insertDiagrams, figureCount, drawFromPrompt, chooseAnchor, existingCaptions, matchHeading, type FigureStyle } from './diagrams.js';
import { renderFigure } from '../figures/render.js';
import { writeLessonBody } from '../learn/content-store.js';
import { diffBand, diffBrief, lessonWords } from './difficulty.js';

// ── JSON parsing (tolerant of code fences / prose around the JSON) ───────────
export function parseJSON<T = any>(text: string): T {
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  // Extract the first balanced {...} or [...] block.
  const start = s.search(/[{[]/);
  if (start > 0) s = s.slice(start);
  const open = s[0], close = open === '{' ? '}' : ']';
  let depth = 0, end = -1, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end > 0) s = s.slice(0, end + 1);
  return JSON.parse(s) as T;
}

/**
 * Did this throw come from the JSON layer (the model wrote something we could not read)
 * rather than from the transport (the provider is down / slow / refusing us)?
 * `parseJSON` fails with a SyntaxError from JSON.parse, or a TypeError if it was handed a
 * non-string; a provider failure is a plain Error and must NOT be blamed on the content.
 */
const isUnreadable = (e: unknown) => e instanceof SyntaxError || e instanceof TypeError;

export async function genJSON<T = any>(system: string, user: string, maxTokens = 4096): Promise<T> {
  const sys = system + '\nRespond with ONLY valid JSON — no prose, no markdown fences.';
  try {
    return parseJSON<T>(await generate(sys, user, { json: true, maxTokens }));
  } catch (e) {
    // Only a parse failure is worth a second round trip. A timeout / connection refusal /
    // budget stop will fail again identically, and retrying it doubled the wait before the
    // user saw the real reason — so those are re-thrown untouched for the infra classifier.
    if (!isUnreadable(e) && !(e instanceof EmptyResponseError)) throw e;
    // One repair attempt.
    let repaired: string;
    try {
      repaired = await generate(sys, user + '\n\nReturn STRICT valid JSON only.', { json: true, maxTokens, temperature: 0.2 });
    } catch (e2) {
      if (e2 instanceof EmptyResponseError) throw new GenRejected('The model returned an empty response twice. Try again, or pick a different model in Settings.');
      throw e2;
    }
    try {
      return parseJSON<T>(repaired);
    } catch (e2) {
      // The model's fault, and the raw text ("Unexpected end of JSON input", a stray fence,
      // half a stack frame) means nothing to the person reading the Jobs list. Say what
      // happened in a sentence they can act on; the detail goes to the server log.
      if (isUnreadable(e2)) {
        console.warn('[gen] unparseable model JSON:', (e2 as Error).message, '| first 200 chars:', String(repaired).slice(0, 200));
        throw new GenRejected('The model did not return valid JSON, even after a repair attempt. Try again — a shorter or more specific topic usually helps.');
      }
      throw e2;
    }
  }
}

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const isStr = (x: any) => typeof x === 'string' && x.length > 0;

/**
 * The model produced unusable CONTENT — its fault, not the machine's. Thrown by the
 * quality gates so the worker can classify without sniffing substrings of arbitrary
 * error text, and so the Jobs list can say "try again" instead of "something is down".
 * `detail` is written for the person reading the Jobs list, not for a log.
 */
export class GenRejected extends Error {
  constructor(public readonly detail: string) { super('content rejected: ' + detail); }
}

/**
 * Decide what a failed job means and what the user should be told.
 * Two jobs are done here that used to be conflated:
 *   • status — 'rejected' (retrying may work) vs 'error' (fix the box first);
 *   • text — a sentence for the Jobs list. Raw driver/JS text (SQL fragments,
 *     "ER_DUP_ENTRY", stack frames) is deliberately NOT stored: it was being
 *     rendered verbatim to the user, who can do nothing with it. It goes to the
 *     server log instead, where it belongs.
 */
export function classifyGenError(e: unknown): { status: 'rejected' | 'error'; text: string } {
  if (e instanceof GenRejected) return { status: 'rejected', text: e.detail };
  // A provider that answered with nothing is a content miss, not a broken box: the model ran,
  // it just emitted no text (a reasoning model spending its budget on hidden thinking, a
  // truncation, a filtered answer). Retrying genuinely works, so it must not be painted red.
  // Typed, not sniffed — the raw message carries "done_reason=…", which is log material.
  if (e instanceof EmptyResponseError)
    return { status: 'rejected', text: 'The model returned an empty response. Try again, or pick a different model in Settings.' };
  // A JSON.parse failure must never reach the user as "Unexpected end of JSON input". Model
  // output is already wrapped at the throw site (genJSON), so anything still arriving here is
  // OUR data failing to parse — the job's own stored spec — which is an infrastructure bug.
  if (e instanceof SyntaxError) {
    console.warn('[gen] unparseable internal JSON:', e.message);
    return { status: 'error', text: 'A stored job record could not be read. This is a bug on our side — the details are in the server log.' };
  }
  const raw = e instanceof Error ? e.message : String(e);
  const msg = raw.replace(/\s+/g, ' ').trim();
  // Labs tag their own two cases at the throw site (see cyber/generator.ts).
  if (msg.startsWith('lab rejected:')) return { status: 'rejected', text: msg.slice('lab rejected:'.length).trim() };
  if (msg.startsWith('lab error:')) return { status: 'error', text: msg.slice('lab error:'.length).trim() };

  const INFRA: [RegExp, string][] = [
    [/timed out after (\d+) ?ms/i, 'The AI provider did not answer in time. It may be loading the model — try again, or raise AI_CHAT_TIMEOUT_MS.'],
    [/ECONNREFUSED|fetch failed|ENOTFOUND|EAI_AGAIN|socket hang up/i, 'Could not reach the AI provider. Check that it is running and that AI_BASE_URL points at it.'],
    [/requires a real AI provider/i, 'Generation needs a real AI provider — set AI_PROVIDER=ollama (local) or anthropic.'],
    [/token budget/i, 'The daily AI token budget is used up. Raise AI_DAILY_TOKEN_BUDGET or switch to a local model.'],
    [/\b(401|403)\b|invalid[_ ]api[_ ]key|unauthorized/i, 'The AI provider rejected our credentials. Check the API key.'],
    [/\b429\b|rate ?limit/i, 'The AI provider is rate-limiting us. Wait a moment and try again.'],
    [/\b5\d\d\b:/, 'The AI provider returned a server error. Try again shortly.'],
    [/\b(model .*not found|no such model|pull the model)\b/i, 'The configured model is not installed on the provider. Pull it, or pick another in Settings.'],
    [/docker|container/i, 'The lab sandbox is unavailable. Check that Docker is running.'],
    [/ER_[A-Z_]+|Duplicate entry|duplicate key value|violates .*constraint|syntax error at or near|Unknown column|Incorrect .* value|invalid data/i,
      'The database refused the generated row. This is a bug on our side — the details are in the server log.'],
  ];
  for (const [re, text] of INFRA) if (re.test(msg)) return { status: 'error', text };

  // Legacy fallback. Every quality gate in this file and in cyber/generator.ts now throws a
  // TYPED error (GenRejected / LabRejected), so nothing should reach here — this only catches a
  // throw site that predates the typed pair or was added without one, so that a content miss
  // still lands in amber 'rejected' rather than being reported as a broken machine.
  if (/generation validation:|failed its own|not capturable|\b(quiz|practice|exercise) invalid\b/i.test(msg))
    return { status: 'rejected', text: 'The model\'s output did not pass its quality check. Try again.' };

  // Unrecognised: keep the shape of the message (it is usually ours, e.g. "no resources")
  // but never a stack frame, a file path, or a SQL statement.
  const oneLine = msg.split(/ at | {2,}/)[0].replace(/\/[\w./-]+\.(ts|js):\d+/g, '').trim();
  const safe = /^[\w ,.'"()\-—:;/+&%]{4,160}$/.test(oneLine) ? oneLine : 'Generation failed — see the server log for details.';
  return { status: 'error', text: safe };
}

// ── Auto-classification ("Detect category") — heuristic first (offline), then LLM ──
const DOMAINS = ['dsa', 'os', 'dbms', 'cn', 'oop', 'lang', 'cyber', 'core', 'aptitude', 'tools', 'systemdesign', 'webdev', 'devops', 'aiml'];
const CYBER_CATS = ['web', 'crypto', 'forensics', 'reversing', 'pwn', 'network', 'osint', 'stego', 'cloud', 'misc'];
export async function detectDomain(topic?: string): Promise<string> {
  const t = (topic || '').toLowerCase();
  const kw: [string, RegExp][] = [
    ['cyber', /(security|exploit|vulnerab|xss|sql ?inject|crypto|forensic|pentest|ctf|malware|owasp|ssrf|csrf|jwt|steg)/],
    ['os', /(operating system|process|thread|deadlock|scheduling|page ?replace|virtual memory|semaphore|mutex|kernel|paging|concurrency)/],
    ['dbms', /(database|\bsql\b|normal ?form|transaction|\bindex|acid|\bjoin\b|b-?tree|relational|dbms)/],
    ['cn', /(network|\btcp\b|\budp\b|\bip\b|routing|\bdns\b|osi|subnet|congestion|packet|ethernet)/],
    ['oop', /(object.?orient|inheritance|polymorph|encapsulat|design pattern|solid principle|abstraction)/],
    // The specific subjects must outrank the broad buckets below them: "git branching" is
    // tools, not lang; "cache pipelining" is core, not dsa.
    ['tools', /(\bgit\b|github|linux|shell script|\bbash\b|systemd|chmod|xargs|terminal|command.?line|dotfile)/],
    ['aptitude', /(aptitude|percentage|profit.?(and|&)?.?loss|ratio|proportion|syllogism|blood relation|seating arrange|reasoning|time and work|speed and distance|simple interest|compound interest|data interpretation)/],
    ['core', /(pipelin|cache|amdahl|instruction set|microarchitect|automata|turing|pumping lemma|regular language|context.?free|compiler|parser|lexer|karnaugh|flip.?flop|combinational|sequential logic|discrete math|pigeonhole|inclusion.?exclusion|software engineering|sdlc|agile|scrum)/],
    ['systemdesign', /(system design|scalab|load balanc|sharding|microservice|message queue|cap theorem|rate limit)/],
    ['devops', /(docker|kubernetes|ci\/cd|terraform|ansible|deployment pipeline|observability|prometheus|sre\b)/],
    ['aiml', /(machine learning|neural|regression|classif|deep learning|pandas|numpy|data science|statistic|hypothesis test)/],
    ['webdev', /(html|css|react|frontend|backend|rest api|\bdom\b|express\b|web development)/],
    ['lang', /(python|java\b|c\+\+|javascript|golang|\brust\b|syntax|closure|generics|language feature)/],
    ['dsa', /(array|tree|graph|dynamic programming|greedy|sorting|binary search|hash|stack|queue|recursion|algorithm|complexity|two pointer|sliding window)/],
  ];
  for (const [d, re] of kw) if (re.test(t)) return d;
  try {
    const r = await generate(`Classify a study topic into exactly one of: ${DOMAINS.join(', ')}.`, `Topic: "${topic}". Answer with ONLY the one domain code from the list.`, { maxTokens: 8, temperature: 0 });
    const m = DOMAINS.find((d) => String(r).toLowerCase().includes(d));
    if (m) return m;
  } catch { /* offline → fall through */ }
  return 'dsa';
}
export async function detectCategory(topic?: string): Promise<string> {
  const t = (topic || '').toLowerCase();
  const kw: [string, RegExp][] = [
    ['web', /(xss|\bsql\b|ssrf|idor|csrf|jwt|web|http|cookie|auth ?bypass|ssti|traversal|command ?inject)/],
    ['crypto', /(crypto|cipher|\brsa\b|\baes\b|\bxor\b|hash|encrypt|decrypt|key)/],
    ['forensics', /(forensic|memory dump|pcap|disk image|carve|metadata|log analysis)/],
    ['reversing', /(revers|binary|disassembl|ghidra|decompile)/],
    ['pwn', /(pwn|buffer overflow|\brop\b|shellcode|heap|stack smash)/],
    ['network', /(network|packet|protocol|nmap|\bport\b|traffic)/],
    ['osint', /(osint|recon|reconnaissance|footprint)/],
    ['stego', /(steg|steganograph|hidden data)/],
    ['cloud', /(cloud|\bs3\b|\baws\b|\bgcp\b|azure|metadata service|\biam\b)/],
  ];
  for (const [c, re] of kw) if (re.test(t)) return c;
  try {
    const r = await generate(`Classify a CTF/security topic into exactly one of: ${CYBER_CATS.join(', ')}.`, `Topic: "${topic}". Answer with ONLY the one category code from the list.`, { maxTokens: 8, temperature: 0 });
    const m = CYBER_CATS.find((c) => String(r).toLowerCase().includes(c));
    if (m) return m;
  } catch { /* offline → fall through */ }
  return 'web';
}

// ── Track helper ─────────────────────────────────────────────────────────────
async function ensureTrack(domain: string, title: string, slug: string): Promise<number> {
  const r = await query<{ id: number }>(
    `insert into tracks (slug, title, domain, summary, order_index)
     values ($1,$2,$3,$4,100)
     ${upsert('slug', 'title=excluded.title', 'title=values(title)', true)} returning id`,
    [slug, title, domain, `AI-assisted ${domain} material.`],
  );
  return r.rows[0].id;
}
async function trackBySlugOrDomain(trackSlug: string | undefined, domain: string): Promise<number> {
  if (trackSlug) {
    const r = await query<{ id: number }>('select id from tracks where slug=$1', [trackSlug]);
    if (r.rows[0]) return r.rows[0].id;
  }
  const r = await query<{ id: number }>('select id from tracks where domain=$1 order by order_index limit 1', [domain]);
  if (r.rows[0]) return r.rows[0].id;
  return ensureTrack(domain, `Generated: ${domain}`, `gen-${domain}`);
}

// ── Validators ───────────────────────────────────────────────────────────────
function validQuestions(qs: any): string | null {
  if (!Array.isArray(qs) || qs.length === 0) return 'no questions';
  for (const q of qs) {
    if (!isStr(q.prompt)) return 'question missing prompt';
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 6) return 'bad options';
    if (typeof q.answer !== 'number' || q.answer < 0 || q.answer >= q.options.length) return 'answer index out of range';
  }
  return null;
}

// Authoring rule shared by every MCQ generator. Without it, models write a long,
// detailed correct answer and terse throwaway distractors — making the correct
// option the longest ~85% of the time, so the quiz is gameable by "pick the
// longest". This forbids that tell explicitly.
const MCQ_BALANCE_RULE =
  'CRITICAL: all options must be similar in length and equally specific. The correct answer must NOT be the longest or most detailed option — that is a dead giveaway. Keep every option concise and put the reasoning in "explain". Each wrong option must be a specific, plausible misconception a learner could actually hold (a reversed definition, a subtly wrong value/term, an adjacent concept), never a throwaway like "none of the above" or a one-word answer. Vary which option is correct.';

/**
 * An exercise statement states the TASK. The moment it also states the method, the exercise stops
 * testing anything — and the difficulty calibration makes this worse, not better, because a harder
 * band asks the model to think about the intended algorithm and it duly writes that thinking down.
 */
const NO_SOLUTION_RULE =
  'CRITICAL — the statement must NOT contain the solution. Never name the algorithm, technique or '
  + 'data structure the solver should use ("use a greedy strategy", "sort by end time", "use a hash '
  + 'map", "this is a DP problem"), and never describe the steps of the intended approach. State '
  + 'WHAT must be computed, the input and output format, and the constraints — never HOW. Stating '
  + 'the constraints is required and is not a hint; naming the method is a hint and is forbidden.';

/**
 * Remove any sentence of a generated statement that hands over the method.
 *
 * The rule above is a prompt, and prompts lose — this is the same lesson as the interviewer's
 * technique guard. Sentence-level so the surrounding statement survives intact; constraint lines
 * ("N <= 2*10^5", "Time limit: 1.0s") are deliberately NOT matched, because a required complexity
 * is part of the problem, not a hint about how to reach it.
 */
const SOLUTION_TELL =
  /\b(?:you (?:must|should|can|need to) use|use (?:a|an|the)|apply (?:a|an|the)|the (?:intended|correct|optimal|expected) (?:approach|solution|algorithm|strategy)|this is a|hint|note that the|the trick is|solve (?:this|it) (?:using|with)|sort (?:the|them|intervals|by)|consider using)\b[^.!?]*\b(?:greedy|dynamic programming|dp\b|memoi|binary search|two pointers?|sliding window|hash (?:map|table|set)|heap|priority queue|stack|queue|trie|segment tree|fenwick|union[- ]find|dfs|bfs|topological|dijkstra|backtrack|prefix sum|monotonic|sort|recursion|bitmask|divide and conquer)/i;

export function stripSolutionHints(text: string): string {
  const s = String(text ?? '');
  if (!SOLUTION_TELL.test(s)) return s;
  // Split on blank lines first so the input/output/constraints blocks are never collapsed together.
  return s.split(/\n/)
    .map((line) => {
      if (!SOLUTION_TELL.test(line)) return line;
      const kept = line.split(/(?<=[.!?])\s+/).filter((sent) => !SOLUTION_TELL.test(sent)).join(' ').trim();
      return kept;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Post-generation defence in depth: shuffle each question's options (updating the
// answer index) so the correct answer never sits at a predictable position even
// if the model was lazy. Deterministic bias in position is removed here; the
// length balance is enforced by MCQ_BALANCE_RULE in the prompt.
function shuffleQuestionOptions(qs: any[]): void {
  for (const q of qs) {
    if (!Array.isArray(q.options) || typeof q.answer !== 'number') continue;
    // An out-of-range answer would make `correct` undefined and the re-find below return -1,
    // marking every choice wrong. Leave such a question untouched rather than corrupt it.
    if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.options.length) continue;
    const opts = q.options as unknown[];
    const idx = opts.map((_: unknown, i: number) => i);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    q.options = idx.map((i: number) => opts[i]);
    // Follow the correct option by its POSITION in the permutation, not by string equality.
    // `options.indexOf(correct)` silently pointed at the wrong choice whenever two options had
    // identical text — which local models emit often enough ("O(n)" twice, "None of the above") —
    // and produced a quiz that marked the right answer wrong.
    q.answer = idx.indexOf(q.answer);
  }
}

export interface GenSpec {
  kind: 'content' | 'quiz' | 'resources' | 'resource_text' | 'practice' | 'code_exercise' | 'lab' | 'diagram' | 'figure';
  domain?: string; topic?: string; difficulty?: string; count?: number;
  trackSlug?: string; language?: string; category?: string;
  mode?: 'guided' | 'practice';
  /** TikZ figures to draw into a generated lesson/article. 0 opts out; defaults to 2, capped at 4. */
  figures?: number;
  /** kind='diagram' | 'figure': which row. 'figure' may omit it (a standalone diagram). */
  target?: 'lesson' | 'resource';
  targetId?: number;
  /** kind='figure' only: the user's own description of the picture they want. */
  prompt?: string;
  /** kind='figure' only: the form to draw it in (see FIGURE_STYLES). */
  style?: FigureStyle;
}

/**
 * Add compiled TikZ figures to a freshly generated body.
 *
 * Isolated from the job's success path on purpose. Drawing is the slowest and least reliable
 * part of generation (a local model, a LaTeX run, and a repair pass), and an unillustrated
 * lesson is a perfectly good lesson — so anything that goes wrong here degrades to zero
 * figures and a log line rather than failing a job whose prose already succeeded.
 */
async function illustrate(
  lesson: { title: string; body: string; domain?: string },
  count: number,
): Promise<{ body: string; count: number }> {
  const n = Math.max(0, Math.min(4, Math.floor(count)));
  if (!n) return { body: lesson.body, count: 0 };
  try {
    const figs = await generateDiagrams(lesson, n);
    if (!figs.length) return { body: lesson.body, count: 0 };
    return { body: insertDiagrams(lesson.body, figs), count: figs.length };
  } catch (e) {
    console.warn('[gen] figures skipped:', (e as Error).message);
    return { body: lesson.body, count: 0 };
  }
}

/**
 * A title that does not already exist on this track, by appending " (2)", " (3)", …
 * Advisory, not a lock: a racing job could still collide, which the insert would then
 * report — but generation is single-flight, so in practice this closes the hole.
 */
async function uniqueTitle(table: 'quizzes', trackId: number, want: string): Promise<string> {
  const base = want.slice(0, 180);
  const taken = new Set(
    (await query<{ title: string }>(`select title from ${table} where track_id=$1`, [trackId])).rows
      .map((r) => r.title),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; n <= 50; n++) { const t = `${base} (${n})`; if (!taken.has(t)) return t; }
  return `${base} (${md5(base + String(taken.size)).slice(0, 6)})`;
}

// ── Generators ───────────────────────────────────────────────────────────────
async function genContent(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'a core concept', diff = diffBand(spec.difficulty);
  // Difficulty arrives as DEMANDS, not an adjective — "difficulty: advanced" alone produced
  // beginner lessons with longer words (see difficulty.ts). The word budget scales with the band
  // for the same reason: an advanced treatment does not fit in a beginner's 300 words.
  const [lo, hi] = lessonWords(diff);
  const meta = await genJSON<{ title: string }>(
    `You title technical lessons for developers. Domain: ${domain}, difficulty: ${diff}.`,
    `Give a concise lesson title about "${topic}". JSON: {"title":"..."}.`, 200,
  );
  const title = isStr(meta.title) ? meta.title : `${topic} (${domain})`;
  const body = await generate(
    `You write practical, intuition-first technical lessons for developers — teach understanding, not rote. Domain: ${domain}.\n${diffBrief('lesson', diff)}`,
    `Write the lesson "${title}" about "${topic}". ${lo}-${hi} words of GitHub-flavored markdown with at least one fenced code example and a short "why it matters / where you'll use it" note. Output ONLY the markdown (no JSON, no preamble).`,
    { maxTokens: diff === 'advanced' || diff === 'expert' ? 4000 : 2500, temperature: 0.5 },
  );
  if (!isStr(body) || body.length < 120) throw new GenRejected('The model returned an empty or near-empty lesson. Try a more specific topic.');
  // Illustrate it. A lesson with a compiled figure is the deliverable; a lesson without one is
  // still a lesson, so a figure that will not compile must never fail the job that produced it.
  const withFigs = await illustrate({ title, body, domain }, spec.figures ?? 2);
  const slug = topic.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 40) + '-ai-' + md5(title).slice(0, 4);
  const trackId = await trackBySlugOrDomain(spec.trackSlug, domain);
  const r = await query<{ id: number }>(
    `insert into lessons (track_id, slug, title, kind, body, order_index) values ($1,$2,$3,'read',$4,200)
     ${upsert('track_id, slug', 'body=excluded.body', 'body=values(body)', true)} returning id`,
    [trackId, slug, title, withFigs.body],
  );
  // Chunked, not truncated: a 1200-char slice indexed the intro and left the rest of the lesson
  // unsearchable, which is most of it — the median lesson here is ~10k chars.
  await upsertDocument('lesson', String(r.rows[0].id), title, withFigs.body).catch(() => {});
  return { type: 'lesson', id: r.rows[0].id, title, figures: withFigs.count };
}

async function genQuiz(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'core concepts', diff = diffBand(spec.difficulty);
  const n = Math.min(8, Math.max(3, spec.count ?? 5));
  const obj = await genJSON<{ title: string; questions: any[] }>(
    `You write multiple-choice quiz questions that test understanding (not trivia) for ${domain}.\n${diffBrief('question', diff)}\n${MCQ_BALANCE_RULE}`,
    `Create a quiz titled about "${topic}" with ${n} questions. JSON: {"title":"...","questions":[{"prompt":"...","options":["a","b","c","d"],"answer":<0-based index of correct option>,"explain":"why"}]}. ${MCQ_BALANCE_RULE}`,
    4000,
  );
  const err = validQuestions(obj.questions);
  if (err) throw new GenRejected('The generated quiz was malformed (' + err + '). Try again.');
  shuffleQuestionOptions(obj.questions);
  const trackId = await trackBySlugOrDomain(spec.trackSlug, domain);
  // quizzes has UNIQUE (track_id, title) and every generated quiz for a domain lands in that
  // domain's one lowest-order track, so a repeat run on the same topic collides — the local
  // model reproduces a title verbatim at its default temperature. A bare insert surfaced the
  // raw driver error ("Duplicate entry ... for key 'uq_quizzes_track_title'") as a failed job.
  // Disambiguate rather than upsert: overwriting would silently replace a hand-written seed
  // quiz that happens to share the title, and "generate another" means another quiz. An upsert
  // is also not durable here — seedContent() re-upserts every seed title on each boot with
  // generated_by='seed' (learn/service.ts), so a generated quiz that had overwritten a seed
  // title would be silently overwritten right back at the next restart.
  const title = await uniqueTitle('quizzes', trackId, obj.title || `Quiz: ${topic}`);
  const r = await query<{ id: number }>(
    `insert into quizzes (track_id, title, questions, generated_by) values ($1,$2,$3,'generated')
     ${upsertNothing('track_id, title', 'id')} returning id`,
    [trackId, title, JSON.stringify(obj.questions)],
  );
  // Backstop for the race uniqueTitle cannot close (it reads, then writes). Conflict-tolerant so
  // the driver never raises, and legible so the job does not report success on a row that was
  // never written: no returned id means the insert was swallowed by the unique key.
  if (!r.rows[0]) throw new GenRejected(`A quiz called "${title}" already exists on this track — nothing was saved. Try again.`);
  return { type: 'quiz', id: r.rows[0].id, title, questions: obj.questions.length };
}

async function genResources(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'the topic', level = spec.difficulty ?? 'all';
  const obj = await genJSON<{ resources: any[] }>(
    `You curate high-quality learning resources. Prefer well-known, real sources (official docs, classic books, reputable sites).`,
    `List 6 learning resources for "${topic}" (${domain}, ${level} level). JSON: {"resources":[{"title":"...","url":"https://...","kind":"article|video|book|docs|tool|course|paper","level":"beginner|intermediate|advanced|all","note":"one line why it's good"}]}.`,
    2500,
  );
  const list = obj.resources;
  if (!Array.isArray(list) || !list.length) throw new GenRejected('The model listed no usable resources for this topic. Try a broader topic.');
  let inserted = 0, duplicate = 0, unusable = 0;
  for (const r of list) {
    if (!isStr(r.title)) { unusable++; continue; }
    // Only keep http(s) URLs — never store javascript:/data: schemes from model output.
    const safeUrl = typeof r.url === 'string' && /^https?:\/\//i.test(r.url) ? r.url : null;
    const res = await query<{ id: number }>(
      `insert into resources (domain, topic, title, url, kind, level, note, source)
       values ($1,$2,$3,$4,$5,$6,$7,'generated') ${upsertNothing('topic, title', 'id')} returning id`,
      [domain, topic, r.title, safeUrl, r.kind ?? 'article', r.level ?? level, r.note ?? null],
    );
    // No id back = the unique key swallowed it. Both dialects report the conflict this way
    // (MySQL's no-op `id=id` leaves insertId 0; pg's `do nothing … returning id` returns no row),
    // so this count is the same on either.
    if (res.rows[0]) { inserted++; await upsertEmbedding('resource', String(res.rows[0].id), `${r.title} ${r.note ?? ''} ${topic}`).catch(() => {}); }
    else duplicate++;
  }
  // Nothing was written. That is a real outcome, not a success: reporting 'done' with a count the
  // Jobs list does not show made a job that added nothing look identical to one that added six.
  // Say which of the two ways it came to nothing, and let the user retry with a new angle.
  if (inserted === 0)
    throw new GenRejected(duplicate
      ? `All ${duplicate} suggested resources were already saved for "${topic}" — nothing new was added. Try a narrower topic.`
      : `None of the model's ${list.length} suggestions had a usable title, so nothing was saved. Try again.`);
  // Carry the shortfall in the result too, so a partial run (2 of 6 new) is legible rather than
  // reading as a clean success.
  return { type: 'resources', inserted, duplicate, unusable, note: 'AI-suggested — verify links before relying on them.' };
}

/** Text-content resource: a self-contained AI-written reference article, stored
 *  locally (kind='text') and readable inline — complements the web-link resources. */
async function genResourceText(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'the topic', level = spec.difficulty ?? 'all';
  const meta = await genJSON<{ title: string; note: string }>(
    `You title practical technical reference articles. Domain: ${domain}, level: ${level}.`,
    `Give a concise reference-article title about "${topic}" plus a one-line summary. JSON: {"title":"...","note":"..."}.`, 250,
  );
  const title = isStr(meta.title) ? meta.title : `${topic} — notes`;
  const body = await generate(
    `You write dense, practical reference notes for developers — the kind worth bookmarking. Domain: ${domain}, level: ${level}.`,
    `Write the reference article "${title}" about "${topic}". 400-700 words of GitHub-flavored markdown: key ideas, gotchas, a worked example (fenced code where apt), and a short "when to reach for this" section. Output ONLY the markdown.`,
    { maxTokens: 3000, temperature: 0.5 },
  );
  if (!isStr(body) || body.length < 150) throw new GenRejected('The model returned an empty or near-empty article. Try a more specific topic.');
  const withFigs = await illustrate({ title, body, domain }, spec.figures ?? 2);
  const r = await query<{ id: number }>(
    `insert into resources (domain, topic, title, url, kind, level, note, body, source)
     values ($1,$2,$3,null,'text',$4,$5,$6,'generated')
     ${upsert('topic, title', 'body=excluded.body, note=excluded.note', 'body=values(body), note=values(note)', true)} returning id`,
    [domain, topic, title, level, isStr(meta.note) ? meta.note : null, withFigs.body],
  );
  await upsertDocument('resource', String(r.rows[0].id), title, withFigs.body).catch(() => {});
  return { type: 'resource_text', id: r.rows[0].id, title, figures: withFigs.count };
}

async function genPractice(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'core concepts', diff = diffBand(spec.difficulty);
  const n = Math.min(10, Math.max(3, spec.count ?? 6));
  const obj = await genJSON<{ questions: any[] }>(
    `You write practice MCQs that build real understanding for ${domain}.\n${diffBrief('question', diff)}\n${MCQ_BALANCE_RULE}`,
    `Create ${n} practice questions on "${topic}". JSON: {"questions":[{"prompt":"...","options":["a","b","c","d"],"answer":<0-based index>,"explain":"why"}]}. ${MCQ_BALANCE_RULE}`,
    4000,
  );
  const err = validQuestions(obj.questions);
  if (err) throw new GenRejected('The generated questions were malformed (' + err + '). Try again.');
  shuffleQuestionOptions(obj.questions);
  let inserted = 0, duplicate = 0;
  for (const q of obj.questions) {
    // NOTE: the dedup key is (domain, prompt) — deliberately NOT topic/difficulty, so the same
    // question asked under two topic labels is stored once. The cost is that a run can be fully
    // deduplicated by questions filed under a different topic, which is why the zero case below
    // has to be reported rather than passed off as a success.
    const qhash = md5(domain + q.prompt);
    const r = await query<{ id: number }>(
      `insert into practice_questions (qhash, domain, topic, difficulty, prompt, options, answer, explain_md, source)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'generated') ${upsertNothing('qhash', 'id')} returning id`,
      [qhash, domain, topic, diff, q.prompt, JSON.stringify(q.options), q.answer, q.explain ?? null],
    );
    if (r.rows[0]) inserted++; else duplicate++;
  }
  if (inserted === 0) throw new GenRejected(`All ${duplicate} questions the model wrote for "${topic}" were already in the bank — nothing new was added. Try a narrower topic or a different difficulty.`);
  return { type: 'practice', inserted, duplicate, difficulty: diff };
}

async function genCodeExercise(spec: GenSpec) {
  const language = spec.language ?? 'python', topic = spec.topic ?? 'basics', diff = diffBand(spec.difficulty);
  const heavy = diff === 'advanced' || diff === 'expert';
  // The model provides the task, a reference solution, and test INPUTS. We DERIVE the
  // expected outputs by running the reference solution — so tests are consistent by
  // construction (the reference solution defines correctness). Reject if it won't run.
  // Metadata + test inputs as small JSON (no code packed inside → reliable parsing)…
  const obj = await genJSON<any>(
    `You design runnable ${language} exercises judged by stdin→stdout. The program reads all input from stdin and writes only the answer to stdout.\n${diffBrief('exercise', diff)}\n${NO_SOLUTION_RULE}`,
    `Create a ${diff} ${language} exercise on "${topic}". JSON only: {"slug":"kebab-case","title":"...","prompt":"clear task incl. exact input & output format AND the constraints","inputs":["stdin for test 1","stdin for test 2","stdin for test 3"]}. Keep each stdin short.`,
    heavy ? 1800 : 1200,
  );
  // Belt and braces: the rule above is a prompt, and prompts lose. Measured on a live advanced
  // generation, the statement ended "You must use the greedy strategy: sort intervals by their end
  // times and pick the first one that doesn't overlap" — the whole algorithm, handed over. That
  // makes the difficulty calibration self-defeating: the harder the band, the more the model
  // explains, so the exercise that most needs thinking is the one that requires none.
  if (isStr(obj.prompt)) obj.prompt = stripSolutionHints(obj.prompt);
  if (!isStr(obj.slug) || !isStr(obj.prompt) || !Array.isArray(obj.inputs) || obj.inputs.length < 2)
    throw new GenRejected('The model did not return a usable exercise (missing prompt, slug or test inputs). Try again.');
  // …and the reference solution as PLAIN code (a big program inside JSON is what breaks models).
  // The heavier bands get a bigger budget for the same reason the twist did: an expert-calibre
  // reference solution genuinely needs the room, and a truncated program fails to run, which
  // rejects a perfectly good exercise one step later.
  let solution = await generate(
    `You write correct, complete ${language} programs. Read all input from stdin; print only the answer to stdout.`,
    `Write a ${language} program solving this task:\n\n${obj.prompt}\n\nOutput ONLY the code (no markdown fences, no explanation).`,
    { maxTokens: heavy ? 2400 : 1500, temperature: 0.2 },
  );
  solution = solution.replace(/^```[a-z]*\n?/i, '').replace(/```\s*$/i, '').trim();
  obj.solution = solution;
  obj.starter = `# Read from stdin, print the answer to stdout.\n`;
  const { runCode } = await import('../code/runner.js');
  const tests: { stdin: string; expected: string }[] = [];
  for (const stdin of obj.inputs.slice(0, 5)) {
    const r = await runCode(language, obj.solution, String(stdin), 10000);
    if (!r.ok) throw new GenRejected('The reference solution the model wrote did not run cleanly, so the tests could not be derived. Try again.');
    tests.push({ stdin: String(stdin), expected: r.stdout });
  }
  if (!tests.length) throw new GenRejected('No runnable test case survived, so the exercise could not be graded. Try again.');
  const slug = obj.slug.replace(/[^a-z0-9-]/gi, '-').toLowerCase() + '-' + md5(obj.title ?? obj.slug).slice(0, 4);
  const r = await query<{ id: number }>(
    `insert into code_exercises (slug, title, language, difficulty, prompt, starter, tests, solution, source, order_index)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'generated',100)
     ${upsert('slug', 'prompt=excluded.prompt, tests=excluded.tests', 'prompt=values(prompt), tests=values(tests)', true)} returning id`,
    [slug, obj.title ?? topic, language, diff, obj.prompt, obj.starter ?? '', JSON.stringify(tests), obj.solution],
  );
  return { type: 'code_exercise', id: r.rows[0].id, slug, title: obj.title ?? topic, tests: tests.length, validated: true };
}

async function genLab(spec: GenSpec) {
  const { generateAndValidateLab } = await import('../cyber/generator.js');
  const mode = spec.mode === 'practice' ? 'practice' : 'guided';
  // Local models don't always produce a working exploit first try — retry a couple of
  // times, but every candidate must still PASS automated exploitation to be published.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await generateAndValidateLab(spec.category ?? 'web', spec.difficulty ?? 'easy', spec.topic ?? '', mode); }
    catch (e) { lastErr = e; }
  }
  throw lastErr instanceof Error ? lastErr : new Error('lab generation failed');
}

/**
 * Add MORE figures to an article that already exists — the reader's "add a diagram" button.
 *
 * Works on a lesson or a text resource, with or without existing figures: the captions already
 * present are fed to the planner as an avoid-list, so a second pass proposes genuinely different
 * pictures instead of redrawing the one that is already there. The new fences are appended to the
 * stored body, so they persist for every reader rather than living in one session.
 */
/** The two things that can carry figures. `tslug`/`lslug` are null for a resource. */
export type ArticleTarget = 'lesson' | 'resource';
interface ArticleRow { title: string; body: string; tt: string; domain: string; lslug: string | null; tslug: string | null }

/** One definition of "the article behind an id", shared by every figure path. */
async function loadArticle(target: ArticleTarget, id: number): Promise<ArticleRow | undefined> {
  return target === 'lesson'
    ? (await query<ArticleRow>(
        `select l.title, l.body, t.title as tt, t.domain, l.slug as lslug, t.slug as tslug from lessons l
           join tracks t on t.id = l.track_id where l.id=$1`, [id])).rows[0]
    : (await query<ArticleRow>(
        `select title, body, topic as tt, domain, null as lslug, null as tslug
           from resources where id=$1 and kind='text'`, [id])).rows[0];
}

/**
 * Persist a rewritten article body everywhere it lives: the row, the content file, the embedding.
 *
 * The content-file write is the one that is easy to forget — seeded lessons are re-read from
 * content/tracks/*.json on every boot, so a DB-only write loses the new figures at the next
 * restart. Returns whether that file sync happened (false = AI-authored lesson or a resource,
 * neither of which has a file).
 */
async function saveArticleBody(target: ArticleTarget, id: number, row: ArticleRow, body: string): Promise<boolean> {
  if (target === 'lesson') await query('update lessons set body=$1 where id=$2', [body, id]);
  else await query('update resources set body=$1 where id=$2', [body, id]);
  const persisted = target === 'lesson' && row.tslug ? await writeLessonBody(row.tslug, row.lslug!, body) : false;
  await upsertDocument(target, String(id), row.title, body).catch(() => {});
  return persisted;
}

async function genDiagram(spec: GenSpec) {
  const target: ArticleTarget = spec.target === 'resource' ? 'resource' : 'lesson';
  const id = Number(spec.targetId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('diagram: targetId is required');
  const n = Math.max(1, Math.min(4, spec.figures ?? 2));

  const row = await loadArticle(target, id);
  if (!row) throw new Error(`diagram: ${target} ${id} not found`);
  if (!isStr(row.body)) throw new Error(`diagram: ${target} ${id} has no body to illustrate`);

  const before = figureCount(row.body);
  const figs = await generateDiagrams(
    { title: row.title, body: row.body, trackTitle: row.tt, domain: row.domain }, n);
  // Nothing compiled: report it as a failed job rather than a success that changed nothing, so
  // the UI can say "couldn't draw one this time" instead of silently claiming it worked.
  if (!figs.length) throw new GenRejected('No figure survived LaTeX compilation. Try again, or reword the section you want illustrated.');

  const body = insertDiagrams(row.body, figs);
  const persisted = await saveArticleBody(target, id, row, body);
  return {
    type: 'diagram', target, id, title: row.title,
    added: figs.length, figures: before + figs.length,
    captions: figs.map((f) => f.caption), persisted,
  };
}

/**
 * Draw ONE figure to a person's own written brief, and write nothing.
 *
 * This is the other half of the diagram story. `genDiagram` decides for the reader what is
 * worth illustrating; this one is for when the reader already knows — "show me how the two
 * pointers cross" — and says so. Two consequences shape the design:
 *
 *  • It is a preview, not an edit. Nothing touches the article until the person who asked
 *    looks at the picture and says yes (`attachFigure` below). A wrong figure spliced into a
 *    shared article on the strength of one prompt is a mess someone else has to clean up.
 *  • It is equally happy with no article at all — Studio's concept-diagram card passes no
 *    target, and gets a standalone picture to look at and download.
 *
 * When there IS an article, its title, domain and text are handed to the planner so the figure
 * borrows the article's own notation, and the anchor is chosen here (during the slow job) so
 * that accepting it later is instant.
 */
async function genFigure(spec: GenSpec) {
  const prompt = String(spec.prompt ?? spec.topic ?? '').trim();
  if (prompt.length < 8) throw new Error('Describe the diagram you want in a few more words.');

  const target: ArticleTarget | null = spec.target === 'lesson' || spec.target === 'resource' ? spec.target : null;
  const id = Number(spec.targetId);
  let row: ArticleRow | undefined;
  if (target) {
    if (!Number.isInteger(id) || id <= 0) throw new Error('figure: targetId is required when target is set');
    row = await loadArticle(target, id);
    if (!row) throw new Error(`figure: ${target} ${id} not found`);
  }

  const out = await drawFromPrompt({
    prompt,
    style: spec.style,
    title: row?.title,
    domain: row?.domain ?? (spec.domain && spec.domain !== 'auto' ? spec.domain : undefined),
    context: row?.body ? row.body.slice(0, 1800) : undefined,
    avoid: row?.body ? existingCaptions(row.body) : undefined,
  });
  if (!out.diagram) {
    // Split the two failure kinds the way the Jobs list needs them: no TeX on the box is an
    // 'error' the user cannot retry their way out of; a picture LaTeX refused twice is a
    // 'rejected' that another attempt genuinely often fixes.
    if (out.unavailable) throw new Error(out.error ?? 'LaTeX is not installed on this server, so figures cannot be drawn.');
    throw new GenRejected(out.error ?? 'No figure survived LaTeX compilation. Try rewording the request.');
  }

  const anchor = row?.body ? await chooseAnchor(row.body, out.plan).catch(() => '') : '';
  return {
    type: 'figure', prompt, style: spec.style ?? 'auto',
    caption: out.plan.caption, concept: out.plan.concept, anchor,
    tikz: out.diagram.tikz, url: out.diagram.url, repaired: out.diagram.repaired,
    target, targetId: target ? id : null, title: row?.title ?? null,
  };
}

/** A caption safe to splice into markdown as `**Figure — …**`. */
function cleanCaption(s: unknown, fallback: string): string {
  const t = String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  return (t || fallback).slice(0, 160);
}

export interface AttachResult {
  ok: boolean;
  /** 404 target missing, 400 unusable source, 503 no toolchain. Only set when !ok. */
  code?: number;
  error?: string;
  detail?: string;
  caption?: string;
  anchor?: string;
  url?: string;
  figures?: number;
  persisted?: boolean;
  title?: string;
}

/**
 * Splice an already-previewed figure into an article, after re-proving it.
 *
 * The TikZ arrives from the browser, so it is treated as untrusted input even though we drew
 * it a minute ago: it is re-screened and re-COMPILED here (a cache hit, since the preview
 * compiled the identical bytes) and only a source that renders is allowed to reach a body that
 * other readers will load. Placement reuses the anchor the drawing job already chose, and falls
 * back to choosing one now if that heading is gone or was never set.
 */
export async function attachFigure(input: {
  target: ArticleTarget; id: number; tikz: string; caption?: string; concept?: string; anchor?: string;
}): Promise<AttachResult> {
  const row = await loadArticle(input.target, input.id);
  if (!row) return { ok: false, code: 404, error: `${input.target} ${input.id} not found` };
  if (!isStr(row.body)) return { ok: false, code: 400, error: 'That article has no body to add a figure to.' };

  const tikz = String(input.tikz ?? '').trim();
  if (!tikz.startsWith('\\begin{tikzpicture}') || !tikz.endsWith('\\end{tikzpicture}'))
    return { ok: false, code: 400, error: 'Expected a single \\begin{tikzpicture}…\\end{tikzpicture} source.' };

  const r = await renderFigure({ kind: 'tikz', source: tikz });
  if (!r.ok) {
    return {
      ok: false,
      code: r.unavailable ? 503 : 400,
      error: r.unavailable
        ? 'LaTeX is not available on this server, so the figure cannot be verified before saving.'
        : `That figure no longer compiles, so it was not added. ${r.error}`,
      detail: r.log?.join('\n'),
    };
  }

  const caption = cleanCaption(input.caption, 'Figure');
  const concept = String(input.concept ?? caption).slice(0, 700);
  const asked = String(input.anchor ?? '').trim();
  const anchor = (asked && matchHeading(row.body, asked)) || await chooseAnchor(row.body, { caption, concept }).catch(() => '');

  // form:'custom' because this path takes TikZ that already exists — a figure the reader
  // approved in a preview, or one pasted in. Nothing here chose a form, and claiming one
  // would put a wrong label on it if the corpus is ever audited by form.
  const body = insertDiagrams(row.body, [{ caption, concept, anchor, tikz, url: r.url, repaired: false, form: 'custom' }]);
  const persisted = await saveArticleBody(input.target, input.id, row, body);
  return {
    ok: true, caption, anchor, url: r.url, title: row.title,
    figures: figureCount(body), persisted,
  };
}

const GENERATORS: Record<GenSpec['kind'], (s: GenSpec) => Promise<any>> = {
  content: genContent, quiz: genQuiz, resources: genResources, resource_text: genResourceText,
  practice: genPractice, code_exercise: genCodeExercise, lab: genLab, diagram: genDiagram,
  figure: genFigure,
};

// ── Job queue (single-flight worker; Ollama is serialized anyway) ────────────
export async function enqueueJob(userId: number | null, spec: GenSpec): Promise<number> {
  if (!GENERATORS[spec.kind]) throw new Error('unknown generation kind: ' + spec.kind);
  const r = await query<{ id: number }>(
    `insert into gen_jobs (user_id, kind, spec, status) values ($1,$2,$3,'queued') returning id`,
    [userId, spec.kind, JSON.stringify(spec)],
  );
  kickWorker();
  return r.rows[0].id;
}

export async function getJob(id: number, userId?: number | null) {
  const r = userId == null
    ? await query('select id, kind, spec, status, result, error, provider, created_at, updated_at from gen_jobs where id=$1', [id])
    : await query('select id, kind, spec, status, result, error, provider, created_at, updated_at from gen_jobs where id=$1 and user_id=$2', [id, userId]);
  return r.rows[0] ?? null;
}
export async function listJobs(userId?: number | null, limit = 25) {
  const r = userId == null
    ? await query('select id, kind, spec, status, result, error, created_at from gen_jobs order by id desc limit $1', [limit])
    : await query('select id, kind, spec, status, result, error, created_at from gen_jobs where user_id=$1 order by id desc limit $2', [userId, limit]);
  return r.rows;
}

/** On boot, requeue any job left 'running' by a previous crash so it isn't stranded. */
export async function resetRunningJobs(): Promise<void> {
  await query(`update gen_jobs set status='queued' where status='running'`).catch(() => {});
}

let working = false;
export function kickWorker() { if (!working) processQueue().catch(() => { working = false; }); }

async function processQueue() {
  working = true;
  try {
    for (;;) {
      // Portable claim (single in-process worker → no contention): pick one, then
      // conditionally flip it to 'running'; if someone else took it, loop.
      const sel = await query<{ id: number; kind: GenSpec['kind']; spec: GenSpec }>(
        `select id, kind, spec from gen_jobs where status='queued' order by id asc limit 1`);
      if (!sel.rows.length) break;
      const job = sel.rows[0];
      const claim = await query(`update gen_jobs set status='running', updated_at=now() where id=$1 and status='queued'`, [job.id]);
      if (claim.rowCount === 0) continue;
      try {
        const spec = (typeof job.spec === 'string' ? JSON.parse(job.spec) : job.spec) as GenSpec;
        // "Detect category": the user left domain/category on Auto → let the AI (heuristic first,
        // then LLM) classify it from the topic before generating.
        if ((spec as any).domain === 'auto') (spec as any).domain = await detectDomain(spec.topic);
        if ((spec as any).category === 'auto') (spec as any).category = await detectCategory(spec.topic);
        const result = await GENERATORS[job.kind](spec);
        // Record the provider that ACTUALLY ran. This was hardcoded 'ollama', so every finished job
        // claimed Ollama even when the content came from Anthropic or the heuristic fallback —
        // which is exactly the "it isn't capturing the provider" symptom, and it also made
        // heuristic output indistinguishable from real model output after the fact.
        const st = providerStatus();
        await query(
          `update gen_jobs set status='done', result=$2, provider=$3, updated_at=now() where id=$1`,
          [job.id, JSON.stringify(result), `${st.provider}${st.genModel ? `:${st.genModel}` : ''}`.slice(0, 64)],
        );
      } catch (e) {
        const msg = e instanceof Error ? (e.stack || e.message) : String(e);
        const { status, text } = classifyGenError(e);
        console.warn(`[gen] job ${job.id} (${job.kind}) ${status}:`, msg);
        await query(`update gen_jobs set status=$3, error=$2, updated_at=now() where id=$1`, [job.id, text.slice(0, 1000), status]);
      }
    }
  } finally {
    working = false;
  }
  // Guard against a lost wake-up: a job may have been enqueued after the final empty check
  // but before `working` was cleared — re-check and restart the drain if so.
  const remaining = await query(`select 1 from gen_jobs where status='queued' limit 1`).catch(() => ({ rows: [] as unknown[] }));
  if (remaining.rows.length) kickWorker();
}
