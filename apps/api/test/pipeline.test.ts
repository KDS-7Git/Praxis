/**
 * Tests for the content-pipeline layer: the prerequisite graph, URL canonicalisation, and the
 * verifiers that decide what is allowed to reach the database.
 *
 * Everything here is offline and deterministic. The network-dependent half (does this URL
 * resolve, does the model repair its answer) is exercised by the probe scripts, because a unit
 * test that depends on youtube.com being up is a unit test that fails on a train.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PREREQS, allPrereqs, depth, edges, unknownSlugs, unmetPrereqs, scheduleByReadiness, readinessNote,
} from '../src/ai/prereq.js';
import { MASTER_TOPICS, type CoverageStatus } from '../src/ai/topics.js';
import { canonicalizeUrl, extractTitle, summariseLinks } from '../src/ai/verify/links.js';
import { pass, fixed, repair, reject, minLength, hasSections, forbids, sha } from '../src/ai/pipeline.js';
import { _internals } from '../src/ai/pipelines/resources.js';
import { _internals as reviewInternals } from '../src/ai/pipelines/review.js';
import { _internals as lessonInternals } from '../src/ai/pipelines/lesson.js';
import {
  structuralIssues, longestAnswerRate, resolvePrompt, reconcile,
} from '../src/ai/verify/mcq.js';

// ── The prerequisite graph ──────────────────────────────────────────────────

test('every slug in the prerequisite graph is a real master topic', () => {
  assert.deepEqual(unknownSlugs(), [],
    'a typo here silently drops an edge — the topic just never waits for anything');
});

test('the prerequisite graph is acyclic', () => {
  // Depth is computed with a cycle guard that resolves a cycle to 0 rather than recursing
  // forever, so a cycle would NOT show up as a stack overflow. Detect it properly instead.
  const WHITE = 0, GREY = 1, BLACK = 2;
  const colour = new Map<string, number>();
  const stack: string[] = [];
  const visit = (n: string): string[] | null => {
    if (colour.get(n) === BLACK) return null;
    if (colour.get(n) === GREY) return [...stack.slice(stack.indexOf(n)), n];
    colour.set(n, GREY); stack.push(n);
    for (const p of PREREQS[n] ?? []) { const c = visit(p); if (c) return c; }
    stack.pop(); colour.set(n, BLACK);
    return null;
  };
  for (const t of MASTER_TOPICS) {
    const cycle = visit(t.slug);
    assert.equal(cycle, null, `cycle: ${cycle?.join(' → ')}`);
  }
});

test('a topic never lists itself, directly or transitively, as a prerequisite', () => {
  for (const t of MASTER_TOPICS) {
    assert.ok(!allPrereqs(t.slug).has(t.slug), `${t.slug} requires itself`);
  }
});

test('the foundations are roots and the composites are not', () => {
  for (const root of ['array', 'string', 'math', 'recursion', 'greedy', 'bit-manipulation']) {
    assert.equal(depth(root), 0, `${root} should be a foundation`);
  }
  // The edge the live plan violated: a segment tree is built out of a tree, which is built out
  // of recursion. If this ever collapses to 0 the inversion is back.
  assert.ok(depth('advanced-data-structures') >= 2,
    'segment trees / BIT must sit above trees, which sit above recursion');
  assert.ok(depth('shortest-path') > depth('graph'));
  assert.ok(depth('trie') > depth('tree'));
});

test('scheduleByReadiness never emits a topic before a prerequisite that is also in the pool', () => {
  // The REAL pool from the running app on 2026-08-20, in the exact order the old comparator
  // produced — weak first, then untouched, then learning.
  const pool = [
    { slug: 'sliding-window' }, { slug: 'bit-manipulation' }, { slug: 'recursion' }, { slug: 'stack' },
    { slug: 'advanced-data-structures' }, { slug: 'divide-and-conquer' }, { slug: 'combinatorics' },
    { slug: 'queue' }, { slug: 'linked-list' }, { slug: 'trie' }, { slug: 'tree' }, { slug: 'backtracking' },
    { slug: 'heap-priority-queue' }, { slug: 'union-find' }, { slug: 'matrix' },
    { slug: 'constructive-algorithms' }, { slug: 'breadth-first-search' }, { slug: 'hash-table' },
    { slug: 'simulation' },
  ];
  const out = scheduleByReadiness(pool, () => 0);
  assert.equal(out.length, pool.length, 'scheduling must not lose or duplicate a topic');
  assert.deepEqual(new Set(out.map((t) => t.slug)), new Set(pool.map((t) => t.slug)));

  const at = new Map(out.map((t, i) => [t.slug, i]));
  for (const t of out) {
    for (const p of PREREQS[t.slug] ?? []) {
      if (!at.has(p)) continue;                       // not in the pool ⇒ already strong
      assert.ok(at.get(p)! < at.get(t.slug)!,
        `${t.slug} (position ${at.get(t.slug)}) was scheduled before its prerequisite ${p} (position ${at.get(p)})`);
    }
  }

  // The specific regression: the shipped plan put Segment Trees / BIT a full week before Trees.
  assert.ok(at.get('tree')! < at.get('advanced-data-structures')!,
    'Trees must come before Segment Trees / BIT — this is the bug the module exists for');
  assert.ok(at.get('tree')! < at.get('trie')!);
  assert.ok(at.get('queue')! < at.get('breadth-first-search')!);
  assert.ok(at.get('recursion')! < at.get('divide-and-conquer')!);
});

test('scheduleByReadiness keeps the caller ordering wherever the graph is silent', () => {
  // No edges among these, so the result must be exactly the input order.
  const pool = [{ slug: 'greedy' }, { slug: 'bit-manipulation' }, { slug: 'simulation' }, { slug: 'math' }];
  assert.deepEqual(scheduleByReadiness(pool, () => 0).map((t) => t.slug),
    ['greedy', 'bit-manipulation', 'simulation', 'math']);
});

test('scheduleByReadiness terminates on a pool it cannot fully order', () => {
  // A hand-made cycle, which the graph forbids but a future edit could introduce. The planner
  // must degrade to priority order, not hang and not drop topics.
  const saved = { a: PREREQS['greedy'], b: PREREQS['simulation'] };
  try {
    (PREREQS as Record<string, string[]>)['greedy'] = ['simulation'];
    (PREREQS as Record<string, string[]>)['simulation'] = ['greedy'];
    const out = scheduleByReadiness([{ slug: 'greedy' }, { slug: 'simulation' }], () => 0);
    assert.equal(out.length, 2, 'a cycle must not lose topics');
  } finally {
    (PREREQS as Record<string, string[]>)['greedy'] = saved.a;
    (PREREQS as Record<string, string[]>)['simulation'] = saved.b;
  }
});

test('readiness is reported against what the learner has actually reached', () => {
  const status = new Map<string, CoverageStatus>([
    ['recursion', 'untouched'], ['tree', 'weak'], ['array', 'strong'],
  ]);
  assert.deepEqual(unmetPrereqs('tree', status), ['recursion']);
  assert.deepEqual(unmetPrereqs('advanced-data-structures', status), ['tree', 'recursion'],
    'array is strong, so it is not outstanding');
  assert.match(readinessNote('advanced-data-structures', status)!, /Trees and Recursion/);
  assert.equal(readinessNote('array', status), null, 'a foundation has nothing in front of it');
});

test('the graph is sparse enough to still be a coverage-driven plan', () => {
  // A graph with an edge for every plausible relationship degenerates into "do the syllabus in
  // order", which defeats the point of planning from coverage. Guard the discipline.
  assert.ok(edges().length < MASTER_TOPICS.length * 2,
    `${edges().length} edges over ${MASTER_TOPICS.length} topics is too dense to be a real constraint`);
  for (const t of MASTER_TOPICS) {
    assert.ok((PREREQS[t.slug] ?? []).length <= 3, `${t.slug} declares too many direct prerequisites`);
  }
});

// ── URL canonicalisation ────────────────────────────────────────────────────

test('canonicalizeUrl strips what is not part of the document', () => {
  // Trailing sentence punctuation — the single most common way a live URL is stored dead.
  assert.equal(canonicalizeUrl('https://example.com/page).'), 'https://example.com/page');
  assert.equal(canonicalizeUrl('https://example.com/page,'), 'https://example.com/page');
  // Campaign parameters and fragments identify a visit, not a document.
  assert.equal(canonicalizeUrl('https://a.dev/x?utm_source=q&id=7#frag'), 'https://a.dev/x?id=7');
  // Amazon share tokens: the book may be real, the token never is.
  assert.equal(canonicalizeUrl('https://www.amazon.com/dp/013269548X/ref=cm_sw_r_cp'), 'https://www.amazon.com/dp/013269548X');
  // Host case is not meaningful; path case is.
  assert.equal(canonicalizeUrl('HTTPS://DOC.RUST-LANG.ORG/Nomicon/'), 'https://doc.rust-lang.org/Nomicon/');
});

test('canonicalizeUrl refuses anything that is not a fetchable document', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<h1>x', 'not a url', '', null, undefined,
    'ftp://files.example.com/x', 'https://localhost/x', 'https://' + 'a'.repeat(750) + '.com/x']) {
    assert.equal(canonicalizeUrl(bad as string), null, `should refuse ${String(bad).slice(0, 40)}`);
  }
});

test('extractTitle reads a document title and survives the absence of one', () => {
  assert.equal(extractTitle('<html><head><title>RFC 5681 — TCP Congestion Control</title>'),
    'RFC 5681 — TCP Congestion Control');
  assert.equal(extractTitle('<TITLE>\n  Spread   over\nlines\n</TITLE>'), 'Spread over lines');
  assert.equal(extractTitle('<title>Tom &amp; Jerry &lt;3</title>'), 'Tom & Jerry <3');
  assert.equal(extractTitle('<html>no title here</html>'), '');
  assert.equal(extractTitle(undefined), '');
});

test('summariseLinks counts the three outcomes separately', () => {
  const mk = (status: 'ok' | 'dead' | 'unknown') =>
    ({ url: 'u', original: 'u', status, httpStatus: null, reason: status, finalUrl: null, cached: false });
  assert.equal(summariseLinks([mk('ok'), mk('ok'), mk('dead'), mk('unknown')]),
    '2 verified reachable, 1 dead, 1 unverifiable');
});

// ── Verdict helpers and shared verifiers ────────────────────────────────────

test('a verdict distinguishes repairable from fatal', () => {
  assert.equal(pass('fine').ok, true);
  assert.equal(fixed(['a'], 'corrected').value?.length, 1);
  assert.equal(repair('do it again').ok, false);
  assert.equal(repair('do it again').repair, 'do it again');
  assert.equal(reject('nothing to work with').reject, 'nothing to work with');
  assert.equal(reject('x').repair, undefined, 'a fatal verdict must not offer a repair path');
});

test('minLength fails short output with an instruction, not a log line', () => {
  const v = minLength<unknown>(100, 'lesson');
  const bad = v.check('too short', {}) as { ok: boolean; repair?: string };
  assert.equal(bad.ok, false);
  assert.match(bad.repair!, /9 characters/);
  assert.equal((v.check('x'.repeat(100), {}) as { ok: boolean }).ok, true);
});

test('hasSections names exactly what is missing', () => {
  const v = hasSections<unknown>(['## Idea', '## Complexity']);
  const bad = v.check('## Idea\nsomething', {}) as { ok: boolean; repair?: string };
  assert.equal(bad.ok, false);
  assert.match(bad.repair!, /## Complexity/);
  assert.ok(!/## Idea/.test(bad.repair!.split('missing these required sections:')[1] ?? ''),
    'a section that IS present must not be listed as missing');
  assert.equal((v.check('## Idea\n## Complexity', {}) as { ok: boolean }).ok, true);
});

test('forbids scrubs deterministically when it can, and only then', () => {
  const drop = (s: string) => s.split('\n').filter((l) => !/SPOILER/.test(l)).join('\n');
  const v = forbids<unknown>('spoiler', /SPOILER/, 'Remove the spoiler.', drop);

  // Most of the text survives the scrub → deterministic fix, no model round trip.
  const ok = v.check('good line\nSPOILER: the answer\ngood line\nmore good text here', {}) as { ok: boolean; value?: string };
  assert.equal(ok.ok, true);
  assert.ok(!/SPOILER/.test(ok.value!));

  // The scrub would gut the output → hand it back to the model instead of shipping a stub.
  const gutted = v.check('SPOILER: everything\nSPOILER: also this', {}) as { ok: boolean; repair?: string };
  assert.equal(gutted.ok, false);
  assert.match(gutted.repair!, /Remove the spoiler/);

  assert.equal((v.check('nothing to see', {}) as { ok: boolean }).ok, true);
});

test('cache keys are stable and collision-resistant', () => {
  assert.equal(sha('a|b|c'), sha('a|b|c'));
  assert.notEqual(sha('a|b|c'), sha('a|b|d'));
  assert.equal(sha('x').length, 64);
});

// ── Resource verifiers (the offline half) ───────────────────────────────────

const G = (over: Partial<{ topic: string; known: Set<string> }> = {}) => ({
  domain: 'dbms', topic: 'B-tree indexes', level: 'all', want: 6,
  existing: [] as { title: string; url: string | null; kind: string; note: string | null }[],
  known: new Set<string>(), ...over,
});

test('the shape verifier drops junk rows and normalises the rest', () => {
  const r = _internals.shapeCheck.check([
    { title: 'Good', url: 'https://x.dev/a', kind: 'docs', level: 'advanced', note: 'why' },
    { title: '', url: 'https://x.dev/b', kind: 'docs', level: 'all', note: '' },       // no title
    { title: 'Odd kind', url: 'https://x.dev/c', kind: 'zzz', level: 'zzz', note: '' }, // bad enums
  ] as never, G() as never) as { ok: boolean; value?: { title: string; kind: string; level: string }[] };
  assert.equal(r.ok, true);
  assert.equal(r.value!.length, 2, 'the titleless row is dropped');
  assert.equal(r.value![1].kind, 'article', 'an unknown kind falls back rather than reaching the DB');
  assert.equal(r.value![1].level, 'all');
});

test('the shape verifier rejects a non-list outright rather than asking for a rewrite', () => {
  const r = _internals.shapeCheck.check('not a list' as never, G() as never) as { ok: boolean; reject?: string };
  assert.equal(r.ok, false);
  assert.ok(r.reject, 'a wrong-shaped response is fatal for this stage, not repairable');
});

test('the dedupe verifier matches on the canonical URL, not the literal one', () => {
  const known = new Set(['https://doc.rust-lang.org/book/']);
  const r = _internals.dedupeCheck.check([
    // Same document, dressed up with tracking and a fragment.
    { title: 'The Book', url: 'https://doc.rust-lang.org/book/?utm_source=x#ch1', kind: 'docs', level: 'all', note: '' },
    { title: 'New', url: 'https://example.dev/fresh', kind: 'article', level: 'all', note: '' },
  ] as never, G({ known }) as never) as { ok: boolean; value?: { title: string }[] };
  assert.equal(r.ok, true);
  assert.equal(r.value!.length, 1);
  assert.equal(r.value![0].title, 'New');
});

test('an all-duplicate batch asks for different sources instead of storing nothing quietly', () => {
  const known = new Set(['https://a.dev/x']);
  const r = _internals.dedupeCheck.check(
    [{ title: 'Dup', url: 'https://a.dev/x', kind: 'docs', level: 'all', note: '' }] as never,
    G({ known }) as never) as { ok: boolean; repair?: string };
  assert.equal(r.ok, false);
  assert.match(r.repair!, /already in the library/);
  assert.match(r.repair!, /a\.dev/, 'the feedback names the hosts to avoid');
});

test('the pipeline asks for more links than it needs, because verification takes a bite', () => {
  assert.ok(_internals.OVER_ASK > _internals.MIN_VERIFIED * 2,
    'measured yield after verification is roughly half, so the over-ask has to cover it');
});

// ── MCQ verification ────────────────────────────────────────────────────────

test('structural MCQ defects are caught without any subject knowledge', () => {
  const issues = structuralIssues([
    // Two options that normalise to the same string — one of them is unmarkable, and if the
    // duplicate is the key the learner is marked wrong for picking identical text.
    { prompt: 'Which is O(n)?', options: ['Linear scan', 'linear  scan!', 'Binary search'], answer: 0 },
    // Explicitly forbidden by the authoring rule, never previously enforced.
    { prompt: 'Which apply?', options: ['A', 'B', 'None of the above'], answer: 0 },
    // The explanation quotes option 1 while option 2 is marked correct — the fingerprint of an
    // off-by-one key.
    {
      prompt: 'Which isolation level prevents phantom reads?',
      options: ['Serializable isolation', 'Repeatable read isolation'], answer: 1,
      explain: 'Serializable isolation is the only level that prevents phantom reads.',
    },
    { prompt: 'Which is O(n)?', options: ['x', 'y'], answer: 0 },   // same prompt as #1
  ]);
  const kinds = issues.map((i) => i.kind);
  assert.ok(kinds.includes('duplicate-options'), `expected duplicate-options in ${kinds}`);
  assert.ok(kinds.includes('meta-option'));
  assert.ok(kinds.includes('explain-contradicts-key'));
  assert.ok(kinds.includes('duplicate-prompt'));
});

test('a clean question set produces no structural issues', () => {
  assert.deepEqual(structuralIssues([{
    prompt: 'What does the TCP three-way handshake establish?',
    options: ['Initial sequence numbers for both directions', 'A shared encryption key',
      'The maximum segment lifetime', 'The congestion window size'],
    answer: 0,
    explain: 'SYN and SYN-ACK each carry an initial sequence number, which both sides then acknowledge.',
  }]), []);
});

test('the longest-answer tell is a batch statistic judged against the authored corpus', () => {
  const long = (correctLen: number) => ({
    prompt: 'q', options: ['x'.repeat(correctLen), 'yy', 'zz', 'ww'], answer: 0,
  });
  // Every correct option uniquely the longest — gameable without reading the question.
  assert.equal(longestAnswerRate(Array.from({ length: 6 }, () => long(80))).gameable, true);
  // The hand-authored bank measures 29.6%; a batch at that level must not be flagged.
  const mixed = [long(80), long(80), { prompt: 'q', options: ['aaaa', 'bbbbbbbbbb'], answer: 0 },
    { prompt: 'q', options: ['aaaa', 'bbbbbbbbbb'], answer: 0 },
    { prompt: 'q', options: ['aaaa', 'bbbbbbbbbb'], answer: 0 },
    { prompt: 'q', options: ['aaaa', 'bbbbbbbbbb'], answer: 0 }];
  assert.equal(longestAnswerRate(mixed).gameable, false);
  // Too few questions to say anything.
  assert.equal(longestAnswerRate([long(80), long(80)]).gameable, false);
});

test('the re-solve prompt never leaks the answer it is meant to check', () => {
  const p = resolvePrompt([{
    prompt: 'Which condition ensures resources are not held indefinitely?',
    options: ['Mutual Exclusion', 'No Preemption', 'Circular Wait'], answer: 2,
    explain: 'Circular Wait is the answer.',
  }]);
  assert.ok(!/answer|explain|correct/i.test(p.user), 'the marked answer must not reach the re-solve');
  assert.ok(!p.user.includes('Circular Wait is the answer'), 'the explanation must not reach it either');
  assert.match(p.user, /1\. Mutual Exclusion/, 'options are presented 1-based');
});

test('reconcile reports disagreements but only calls out a systematic index shift', () => {
  const qs = Array.from({ length: 5 }, (_, i) => ({ prompt: `q${i}`, options: ['a', 'b', 'c', 'd'], answer: 1 }));

  // Every independent answer one position high: an indexing bug, and repairable as one.
  const shifted = reconcile(qs, qs.map((_, i) => ({ q: i + 1, choice: 3 })));
  assert.equal(shifted.offByOne, true);
  assert.equal(shifted.agreed, 0);

  // Scattered disagreement on hard questions is not an indexing bug.
  const scattered = reconcile(qs, [{ q: 1, choice: 2 }, { q: 2, choice: 2 }, { q: 3, choice: 2 },
    { q: 4, choice: 4 }, { q: 5, choice: 2 }]);
  assert.equal(scattered.offByOne, false);
  assert.equal(scattered.agreed, 4, 'choice 2 is 1-based for answer index 1');

  // An unconfident second opinion on a hard question is what a hard question should produce.
  const unsure = reconcile(qs, [{ q: 1, choice: 4, confident: false }]);
  assert.equal(unsure.issues.length, 0);
  assert.equal(reconcile(qs, [{ q: 1, choice: 4, confident: true }]).issues.length, 1);
});

test('reconcile ignores answers it cannot use rather than scoring them', () => {
  const qs = [{ prompt: 'q', options: ['a', 'b'], answer: 0 }];
  assert.equal(reconcile(qs, [{ q: 9, choice: 1 }]).scored, 0, 'an answer to a question that is not there');
  assert.equal(reconcile(qs, [{ q: 1, choice: 99 }]).scored, 0, 'an out-of-range choice');
  assert.equal(reconcile(qs, []).scored, 0);
});

// ── Code review verifiers ───────────────────────────────────────────────────

const RG = (over: Partial<{ tests: unknown }> = {}) => ({
  language: 'python', code: 'print(1)', prompt: null,
  statics: [], tests: null, ...over,
} as never);
const CTX = { round: 0, last: false };

test('static findings name the defects the sandbox cannot', () => {
  const tags = reviewInternals.staticFindings('python', 'x = 5\nfor i in range(3):\n  for j in range(3):\n    pass\n')
    .map((f) => f.tag);
  assert.ok(tags.includes('no-stdin'));
  assert.ok(tags.includes('no-stdout'));
  assert.ok(tags.includes('nested-loops'));
  const clean = reviewInternals.staticFindings('python', 'n = int(input())\nprint(n * 2)\n').map((f) => f.tag);
  assert.ok(!clean.includes('no-stdin'));
  assert.ok(!clean.includes('no-stdout'));
});

test('a review may not call a failing program correct', () => {
  const failing = RG({ tests: { passed: 0, total: 4, ran: true, failures: [
    { index: 1, ok: false, stdin: '5', expected: '15', got: '', note: 'wrong output' }] } });
  const bad = reviewInternals.consistentWithRun.check(
    '## Correctness\nThis solution is correct and handles all cases.', failing, CTX) as { ok: boolean; repair?: string };
  assert.equal(bad.ok, false);
  assert.match(bad.repair!, /FAILS test 1/);
  assert.match(bad.repair!, /Expected:\n15/, 'the repair instruction carries the real failing case');
});

test('a review may not call a passing program broken, but may still raise an edge case', () => {
  const passing = RG({ tests: { passed: 4, total: 4, ran: true, failures: [] } });
  const bad = reviewInternals.consistentWithRun.check(
    '## Correctness\nThe solution is incorrect.', passing, CTX) as { ok: boolean };
  assert.equal(bad.ok, false);
  // Hedged language about an untested edge case is legitimate review, not a contradiction.
  const hedged = reviewInternals.consistentWithRun.check(
    '## Correctness\nPasses the tests. It could fail to handle an empty input, which the tests do not cover.',
    passing, CTX) as { ok: boolean };
  assert.equal(hedged.ok, true);
});

test('the run-consistency check stays silent when there was no run to contradict', () => {
  assert.equal((reviewInternals.consistentWithRun.check('anything at all', RG(), CTX) as { ok: boolean }).ok, true);
  const notRun = RG({ tests: { passed: 0, total: 3, ran: false, failures: [] } });
  assert.equal((reviewInternals.consistentWithRun.check('This is correct.', notRun, CTX) as { ok: boolean }).ok, true);
});

test('a review that ignores the failing test is sent back', () => {
  const failing = RG({ tests: { passed: 1, total: 2, ran: true, failures: [
    { index: 2, ok: false, stdin: '7', expected: '49', got: '14', note: 'wrong output' }] } });
  const silent = reviewInternals.addressesFailure.check(
    '## Style\nVariable names could be clearer.', failing, CTX) as { ok: boolean; repair?: string };
  assert.equal(silent.ok, false);
  assert.match(silent.repair!, /fails test 2/i);
  const engaged = reviewInternals.addressesFailure.check(
    '## Correctness\nIt fails on input 7 because it doubles instead of squaring.', failing, CTX) as { ok: boolean };
  assert.equal(engaged.ok, true);
});

// ── Lesson verifiers ────────────────────────────────────────────────────────

const LG = (over: Partial<{ words: [number, number]; neighbours: unknown[] }> = {}) => ({
  domain: 'dbms', topic: 'B-trees', diff: 'intermediate', words: [450, 700] as [number, number],
  context: [], neighbours: [], ...over,
} as never);

test('the lesson word budget is enforced, and relents on the last round with a note', () => {
  const short = 'word '.repeat(100);
  const strict = lessonInternals.wordBudget.check(short, LG(), { round: 0, last: false }) as { ok: boolean; repair?: string };
  assert.equal(strict.ok, false);
  assert.match(strict.repair!, /100 words of prose; this difficulty needs 450-700/);

  // Last round: keep the lesson, but the note must make the shortfall legible — this is what
  // `meetsDepth` is derived from.
  const relented = lessonInternals.wordBudget.check(short, LG(), { round: 1, last: true }) as { ok: boolean; note?: string };
  assert.equal(relented.ok, true);
  assert.match(relented.note!, /SHORT of the 450-700 budget/);

  assert.equal((lessonInternals.wordBudget.check('word '.repeat(500), LG(), { round: 0, last: false }) as { ok: boolean }).ok, true);
});

test('the word budget counts prose, not code padding', () => {
  const padded = '## A\n\n```python\n' + 'x = 1\n'.repeat(400) + '```\n\n' + 'word '.repeat(50);
  const r = lessonInternals.wordBudget.check(padded, LG(), { round: 0, last: false }) as { ok: boolean };
  assert.equal(r.ok, false, 'a lesson padded to length with a code listing has not met the brief');
});

test('lesson structure requires headings, closed fences, and no repeated example', () => {
  const ok = '## One\ntext\n\n```python\nprint(1)\n```\n\n## Two\nmore\n\n```python\nprint(2)\n```';
  assert.equal((lessonInternals.structure.check(ok, LG(), CTX) as { ok: boolean }).ok, true);

  const unclosed = '## One\n## Two\n```python\nprint(1)\n';
  const u = lessonInternals.structure.check(unclosed, LG(), CTX) as { ok: boolean; repair?: string };
  assert.equal(u.ok, false);
  assert.match(u.repair!, /unclosed/);

  // Observed live: a generators lesson emitted the SAME nine-line example as blocks 1 and 3.
  const example = '```python\ndef filter_keywords(lines, keywords):\n'
    + '    return [l for l in lines if any(k in l for k in keywords)]\n'
    + "\nprint(filter_keywords(['a error b', 'ok'], ['error']))\n```";
  const dup = `## One\ntext\n\n${example}\n\n## Two\nmore\n\n${example}`;
  const d = lessonInternals.structure.check(dup, LG(), CTX) as { ok: boolean; repair?: string };
  assert.equal(d.ok, false);
  assert.match(d.repair!, /same code example appears more than once/);
});

test('a truncated lesson is caught rather than stored', () => {
  const cut = '## Intro\nThe write-ahead log guarantees that every change is recorded before the';
  const r = lessonInternals.notTruncated.check(cut, LG(), CTX) as { ok: boolean; repair?: string };
  assert.equal(r.ok, false);
  assert.match(r.repair!, /mid-sentence/);
  assert.equal((lessonInternals.notTruncated.check('## Intro\nIt is recorded first.', LG(), CTX) as { ok: boolean }).ok, true);
});

test('a lesson that repeats an existing one is sent somewhere new', async () => {
  const existing = 'btree page split node key pointer leaf internal balanced index disk block fanout order '
    + 'search insert delete merge underflow overflow root height logarithmic clustered secondary';
  const g = LG({ neighbours: [{ id: 7, title: 'B-Trees', track: 'DBMS', body: existing }] });
  const r = await lessonInternals.notDuplicate.check(existing + ' extra words here', g, CTX) as { ok: boolean; repair?: string };
  assert.equal(r.ok, false);
  assert.match(r.repair!, /already has "B-Trees"/);

  const different = 'transaction isolation snapshot mvcc visibility timestamp commit abort rollback '
    + 'serializable phantom anomaly write skew read committed repeatable predicate lock';
  const ok = await lessonInternals.notDuplicate.check(different, g, CTX) as { ok: boolean };
  assert.equal(ok.ok, true, 'a same-titled lesson covering different ground is not a duplicate');
});

test('SQL and shell examples are never executed, because they are session fragments', async () => {
  // The measured case: a DBMS lesson was rejected for `INSERT INTO orders …`, which of course
  // fails standalone — there is no table. It is a good example and must be skipped, not run.
  const sqlLesson = '## Logging\nEvery change is logged first.\n\n```sql\nINSERT INTO orders (user_id, product)\n'
    + "VALUES (1, 'Laptop');\nCOMMIT;\n```\n\n## Recovery\nReplay the log.\n\n```bash\npg_waldump 000000010000000000000001\nls -l pg_wal/\ncat recovery.conf\n```";
  const r = await lessonInternals.runnableExamples.check(sqlLesson, LG(), CTX) as { ok: boolean; note?: string };
  assert.equal(r.ok, true);
  assert.match(r.note!, /fragment/);
});

test('code that needs a file or the network is a fragment, not a failure', async () => {
  // Measured: a generators lesson opened 'large_file.txt' three times. The program is complete;
  // the FILE is not. There is nothing for a model to fix, so a repair round would be wasted.
  const lesson = '## Lazy reading\nGenerators stream.\n\n```python\ndef lines(path):\n'
    + "    with open(path, 'r') as f:\n        for line in f:\n            yield line.strip()\n\n"
    + "for l in lines('large_file.txt'):\n    print(l)\n```\n\n## Why\nMemory stays flat.";
  const r = await lessonInternals.runnableExamples.check(lesson, LG(), CTX) as { ok: boolean; note?: string };
  assert.equal(r.ok, true);
  assert.match(r.note!, /fragment/);
});

test('title overlap finds a near-duplicate title without matching everything', () => {
  assert.ok(lessonInternals.titleOverlap('B-Tree Indexes in Databases', 'b-tree indexes') >= 0.5);
  assert.ok(lessonInternals.titleOverlap('TCP Congestion Control', 'B-tree indexes') < 0.5);
});
