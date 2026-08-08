import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampLevel, normalizeBrief, briefPrompt, briefSliceForLevel,
  buildHintMessages, buildFollowupMessages, getOrBuildBrief, _clearBriefCache,
  rejectSolved, sanitizeLowRungs,
  type SolutionBrief,
} from '../src/ai/mentor.js';
import { normalizeProblemId, problemKey } from '../src/ai/problemsets.js';
import { closePool } from '../src/db.js';

// The DB-backed tests below leave pooled connections open, and node:test will not exit
// while a socket is alive — the run would otherwise pass and then hang until killed.
test.after(async () => { await closePool(); });

// A resolved-problem shape (the interface is internal; this is structurally compatible).
const prob = (over: Partial<any> = {}) => ({
  problemId: 'p1', name: 'Longest Valid Parentheses', rating: 1600,
  tags: ['stack', 'dynamic-programming'], difficulty: null,
  statement: 'Given a string of ( and ), find the longest valid parenthesized substring.',
  ...over,
});

// A fully-populated private brief with UNIQUE sentinel strings per field, so a leak of any
// field into a lower-level hint is detectable by substring search.
const fullBrief = (over: Partial<SolutionBrief> = {}): SolutionBrief => ({
  understood: true,
  restatement: 'RESTATE_marker: longest run of balanced brackets',
  bruteForce: 'BRUTE_marker: check every substring O(n^2)',
  keyInsight: 'INSIGHT_marker: track indices on a stack',
  optimal: 'OPTIMAL_marker: stack of indices, one linear pass, O(n)',
  pitfalls: 'PITFALL_marker: forgetting the -1 base index',
  ladder: [
    'L0_marker reframe only',
    'L1_marker family of ideas',
    'L2_marker the data structure',
    'L3_marker the skeleton',
    'L4_marker check your code',
    'L5_marker full solution',
  ],
  ...over,
});

// ── clampLevel ───────────────────────────────────────────────────────────────
test('clampLevel keeps levels inside 0..5 and floors/handles junk', () => {
  assert.equal(clampLevel(0), 0);
  assert.equal(clampLevel(5), 5);
  assert.equal(clampLevel(-3), 0);
  assert.equal(clampLevel(9), 5);
  assert.equal(clampLevel(2.9), 2);
  assert.equal(clampLevel(undefined), 0);
  assert.equal(clampLevel('4' as any), 4);
  assert.equal(clampLevel('nonsense' as any), 0);
});

// ── normalizeBrief ───────────────────────────────────────────────────────────
test('normalizeBrief fills a full 6-rung ladder and accepts snake_case aliases', () => {
  const b = normalizeBrief({ restatement: '  hi  ', brute_force: 'bf', key_insight: 'ki', optimal: 'opt', ladder: ['only one'] });
  assert.equal(b.understood, true);
  assert.equal(b.restatement, 'hi'); // trimmed
  assert.equal(b.bruteForce, 'bf');
  assert.equal(b.keyInsight, 'ki');
  assert.equal(b.ladder.length, 6);
  assert.equal(b.ladder[0], 'only one'); // provided rung kept
  assert.ok(b.ladder[5].length > 0); // missing rungs filled from fallback
});

test('normalizeBrief tolerates missing/garbage fields without throwing', () => {
  const b = normalizeBrief({});
  assert.equal(b.ladder.length, 6);
  assert.equal(b.optimal, '');
  const b2 = normalizeBrief({ ladder: 'not-an-array', restatement: 42 });
  assert.equal(b2.ladder.length, 6);
  assert.equal(b2.restatement, ''); // non-string dropped
});

// ── briefPrompt ──────────────────────────────────────────────────────────────
test('briefPrompt demands the optimal solution and a strictly-increasing ladder', () => {
  const { system, user } = briefPrompt(prob(), false);
  assert.match(system, /OPTIMAL/);
  assert.match(system, /strictly increase/i);
  assert.match(system, /understood/);
  assert.match(user, /Longest Valid Parentheses/);
  assert.match(user, /parenthesized/); // grounded in the actual statement text
});

// ── briefSliceForLevel — the core anti-leak guarantee ────────────────────────
test('briefSliceForLevel reveals strictly more as the level rises (monotonic)', () => {
  const b = fullBrief();
  const slices = [0, 1, 2, 3, 4, 5].map((l) => briefSliceForLevel(b, l));

  // L0 must NOT contain the optimal approach, the key insight, brute force, or pitfalls.
  assert.doesNotMatch(slices[0], /OPTIMAL_marker/);
  assert.doesNotMatch(slices[0], /INSIGHT_marker/);
  assert.doesNotMatch(slices[0], /BRUTE_marker/);
  assert.doesNotMatch(slices[0], /PITFALL_marker/);

  // Each field appears only at/after its gate level.
  // keyInsight is withheld until L2: it used to be handed over at L1 with a "do NOT name it yet"
  // caveat, and models named it anyway — a one-rung leak at the bottom of the ladder.
  assert.doesNotMatch(slices[1], /INSIGHT_marker/);
  assert.match(slices[2], /INSIGHT_marker/);       // key insight from L2
  assert.doesNotMatch(slices[1], /BRUTE_marker/);
  assert.match(slices[2], /BRUTE_marker/);         // brute force from L2
  assert.doesNotMatch(slices[2], /OPTIMAL_marker/);
  assert.match(slices[3], /OPTIMAL_marker/);       // optimal from L3
  assert.doesNotMatch(slices[3], /PITFALL_marker/);
  assert.match(slices[4], /PITFALL_marker/);       // pitfalls from L4

  // Disclosure is monotonic in what it EXPOSES: the set of secret fields present at each
  // level is a superset of the level below (raw length isn't a valid proxy — ladder rung
  // wording varies — so we count which private markers have been unlocked).
  const MARKERS = [/INSIGHT_marker/, /BRUTE_marker/, /OPTIMAL_marker/, /PITFALL_marker/];
  const unlocked = (s: string) => MARKERS.filter((m) => m.test(s)).length;
  for (let l = 1; l <= 5; l++) assert.ok(unlocked(slices[l]) >= unlocked(slices[l - 1]), `level ${l} exposes fewer secrets than ${l - 1}`);
  assert.equal(unlocked(slices[0]), 0); // L0 exposes none of them
  // L1 too: below L2 the model is given the restatement and its own rung and nothing else, so it
  // cannot leak a technique it was never handed.
  assert.equal(unlocked(slices[1]), 0);

  // Every slice names the target depth for that exact level.
  for (let l = 0; l <= 5; l++) assert.match(slices[l], new RegExp(`level-${l} hint`));
});

// ── buildHintMessages ────────────────────────────────────────────────────────
test('buildHintMessages: L0 embeds the brief but never leaks the optimal solution', () => {
  const [sys, usr] = buildHintMessages(0, prob(), false, fullBrief(), 'profile summary');
  assert.match(sys.content, /hint level 0 of 5/);
  assert.match(sys.content, /Reframe the problem/); // LEVEL_GOAL[0]
  assert.match(usr.content, /PRIVATE SOLUTION BRIEF/);
  assert.doesNotMatch(usr.content, /OPTIMAL_marker/); // leak guard at L0
  assert.doesNotMatch(usr.content, /INSIGHT_marker/);
});

test('buildHintMessages: L3 may lean on the optimal approach and L5 permits code', () => {
  const l3 = buildHintMessages(3, prob(), false, fullBrief(), 's');
  assert.match(l3[1].content, /OPTIMAL_marker/);
  assert.match(l3[0].content, /Output code only if the level is 5/);
  const l5 = buildHintMessages(5, prob(), false, fullBrief(), 's');
  assert.match(l5[1].content, /OPTIMAL_marker/);
});

test('buildHintMessages: attached code is included and instructs wrong-path correction', () => {
  const [sys, usr] = buildHintMessages(4, prob(), false, fullBrief(), 's', 'def f(): return 0');
  assert.match(usr.content, /def f\(\): return 0/);
  assert.match(sys.content, /steer them off the wrong path/i);
});

test('buildHintMessages: an un-derivable problem forbids guessing a technique', () => {
  const [sys, usr] = buildHintMessages(2, prob({ tags: [], statement: null }), false, { ...fullBrief(), understood: false }, 's');
  assert.match(usr.content, /could NOT fetch or derive/i);
  assert.match(usr.content, /Do NOT guess/i);
  assert.doesNotMatch(usr.content, /PRIVATE SOLUTION BRIEF/);
});

// ── buildFollowupMessages ────────────────────────────────────────────────────
test('buildFollowupMessages: a follow-up is a bounded clarification, not a deeper hint', () => {
  const history = [{ role: 'assistant' as const, content: 'earlier hint' }, { role: 'user' as const, content: 'why?' }];
  const msgs = buildFollowupMessages(2, prob(), false, fullBrief(), 'prof', history, 'Can you explain more?');
  const sys = msgs[0].content;
  assert.match(sys, /CLARIFICATION at hint level 2 of 5/);
  assert.match(sys, /do NOT go deeper than a level-2 hint/);
  assert.match(sys, /Do NOT reveal the full solution/);
  // The brief is sliced to the CURRENT level, exactly as a hint at that level would be. This
  // builder used to embed the whole brief — optimal included — at every level, so one follow-up
  // at level 1 or 2 handed over the answer in two turns while the system prompt asked it not to.
  assert.doesNotMatch(msgs[1].content, /OPTIMAL_marker/); // gated: optimal unlocks at L3
  assert.match(msgs[1].content, /INSIGHT_marker/);        // L2 does get steering
  assert.match(msgs[1].content, /RESTATE_marker/);        // grounding at every level
  // History is threaded and the new question is appended LAST.
  assert.equal(msgs[msgs.length - 1].content, 'Can you explain more?');
  assert.ok(msgs.some((m) => m.content === 'earlier hint'));
});

test('buildFollowupMessages: must correct a wrong path instead of following it', () => {
  const sys = buildFollowupMessages(1, prob(), false, fullBrief(), 'p', [], 'Is O(n^2) fine?')[0].content;
  assert.match(sys, /do NOT follow them/);
  assert.match(sys, /correct course/i);
  assert.match(sys, /will not reach the optimal/i);
});

test('buildFollowupMessages: level 5 unlocks a full discussion', () => {
  const sys = buildFollowupMessages(5, prob(), false, fullBrief(), 'p', [], 'Show me')[0].content;
  assert.match(sys, /unlocked \(level 5\)/);
  assert.doesNotMatch(sys, /Do NOT reveal the full solution/);
});

// The leak the user actually reported: "leaking the soln code directly in 2 turns". Turn 1 is a
// low-level hint, turn 2 a follow-up — so the follow-up path must never expose more than the hint
// path at the same level. Asserted for every level rather than spot-checked, because the original
// bug was precisely that follow-up ignored the level entirely.
for (const level of [0, 1, 2, 3, 4, 5]) {
  test(`buildFollowupMessages: L${level} exposes no more than a hint at L${level}`, () => {
    const brief = fullBrief();
    const followUser = buildFollowupMessages(level, prob(), false, brief, 'p', [], 'why?')[1].content;
    const hintUser = buildHintMessages(level, prob(), false, brief, 'p')[1].content;
    for (const m of [/INSIGHT_marker/, /BRUTE_marker/, /OPTIMAL_marker/, /PITFALL_marker/]) {
      if (!m.test(hintUser)) {
        assert.doesNotMatch(followUser, m, `follow-up at L${level} leaks ${m} that a hint withholds`);
      }
    }
  });
}

test('sanitizeLowRungs: a mechanism named at L0/L1 is replaced by the generic rung', () => {
  const ladder = [
    'Restate it: find the longest window with no repeats.',
    'Use a hash map of last-seen index and slide the left edge.', // too deep for L1
    'The data structure is a map from char to index.',
    'skeleton', 'verify', 'full solution',
  ];
  const out = sanitizeLowRungs(ladder);
  assert.doesNotMatch(out[1], /hash map/i, 'L1 must not name a concrete data structure');
  assert.equal(out[0], ladder[0], 'a clean L0 rung is left alone');
  assert.equal(out[2], ladder[2], 'L2 and above are allowed to name the mechanism');
  assert.equal(out[5], ladder[5]);
});

test('sanitizeLowRungs: complexity targets are treated as mechanisms at L0/L1', () => {
  const out = sanitizeLowRungs(['Aim for O(n) time.', 'Think about a family of ideas.', 'a', 'b', 'c', 'd']);
  assert.doesNotMatch(out[0], /O\(n\)/, 'a complexity target at L0 gives away the approach');
  assert.equal(out[1], 'Think about a family of ideas.', 'a genuinely generic L1 rung survives');
});

test('buildFollowupMessages: a very long question is truncated', () => {
  const long = 'x'.repeat(5000);
  const msgs = buildFollowupMessages(2, prob(), false, fullBrief(), 'p', [], long);
  assert.equal(msgs[msgs.length - 1].content.length, 2000);
});

// ── getOrBuildBrief — the "secret" is computed ONCE and reused ────────────────
test('getOrBuildBrief builds a problem brief once, then serves it from cache', async () => {
  _clearBriefCache();
  let calls = 0;
  const build = async () => { calls++; return fullBrief(); };

  const a = await getOrBuildBrief('leetcode', prob({ problemId: 'lvp' }), false, build);
  const b = await getOrBuildBrief('leetcode', prob({ problemId: 'lvp' }), false, build);
  assert.equal(calls, 1, 'second call must hit the cache, not rebuild');
  assert.equal(a.optimal, b.optimal);

  // A different problem is a genuine cache miss → one more build.
  await getOrBuildBrief('leetcode', prob({ problemId: 'other' }), false, build);
  assert.equal(calls, 2);
});

test('getOrBuildBrief never caches an un-understood brief (so it retries)', async () => {
  _clearBriefCache();
  let calls = 0;
  const build = async () => { calls++; return { ...fullBrief(), understood: false }; };
  await getOrBuildBrief('cf', prob({ problemId: 'x' }), false, build);
  await getOrBuildBrief('cf', prob({ problemId: 'x' }), false, build);
  assert.equal(calls, 2, 'a failed derivation must not be cached');
});

// ── Per-level walk-through L0..L5 — the exact gate each level opens ───────────
// Each row lists which private markers a hint at that level MAY use, which it must NOT,
// and a distinctive phrase from that level's stated goal (LEVEL_GOAL).
const LEVEL_TABLE = [
  { level: 0, present: [] as RegExp[],                                          absent: [/INSIGHT_marker/, /BRUTE_marker/, /OPTIMAL_marker/, /PITFALL_marker/], goal: /Reframe the problem/ },
  { level: 1, present: [] as RegExp[],                                          absent: [/INSIGHT_marker/, /BRUTE_marker/, /OPTIMAL_marker/, /PITFALL_marker/], goal: /family/ },
  { level: 2, present: [/INSIGHT_marker/, /BRUTE_marker/],                      absent: [/OPTIMAL_marker/, /PITFALL_marker/],                                 goal: /data structure or invariant/ },
  { level: 3, present: [/INSIGHT_marker/, /BRUTE_marker/, /OPTIMAL_marker/],    absent: [/PITFALL_marker/],                                                   goal: /algorithm skeleton/ },
  { level: 4, present: [/INSIGHT_marker/, /BRUTE_marker/, /OPTIMAL_marker/, /PITFALL_marker/], absent: [],                                                   goal: /point at the specific bug/ },
  { level: 5, present: [/INSIGHT_marker/, /BRUTE_marker/, /OPTIMAL_marker/, /PITFALL_marker/], absent: [],                                                   goal: /full worked solution/ },
];

for (const row of LEVEL_TABLE) {
  test(`L${row.level} hint: exposes exactly the right slice and states its own goal`, () => {
    const [sys, usr] = buildHintMessages(row.level, prob(), false, fullBrief(), 'profile');
    // System carries the correct level number + this level's distinctive goal.
    assert.match(sys.content, new RegExp(`hint level ${row.level} of 5`));
    assert.match(sys.content, row.goal);
    // The restatement is grounding at every level; the problem statement is always present.
    assert.match(usr.content, /RESTATE_marker/);
    assert.match(usr.content, /PRIVATE SOLUTION BRIEF/);
    // Only the permitted secret fields are visible; the rest are withheld.
    for (const p of row.present) assert.match(usr.content, p, `L${row.level} should expose ${p}`);
    for (const a of row.absent) assert.doesNotMatch(usr.content, a, `L${row.level} must NOT leak ${a}`);
    // The exact target-depth rung for this level is named.
    assert.match(usr.content, new RegExp(`level-${row.level} hint`));
  });
}

// ── Per-level follow-up ceiling L1..L5 ───────────────────────────────────────
for (const level of [1, 2, 3, 4, 5]) {
  test(`L${level} follow-up: clarifies at its ceiling and only L5 unlocks the full answer`, () => {
    const sys = buildFollowupMessages(level, prob(), false, fullBrief(), 'p', [], 'why?')[0].content;
    assert.match(sys, new RegExp(`CLARIFICATION at hint level ${level} of 5`));
    assert.match(sys, new RegExp(`do NOT go deeper than a level-${level} hint`));
    if (level === 5) {
      assert.match(sys, /unlocked \(level 5\)/);
      assert.doesNotMatch(sys, /Do NOT reveal the full solution/);
    } else {
      assert.match(sys, /Do NOT reveal the full solution/);
      assert.doesNotMatch(sys, /unlocked \(level 5\)/);
    }
    // Wrong-path correction is enforced at every level, not just high ones.
    assert.match(sys, /do NOT follow them/);
  });
}

// ── The L5 gate = the "unlock" the 🔓 icon represents ─────────────────────────
test('only L5 is flagged as a reveal (this is what the 🔓 lock icon marks)', () => {
  // Levels 0-4 are hints (locked); L5 is the gated full-solution reveal (unlocked).
  for (const l of [0, 1, 2, 3, 4]) {
    const r = buildHintMessages(l, prob(), false, fullBrief(), 'p');
    assert.match(r[0].content, /never full solutions unless the level is 5/);
    assert.match(r[0].content, /Output code only if the level is 5/);
  }
  // The reveal flag that drives the 🔓 badge + "added to revisions" is level>=5.
  assert.equal(clampLevel(5) >= 5, true);
  assert.equal(clampLevel(4) >= 5, false);
});

// ── Regression: never recommend a problem the user has already solved ─────────
// Bug: the daily plan re-offered Codeforces problems the user had already solved. Two
// independent causes, one test surface each below:
//   1. the solved-set comparison was byte-exact, so any id spelling drift (`1847/B` in
//      submissions vs `1847B` in the catalogue, or a lower-cased index) missed;
//   2. the day's slate was PINNED into `plans` and never re-checked against history, so a
//      problem solved before that date stayed on the list, presented as fresh work.

test('normalizeProblemId collapses every id spelling a platform can emit', () => {
  // Codeforces: contestId+index, however it was written down.
  for (const raw of ['1847B', '1847/B', '1847 b', '1847-B', '1847_b', 'cf1847b', 'CF 1847/b',
    'https://codeforces.com/contest/1847/problem/B',
    'https://codeforces.com/problemset/problem/1847/b']) {
    assert.equal(normalizeProblemId('codeforces', raw), '1847B', `cf: ${raw}`);
  }
  // Sub-indexed divisions (B1/B2) keep their number.
  assert.equal(normalizeProblemId('codeforces', '1559/d1'), '1559D1');
  // Slug platforms are case-folded and unwrapped from URLs.
  assert.equal(normalizeProblemId('leetcode', 'Find-The-Duplicate-Number'), 'find-the-duplicate-number');
  assert.equal(normalizeProblemId('leetcode', 'https://leetcode.com/problems/two-sum/'), 'two-sum');
  assert.equal(normalizeProblemId('atcoder', 'ABC138_A'), 'abc138_a');
  assert.equal(normalizeProblemId('atcoder', 'https://atcoder.jp/contests/abc138/tasks/abc138_a'), 'abc138_a');
  assert.equal(normalizeProblemId('gfg', 'Key-Pair5616'), 'key-pair5616');
  // Idempotent — normalizing a normalized id must not move it.
  for (const [p, id] of [['codeforces', '1847/B'], ['leetcode', 'Two-Sum'], ['atcoder', 'ABC1_A'], ['gfg', 'Key-Pair']] as const) {
    assert.equal(normalizeProblemId(p, normalizeProblemId(p, id)), normalizeProblemId(p, id));
  }
  // Unknown platforms are passed through rather than mangled.
  assert.equal(normalizeProblemId('codechef', 'FLOW001'), 'FLOW001');
  assert.equal(problemKey('Codeforces', '1847/b'), 'codeforces:1847B');
});

test('rejectSolved drops accepted problems across platforms despite id-format drift', () => {
  // The exact shape that shipped the bug: history written one way, catalogue another.
  const cfHistory = { accepted: new Set(['1847B']), attempted: new Set(['1847B', '2034B']) };
  const cf = rejectSolved('codeforces', [
    { id: '1847B', platform: 'codeforces' },   // solved — must go
    { id: '2034B', platform: 'codeforces' },   // attempted but never AC — must stay
    { id: '2185D', platform: 'codeforces' },   // untouched — must stay
  ], cfHistory);
  assert.deepEqual(cf.map((p) => p.id), ['2034B', '2185D']);
  // Attempted-but-unsolved is surfaced, not hidden: weakness practice depends on it.
  assert.equal(cf.find((p) => p.id === '2034B')!.attempted, true);
  assert.equal(cf.find((p) => p.id === '2185D')!.attempted, false);

  // Same problem, id spelled differently on each side — the original failure mode.
  const drift = rejectSolved('codeforces',
    [{ id: '1847B', platform: 'codeforces' }],
    { accepted: new Set([normalizeProblemId('codeforces', '1847/b')]), attempted: new Set() });
  assert.equal(drift.length, 0, '1847/B in history must exclude 1847B from the catalogue');

  // Second platform: LeetCode slugs, case-folded.
  const lc = rejectSolved('leetcode', [
    { id: 'find-the-duplicate-number', platform: 'leetcode' },
    { id: 'two-sum', platform: 'leetcode' },
  ], { accepted: new Set([normalizeProblemId('leetcode', 'Find-The-Duplicate-Number')]), attempted: new Set() });
  assert.deepEqual(lc.map((p) => p.id), ['two-sum']);

  // Third: AtCoder, to prove the exclusion is not Codeforces-only.
  const ac = rejectSolved('atcoder', [
    { id: 'abc138_a', platform: 'atcoder' },
    { id: 'agc053_d', platform: 'atcoder' },
  ], { accepted: new Set(['abc138_a']), attempted: new Set() });
  assert.deepEqual(ac.map((p) => p.id), ['agc053_d']);
});

// End-to-end against the real database: seed accepted submissions, poison the pinned slate
// exactly the way production did, and assert the plan heals itself. Skipped without a DB.
test('a solved problem never survives the suggestion/plan path (DB)', { skip: !process.env.DATABASE_URL }, async () => {
  const { query } = await import('../src/db.js');
  const { getSuggestions, platformHistory } = await import('../src/ai/mentor.js');
  const { getDailyPlan } = await import('../src/ai/plan.js');
  const { upsert } = await import('../src/dialect.js');

  const uid = 990001; // isolated from real users
  const date = new Date().toISOString().slice(0, 10);
  const longAgo = new Date(Date.now() - 30 * 86_400_000);
  const cleanup = async () => {
    await query('delete from submissions where user_id=$1', [uid]);
    await query('delete from plans where user_id=$1', [uid]);
    await query('delete from plan_progress where user_id=$1', [uid]);
  };

  try {
    await cleanup();
    // Solved 30 days ago — "fixed earlier". Ids stored in DRIFTED spellings on purpose.
    for (const [plat, pid] of [['codeforces', '1847/B'], ['leetcode', 'Find-The-Duplicate-Number']] as const) {
      await query(
        `insert into submissions (user_id, platform, platform_submission_id, platform_problem_id, verdict, submitted_at)
         values ($1,$2,$3,$4,'OK',$5) ${upsert('user_id, platform, platform_submission_id', 'verdict=excluded.verdict', 'verdict=values(verdict)')}`,
        [uid, plat, `praxis-test-${plat}`, pid, longAgo]);
    }

    // 1. The solved set is built from the FULL history and matches despite the drift.
    const cfHist = await platformHistory(uid, 'codeforces');
    assert.ok(cfHist.accepted.has('1847B'), 'stored "1847/B" must normalize into the solved set');
    const lcHist = await platformHistory(uid, 'leetcode');
    assert.ok(lcHist.accepted.has('find-the-duplicate-number'));

    // 2. Live suggestions must not return them (tolerant of an offline catalogue).
    for (const [plat, banned] of [['codeforces', '1847B'], ['leetcode', 'find-the-duplicate-number']] as const) {
      const s: any = await getSuggestions(uid, plat, 12).catch(() => ({ suggestions: [] }));
      assert.ok(!(s.suggestions || []).some((p: any) => problemKey(plat, p.id) === problemKey(plat, banned)),
        `${plat} suggested an already-solved problem`);
    }

    // 3. The pinned-slate failure: a stale day row still holding solved problems.
    const poisoned = {
      solve: [
        { platform: 'codeforces', id: '1847B', name: 'Hamon Odyssey', rating: 1000, tags: [], url: '' },
        { platform: 'leetcode', id: 'find-the-duplicate-number', name: 'Find the Duplicate Number', rating: null, tags: [], url: '' },
        { platform: 'codeforces', id: '2185D', name: 'Not Solved', rating: 1200, tags: [], url: '' },
      ],
      read: [],
    };
    await query(
      `insert into plans (user_id, kind, period, payload, updated_at) values ($1,'day',$2,$3,now())
       ${upsert('user_id, kind, period', 'payload=excluded.payload, updated_at=now()', 'payload=values(payload), updated_at=now()')}`,
      [uid, date, JSON.stringify(poisoned)]);

    const plan: any = await getDailyPlan(uid, date);
    const returned = plan.solve.map((p: any) => problemKey(p.platform, p.id));
    assert.ok(!returned.includes('codeforces:1847B'), 'plan re-offered a Codeforces problem solved 30 days ago');
    assert.ok(!returned.includes('leetcode:find-the-duplicate-number'), 'plan re-offered a solved LeetCode problem');
    // Within-day stability: the untouched pinned item stays exactly where it was.
    assert.ok(returned.includes('codeforces:2185D'), 'healing must not discard unsolved pinned items');

    // 4. And the heal is persisted, so the poison does not come back on the next request.
    const again: any = await getDailyPlan(uid, date);
    assert.ok(!again.solve.some((p: any) => problemKey(p.platform, p.id) === 'codeforces:1847B'));
  } finally {
    await cleanup();
  }
});
