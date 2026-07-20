/**
 * Daily plan generator — composes the existing engines (weaknesses, suggestions, SRS
 * revisions, coverage, resources, practice) into one actionable "today" track:
 *   Focus → a weak/untouched topic to attack today
 *   Solve → weakness-driven problem picks (unsolved, difficulty-matched)
 *   Revise → SRS items due (spaced repetition)
 *   Read  → an article/lesson for the focus topic
 *   Drill → a quick practice set
 * Recomputed on each request (cheap); no persistence needed.
 */
import { query } from '../db.js';
import { upsert } from '../dialect.js';
import { getSuggestions, getRevisions, computeWeaknesses, splitItemId } from './mentor.js';
import { getCoverage } from './topics.js';
import { getResources, getPracticeSet } from '../practice/service.js';
import { getTracks } from '../learn/service.js';
import { getOverview } from '../tracker/queries.js';
import { activeWeekTopicSlugs } from './roadmap.js';
import { getDecayHighlights } from './decay.js';
import { problemKey } from './problemsets.js';

// ── Stable, content-derived item keys ────────────────────────────────────────
/**
 * A plan item's identity. NEVER an array index: the client used to tick items in
 * localStorage under `praxis_plan_<date>_solve0`, so "slot 0" was the whole identity and a
 * tick silently jumped to a different problem the moment the list re-ordered (which it does
 * on every regeneration). These keys are derived from the item's CONTENT, so a tick means
 * "I did THIS problem" and survives re-ordering, regeneration and history.
 */
export const planKey = {
  // Normalized, so a tick on `1847/B` and a tick on `1847B` are the same tick (and the same
  // identity the solved-set check uses). A no-op for ids that already arrive canonical.
  solve: (platform: string, id: string) => `solve:${problemKey(platform, id)}`,
  revise: (itemId: string) => `revise:${itemId}`,
  read: (resourceId: number | string) => `read:${resourceId}`,
  drill: (domain: string, difficulty: string) => `drill:${domain}:${difficulty}`,
};

export const PLAN_DATE_RE = /^\d{4}-\d\d-\d\d$/;
const today = () => new Date().toISOString().slice(0, 10);
const normDate = (d?: string) => (d && PLAN_DATE_RE.test(d) ? d : today());

// ── Server-side plan progress (replaces browser localStorage) ────────────────
/** Explicit ticks for one day: itemKey → done. */
export async function getPlanProgress(userId: number, dateRaw?: string): Promise<Record<string, boolean>> {
  const date = normDate(dateRaw);
  const r = await query<{ item_key: string; done: boolean }>(
    'select item_key, done from plan_progress where user_id=$1 and date=$2', [userId, date],
  ).catch(() => ({ rows: [] as any[] }));
  const out: Record<string, boolean> = {};
  for (const row of r.rows) out[row.item_key] = Boolean(row.done);
  return out;
}

/** Tick / untick one item. Upsert so re-ticking is idempotent. */
export async function setPlanProgress(userId: number, dateRaw: string, itemKey: string, done: boolean) {
  const date = normDate(dateRaw);
  const key = String(itemKey).slice(0, 191);
  await query(
    `insert into plan_progress (user_id, date, item_key, done, done_at)
     values ($1,$2,$3,$4,${done ? 'now()' : 'null'})
     ${upsert('user_id, date, item_key',
      `done=excluded.done, done_at=${done ? 'now()' : 'null'}`,
      `done=values(done), done_at=${done ? 'now()' : 'null'}`)}`,
    [userId, date, key, done],
  );
  return { date, itemKey: key, done };
}

/**
 * Every problem the user has ever got an AC on → the LAST time they did.
 *
 * Two different questions are answered from this one index, and conflating them was the bug:
 *   • "did they solve this ON or AFTER the plan date?" → auto-complete the item (observed truth,
 *     no tick needed — ticks are for what the app cannot observe, like reading or drilling).
 *   • "did they solve this BEFORE the plan date?" → the item was never legitimate work and must
 *     leave the slate. The old query only fetched submissions from `date` onwards, so anything
 *     solved earlier was invisible here AND already pinned into the slate: silently re-offered.
 *
 * Keys are normalized via problemKey(), so `1847/B` in submissions matches `1847B` from the
 * Codeforces catalogue.
 */
async function acceptedIndex(userId: number): Promise<Map<string, number>> {
  const r = await query<{ platform: string; pid: string; last_ok: any }>(
    `select platform, platform_problem_id as pid, max(submitted_at) as last_ok
       from submissions
      where user_id=$1 and verdict='OK' and platform_problem_id is not null
      group by platform, platform_problem_id`, [userId],
  ).catch(() => ({ rows: [] as any[] }));
  const m = new Map<string, number>();
  for (const x of r.rows) m.set(problemKey(x.platform, x.pid), new Date(x.last_ok).getTime());
  return m;
}

/**
 * The day's SOLVE/READ slate, persisted so item keys are stable for that date.
 *
 * Without this the plan is rebuilt from live suggestions on every request, and
 * getSuggestions excludes already-solved problems — so the instant a user solved a
 * suggested problem it dropped out of the list entirely and could never be shown as done.
 * Pinning the slate for the day is what lets auto-completion actually be visible, and what
 * makes a tick from this morning still refer to the same problem this evening.
 */
const SLATE_SOLVE = 6; // how many solve items a day's slate carries

async function persistSlate(userId: number, date: string, slate: { solve: any[]; read: any[] }) {
  // A past date is a historical record — never invent a slate for a day that has gone.
  if (date !== today()) return;
  await query(
    `insert into plans (user_id, kind, period, payload, updated_at) values ($1,'day',$2,$3,now())
     ${upsert('user_id, kind, period', 'payload=excluded.payload, updated_at=now()', 'payload=values(payload), updated_at=now()')}`,
    [userId, date, JSON.stringify(slate)],
  ).catch(() => { /* persistence is an optimization, never fail the plan on it */ });
}

async function pinnedSlate(
  userId: number,
  date: string,
  /** True when a pinned item was already solved BEFORE this date — i.e. stale, not real work. */
  isStale: (item: any) => boolean,
  build: () => Promise<{ solve: any[]; read: any[] }>,
) {
  const sel = await query<{ payload: any }>(
    `select payload from plans where user_id=$1 and kind='day' and period=$2`, [userId, date],
  ).catch(() => ({ rows: [] as any[] }));
  if (sel.rows.length) {
    try {
      const p = typeof sel.rows[0].payload === 'string' ? JSON.parse(sel.rows[0].payload) : sel.rows[0].payload;
      if (p && Array.isArray(p.solve)) {
        const read = Array.isArray(p.read) ? p.read : [];
        const kept = p.solve.filter((it: any) => !isStale(it));
        if (kept.length === p.solve.length) return { solve: kept, read, pinned: true, healed: false };

        // SELF-HEALING. A pin is meant to keep the day's slate STABLE, not to freeze a stale
        // recommendation forever: the moment history shows an item was already solved before
        // today, it stops being work and must go. Everything the user has not solved stays put
        // (so their ticks and this morning's list still line up), and the gap is topped up from
        // live suggestions, which exclude solved problems by construction.
        const seen = new Set(kept.map((it: any) => problemKey(it.platform, it.id)));
        const fresh = await build().catch(() => ({ solve: [] as any[], read: [] as any[] }));
        for (const c of fresh.solve) {
          if (kept.length >= SLATE_SOLVE) break;
          const k = problemKey(c.platform, c.id);
          if (seen.has(k) || isStale(c)) continue;
          seen.add(k); kept.push(c);
        }
        const healed = { solve: kept, read: read.length ? read : fresh.read };
        await persistSlate(userId, date, healed);
        return { ...healed, pinned: true, healed: true };
      }
    } catch { /* corrupt row → rebuild below */ }
  }
  const built = await build();
  // Defence in depth: the builder already excludes solved problems, but the slate about to be
  // pinned for a whole day is the last place to take that on trust.
  const fresh = { solve: built.solve.filter((it: any) => !isStale(it)), read: built.read };
  await persistSlate(userId, date, fresh);
  return { ...fresh, pinned: false, healed: false };
}

async function pickReading(focusLabel: string | null) {
  const res: any[] = await getResources({ domain: 'dsa' });
  const readable = res.filter((r) => ['article', 'text', 'video', 'docs', 'course', 'book'].includes(r.kind));
  const kw = (focusLabel || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
  const match = (r: any) => kw.some((w) => `${r.topic} ${r.title} ${r.note || ''}`.toLowerCase().includes(w));
  const ordered = [...readable.filter(match), ...readable];
  const seen = new Set<number>(); const out: any[] = [];
  for (const r of ordered) {
    if (seen.has(r.id)) continue; seen.add(r.id);
    out.push({ id: r.id, title: r.title, url: r.url, kind: r.kind, topic: r.topic, isText: !r.url && !!r.body });
    if (out.length >= 3) break;
  }
  return out;
}

// Connected coding platforms getSuggestions can serve problems for, most-solved first.
const SUGGESTABLE = ['codeforces', 'atcoder', 'leetcode', 'gfg'];
async function codingPlatforms(userId: number): Promise<string[]> {
  const rows = (await query<{ platform: string; n: number }>(
    `select platform, count(*) as n from submissions where user_id=$1 and verdict='OK' group by platform order by n desc`, [userId])).rows;
  const connected = rows.map((r) => r.platform).filter((p) => SUGGESTABLE.includes(p));
  // Fall back to whatever coding accounts are connected even if unsolved, else codeforces.
  if (connected.length) return connected;
  const accts = (await query<{ platform: string }>(
    `select platform from platform_accounts where user_id=$1`, [userId])).rows.map((r) => r.platform).filter((p) => SUGGESTABLE.includes(p));
  return accts.length ? accts : ['codeforces'];
}
// Round-robin interleave so no single platform dominates the list.
function interleave<T>(lists: T[][]): T[] {
  const out: T[] = []; let added = true;
  for (let i = 0; added; i++) {
    added = false;
    for (const l of lists) if (l[i] !== undefined) { out.push(l[i]); added = true; }
  }
  return out;
}

export async function getDailyPlan(userId: number, dateRaw?: string) {
  const date = normDate(dateRaw);
  const isToday = date === today();
  const platforms = await codingPlatforms(userId);
  const primary = platforms[0] || 'codeforces';

  const [overview, coverage, weak, revisions, tracks, decay, progress, accepted] = await Promise.all([
    getOverview(userId), getCoverage(userId), computeWeaknesses(userId), getRevisions(userId, 12), getTracks(),
    getDecayHighlights(userId, 3).catch(() => []),
    getPlanProgress(userId, date),
    acceptedIndex(userId),
  ]);

  // Split the accepted history around the plan date: solved ON/AFTER it → the user did it as
  // part of this day's work (show it done); solved BEFORE it → it was never work at all.
  const dayStart = new Date(`${date}T00:00:00.000Z`).getTime();
  const solvedOnOrAfter = (key: string) => {
    const at = accepted.get(key);
    return at !== undefined && at >= dayStart;
  };
  const solvedBefore = (key: string) => {
    const at = accepted.get(key);
    return at !== undefined && at < dayStart;
  };
  const staleSolve = (item: any) => solvedBefore(problemKey(item?.platform || primary, item?.id));

  // Derive today's focus from the ACTIVE WEEK of the roadmap: prefer the weakest topic that
  // the current week is themed around, so the daily track ladders up to the monthly plan.
  const weekSlugs = new Set(await activeWeekTopicSlugs(userId).catch(() => []));
  const focusW = (weekSlugs.size ? weak.find((w) => weekSlugs.has(w.tag)) : null) || weak[0] || null;
  const derivedFromWeek = !!(weekSlugs.size && focusW && weekSlugs.has(focusW.tag));
  const focus = focusW ? {
    slug: focusW.tag, label: focusW.label, why: focusW.why,
    untouched: focusW.attempted === 0,
    derivedFromWeek,
    also: weak.slice(1, 4).map((w) => ({ slug: w.tag, label: w.label, untouched: w.attempted === 0 })),
  } : null;

  // Solve + Read are PINNED for the date, so their keys (and therefore the user's ticks and
  // auto-completion) stay attached to the same items all day.
  const slate = await pinnedSlate(userId, date, staleSolve, async () => {
    // Solve: weakness-driven suggestions from EVERY connected platform (cf+LC, LC+GFG, …),
    // interleaved so the list reflects the user's actual platform mix, not just one.
    const perPlat = await Promise.all(platforms.slice(0, 4).map((p) =>
      getSuggestions(userId, p, 4).then((s) => (s.suggestions || [])).catch(() => [])));
    return {
      solve: interleave(perPlat).slice(0, 6),
      // Read: an article/lesson for today's focus topic.
      read: await pickReading(focus?.label ?? null),
    };
  });

  /** Attach the stable key plus its done-state (explicit tick OR observed evidence). */
  const withState = <T extends object>(item: T, key: string, auto = false) => ({
    ...item, key,
    done: auto || progress[key] === true,
    // `auto` tells the UI this is server-observed truth, so it can render it as
    // "you already did this" rather than an ordinary checkbox the user may untick.
    autoDone: auto,
  });

  const solve = (slate.solve as any[]).map((p) => {
    const plat = p.platform || primary;
    return withState(p, planKey.solve(plat, p.id), solvedOnOrAfter(problemKey(plat, p.id)));
  });

  // Revise: SRS items due within a day (spaced repetition backbone).
  const now = Date.now();
  const revise = (revisions || [])
    .filter((r: any) => new Date(r.dueAt).getTime() <= now + 24 * 3600_000)
    .slice(0, 5)
    .map((r: any) => {
      const { platform, pid } = splitItemId(String(r.itemId));
      return withState(r, planKey.revise(r.itemId), solvedOnOrAfter(problemKey(platform, pid)));
    });

  const read = (slate.read as any[]).map((r) => withState(r, planKey.read(r.id)));
  const dsaTrack = (tracks as any[]).find((t) => t.domain === 'dsa');

  // Drill: a short practice set, easier when the focus topic is shaky/untouched.
  const drill = {
    domain: 'dsa',
    count: 8,
    difficulty: !focusW || focusW.score >= 0.6 ? 'beginner' : 'intermediate',
  };
  // A tiny sample so the UI can preview without a second round-trip.
  const drillSample = await getPracticeSet({ domain: 'dsa', difficulty: drill.difficulty, n: 5 }).catch(() => []);
  const drillKey = planKey.drill(drill.domain, drill.difficulty);

  // Topics quietly slipping — the plan's own reason to revise today, not just "SRS says so".
  const decayTop = decay.slice(0, 3).map((t) => ({
    slug: t.slug, label: t.label, verdict: t.verdict,
    daysSinceLastSolve: t.daysSinceLastSolve, decayScore: t.decayScore, why: t.why,
  }));
  // Sentences the Revise card shows above the item list. `revise` stays a plain ARRAY (an
  // added property on it would be dropped by JSON.stringify), so these live alongside it.
  const reviseReasons = decayTop
    .filter((t) => t.verdict !== 'fresh')
    .map((t) => `You have not touched ${t.label} recently and it is slipping — revise now (${t.why}).`);

  return {
    date,
    isToday,
    streak: overview.currentStreak,
    longestStreak: overview.longestStreak,
    coverage: coverage.summary,
    primary,
    platforms,
    focus,
    solve,
    revise,
    reviseReasons,
    decay: decayTop,
    read,
    learnTrack: dsaTrack ? { slug: dsaTrack.slug, title: dsaTrack.title } : null,
    drill: { ...drill, sample: (drillSample as any[]).length, key: drillKey, done: progress[drillKey] === true },
    progress: {
      date,
      ticks: progress,
      done: [...solve, ...revise, ...read].filter((i: any) => i.done).length,
      total: solve.length + revise.length + read.length,
    },
    generatedAt: new Date().toISOString(),
  };
}
