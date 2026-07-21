import { createHash } from 'node:crypto';
import { query } from '../db.js';
import { upsert, upsertNothing } from '../dialect.js';
import { generate } from './provider.js';
import { upsertEmbedding } from './embeddings.js';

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

export async function genJSON<T = any>(system: string, user: string, maxTokens = 4096): Promise<T> {
  const sys = system + '\nRespond with ONLY valid JSON — no prose, no markdown fences.';
  try {
    return parseJSON<T>(await generate(sys, user, { json: true, maxTokens }));
  } catch (e) {
    // One repair attempt.
    const repaired = await generate(sys, user + '\n\nReturn STRICT valid JSON only.', { json: true, maxTokens, temperature: 0.2 });
    return parseJSON<T>(repaired);
  }
}

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const isStr = (x: any) => typeof x === 'string' && x.length > 0;

// ── Auto-classification ("Detect category") — heuristic first (offline), then LLM ──
const DOMAINS = ['dsa', 'os', 'dbms', 'cn', 'oop', 'lang', 'cyber'];
const CYBER_CATS = ['web', 'crypto', 'forensics', 'reversing', 'pwn', 'network', 'osint', 'stego', 'cloud', 'misc'];
export async function detectDomain(topic?: string): Promise<string> {
  const t = (topic || '').toLowerCase();
  const kw: [string, RegExp][] = [
    ['cyber', /(security|exploit|vulnerab|xss|sql ?inject|crypto|forensic|pentest|ctf|malware|owasp|ssrf|csrf|jwt|steg)/],
    ['os', /(operating system|process|thread|deadlock|scheduling|page ?replace|virtual memory|semaphore|mutex|kernel|paging|concurrency)/],
    ['dbms', /(database|\bsql\b|normal ?form|transaction|\bindex|acid|\bjoin\b|b-?tree|relational|dbms)/],
    ['cn', /(network|\btcp\b|\budp\b|\bip\b|routing|\bdns\b|osi|subnet|congestion|packet|ethernet)/],
    ['oop', /(object.?orient|inheritance|polymorph|encapsulat|design pattern|solid principle|abstraction)/],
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

// Post-generation defence in depth: shuffle each question's options (updating the
// answer index) so the correct answer never sits at a predictable position even
// if the model was lazy. Deterministic bias in position is removed here; the
// length balance is enforced by MCQ_BALANCE_RULE in the prompt.
function shuffleQuestionOptions(qs: any[]): void {
  for (const q of qs) {
    if (!Array.isArray(q.options) || typeof q.answer !== 'number') continue;
    const correct = q.options[q.answer];
    const idx = q.options.map((_: unknown, i: number) => i);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    q.options = idx.map((i: number) => q.options[i]);
    q.answer = q.options.indexOf(correct);
  }
}

export interface GenSpec {
  kind: 'content' | 'quiz' | 'resources' | 'resource_text' | 'practice' | 'code_exercise' | 'lab';
  domain?: string; topic?: string; difficulty?: string; count?: number;
  trackSlug?: string; language?: string; category?: string;
  mode?: 'guided' | 'practice';
}

// ── Generators ───────────────────────────────────────────────────────────────
async function genContent(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'a core concept', diff = spec.difficulty ?? 'beginner';
  // Two-step for robustness: a tiny JSON for the title, then the body as PLAIN markdown
  // (packing a long markdown body inside JSON is where local models most often break).
  const meta = await genJSON<{ title: string }>(
    `You title technical lessons for developers. Domain: ${domain}, difficulty: ${diff}.`,
    `Give a concise lesson title about "${topic}". JSON: {"title":"..."}.`, 200,
  );
  const title = isStr(meta.title) ? meta.title : `${topic} (${domain})`;
  const body = await generate(
    `You write practical, intuition-first technical lessons for developers — teach understanding, not rote. Domain: ${domain}, difficulty: ${diff}.`,
    `Write the lesson "${title}" about "${topic}". 300-500 words of GitHub-flavored markdown with at least one fenced code example and a short "why it matters / where you'll use it" note. Output ONLY the markdown (no JSON, no preamble).`,
    { maxTokens: 2500, temperature: 0.5 },
  );
  if (!isStr(body) || body.length < 120) throw new Error('generation validation: lesson body too short');
  const slug = topic.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 40) + '-ai-' + md5(title).slice(0, 4);
  const trackId = await trackBySlugOrDomain(spec.trackSlug, domain);
  const r = await query<{ id: number }>(
    `insert into lessons (track_id, slug, title, kind, body, order_index) values ($1,$2,$3,'read',$4,200)
     ${upsert('track_id, slug', 'body=excluded.body', 'body=values(body)', true)} returning id`,
    [trackId, slug, title, body],
  );
  await upsertEmbedding('lesson', String(r.rows[0].id), title + ' ' + body.slice(0, 1200)).catch(() => {});
  return { type: 'lesson', id: r.rows[0].id, title };
}

async function genQuiz(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'core concepts', diff = spec.difficulty ?? 'beginner';
  const n = Math.min(8, Math.max(3, spec.count ?? 5));
  const obj = await genJSON<{ title: string; questions: any[] }>(
    `You write ${diff}-level multiple-choice quiz questions that test understanding (not trivia) for ${domain}. ${MCQ_BALANCE_RULE}`,
    `Create a quiz titled about "${topic}" with ${n} questions. JSON: {"title":"...","questions":[{"prompt":"...","options":["a","b","c","d"],"answer":<0-based index of correct option>,"explain":"why"}]}. ${MCQ_BALANCE_RULE}`,
    4000,
  );
  const err = validQuestions(obj.questions);
  if (err) throw new Error('quiz invalid: ' + err);
  shuffleQuestionOptions(obj.questions);
  const trackId = await trackBySlugOrDomain(spec.trackSlug, domain);
  const r = await query<{ id: number }>(
    `insert into quizzes (track_id, title, questions, generated_by) values ($1,$2,$3,'generated') returning id`,
    [trackId, obj.title || `Quiz: ${topic}`, JSON.stringify(obj.questions)],
  );
  return { type: 'quiz', id: r.rows[0].id, title: obj.title, questions: obj.questions.length };
}

async function genResources(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'the topic', level = spec.difficulty ?? 'all';
  const obj = await genJSON<{ resources: any[] }>(
    `You curate high-quality learning resources. Prefer well-known, real sources (official docs, classic books, reputable sites).`,
    `List 6 learning resources for "${topic}" (${domain}, ${level} level). JSON: {"resources":[{"title":"...","url":"https://...","kind":"article|video|book|docs|tool|course|paper","level":"beginner|intermediate|advanced|all","note":"one line why it's good"}]}.`,
    2500,
  );
  const list = obj.resources;
  if (!Array.isArray(list) || !list.length) throw new Error('no resources');
  let inserted = 0;
  for (const r of list) {
    if (!isStr(r.title)) continue;
    // Only keep http(s) URLs — never store javascript:/data: schemes from model output.
    const safeUrl = typeof r.url === 'string' && /^https?:\/\//i.test(r.url) ? r.url : null;
    const res = await query<{ id: number }>(
      `insert into resources (domain, topic, title, url, kind, level, note, source)
       values ($1,$2,$3,$4,$5,$6,$7,'generated') ${upsertNothing('topic, title', 'id')} returning id`,
      [domain, topic, r.title, safeUrl, r.kind ?? 'article', r.level ?? level, r.note ?? null],
    );
    if (res.rows[0]) { inserted++; await upsertEmbedding('resource', String(res.rows[0].id), `${r.title} ${r.note ?? ''} ${topic}`).catch(() => {}); }
  }
  return { type: 'resources', inserted, note: 'AI-suggested — verify links before relying on them.' };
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
  if (!isStr(body) || body.length < 150) throw new Error('generation validation: article body too short');
  const r = await query<{ id: number }>(
    `insert into resources (domain, topic, title, url, kind, level, note, body, source)
     values ($1,$2,$3,null,'text',$4,$5,$6,'generated')
     ${upsert('topic, title', 'body=excluded.body, note=excluded.note', 'body=values(body), note=values(note)', true)} returning id`,
    [domain, topic, title, level, isStr(meta.note) ? meta.note : null, body],
  );
  await upsertEmbedding('resource', String(r.rows[0].id), `${title} ${body.slice(0, 1200)}`).catch(() => {});
  return { type: 'resource_text', id: r.rows[0].id, title };
}

async function genPractice(spec: GenSpec) {
  const domain = spec.domain ?? 'dsa', topic = spec.topic ?? 'core concepts', diff = spec.difficulty ?? 'beginner';
  const n = Math.min(10, Math.max(3, spec.count ?? 6));
  const obj = await genJSON<{ questions: any[] }>(
    `You write ${diff}-level practice MCQs that build real understanding for ${domain}. ${MCQ_BALANCE_RULE}`,
    `Create ${n} practice questions on "${topic}". JSON: {"questions":[{"prompt":"...","options":["a","b","c","d"],"answer":<0-based index>,"explain":"why"}]}. ${MCQ_BALANCE_RULE}`,
    4000,
  );
  const err = validQuestions(obj.questions);
  if (err) throw new Error('practice invalid: ' + err);
  shuffleQuestionOptions(obj.questions);
  let inserted = 0;
  for (const q of obj.questions) {
    const qhash = md5(domain + q.prompt);
    const r = await query<{ id: number }>(
      `insert into practice_questions (qhash, domain, topic, difficulty, prompt, options, answer, explain_md, source)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'generated') ${upsertNothing('qhash', 'id')} returning id`,
      [qhash, domain, topic, diff, q.prompt, JSON.stringify(q.options), q.answer, q.explain ?? null],
    );
    if (r.rows[0]) inserted++;
  }
  return { type: 'practice', inserted, difficulty: diff };
}

async function genCodeExercise(spec: GenSpec) {
  const language = spec.language ?? 'python', topic = spec.topic ?? 'basics', diff = spec.difficulty ?? 'beginner';
  // The model provides the task, a reference solution, and test INPUTS. We DERIVE the
  // expected outputs by running the reference solution — so tests are consistent by
  // construction (the reference solution defines correctness). Reject if it won't run.
  // Metadata + test inputs as small JSON (no code packed inside → reliable parsing)…
  const obj = await genJSON<any>(
    `You design runnable ${language} exercises judged by stdin→stdout. The program reads all input from stdin and writes only the answer to stdout.`,
    `Create a ${diff} ${language} exercise on "${topic}". JSON only: {"slug":"kebab-case","title":"...","prompt":"clear task incl. exact input & output format","inputs":["stdin for test 1","stdin for test 2","stdin for test 3"]}. Keep each stdin short.`,
    1200,
  );
  if (!isStr(obj.slug) || !isStr(obj.prompt) || !Array.isArray(obj.inputs) || obj.inputs.length < 2)
    throw new Error('invalid exercise shape');
  // …and the reference solution as PLAIN code (a big program inside JSON is what breaks models).
  let solution = await generate(
    `You write correct, complete ${language} programs. Read all input from stdin; print only the answer to stdout.`,
    `Write a ${language} program solving this task:\n\n${obj.prompt}\n\nOutput ONLY the code (no markdown fences, no explanation).`,
    { maxTokens: 1500, temperature: 0.2 },
  );
  solution = solution.replace(/^```[a-z]*\n?/i, '').replace(/```\s*$/i, '').trim();
  obj.solution = solution;
  obj.starter = `# Read from stdin, print the answer to stdout.\n`;
  const { runCode } = await import('../code/runner.js');
  const tests: { stdin: string; expected: string }[] = [];
  for (const stdin of obj.inputs.slice(0, 5)) {
    const r = await runCode(language, obj.solution, String(stdin), 10000);
    if (!r.ok) throw new Error('generation validation: reference solution did not run cleanly');
    tests.push({ stdin: String(stdin), expected: r.stdout });
  }
  if (!tests.length) throw new Error('generation validation: no runnable tests');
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

const GENERATORS: Record<GenSpec['kind'], (s: GenSpec) => Promise<any>> = {
  content: genContent, quiz: genQuiz, resources: genResources, resource_text: genResourceText,
  practice: genPractice, code_exercise: genCodeExercise, lab: genLab,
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
        await query(`update gen_jobs set status='done', result=$2, provider='ollama', updated_at=now() where id=$1`, [job.id, JSON.stringify(result)]);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // 'rejected' = the generated content failed its own quality/exploit gate (user can retry);
        // 'error' = an infrastructure problem (Docker/model unreachable) the user must fix first.
        // Labs use explicit 'lab rejected:' / 'lab error:' prefixes; keep legacy heuristics for others.
        const status = msg.startsWith('lab error:') ? 'error'
          : msg.startsWith('lab rejected:') || msg.includes('validation') || msg.includes('failed its own') || msg.includes('not capturable') ? 'rejected'
          : 'error';
        await query(`update gen_jobs set status=$3, error=$2, updated_at=now() where id=$1`, [job.id, msg.slice(0, 1000), status]);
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
