import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampLevel, normalizeBrief, briefPrompt, briefSliceForLevel,
  buildHintMessages, buildFollowupMessages, getOrBuildBrief, _clearBriefCache,
  type SolutionBrief,
} from '../src/ai/mentor.js';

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
  assert.doesNotMatch(slices[0], /INSIGHT_marker/);
  assert.match(slices[1], /INSIGHT_marker/);      // key insight from L1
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
  // Ground truth (full optimal) is available to the mentor for steering.
  assert.match(msgs[1].content, /OPTIMAL_marker/);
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
  { level: 1, present: [/INSIGHT_marker/],                                      absent: [/BRUTE_marker/, /OPTIMAL_marker/, /PITFALL_marker/],                 goal: /family/ },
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
