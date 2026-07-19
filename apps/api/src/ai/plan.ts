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
import { getSuggestions, getRevisions, computeWeaknesses } from './mentor.js';
import { getCoverage } from './topics.js';
import { getResources, getPracticeSet } from '../practice/service.js';
import { getTracks } from '../learn/service.js';
import { getOverview } from '../tracker/queries.js';
import { activeWeekTopicSlugs } from './roadmap.js';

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

export async function getDailyPlan(userId: number) {
  const platforms = await codingPlatforms(userId);
  const primary = platforms[0] || 'codeforces';

  const [overview, coverage, weak, revisions, tracks] = await Promise.all([
    getOverview(userId), getCoverage(userId), computeWeaknesses(userId), getRevisions(userId, 12), getTracks(),
  ]);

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

  // Solve: weakness-driven suggestions from EVERY connected platform (cf+LC, LC+GFG, …),
  // interleaved so the list reflects the user's actual platform mix, not just one.
  const perPlat = await Promise.all(platforms.slice(0, 4).map((p) =>
    getSuggestions(userId, p, 4).then((s) => (s.suggestions || [])).catch(() => [])));
  const solve = interleave(perPlat).slice(0, 6);

  // Revise: SRS items due within a day (spaced repetition backbone).
  const now = Date.now();
  const revise = (revisions || []).filter((r: any) => new Date(r.dueAt).getTime() <= now + 24 * 3600_000).slice(0, 5);

  // Read: an article/lesson for today's focus topic; plus the DSA learning track.
  const read = await pickReading(focus?.label ?? null);
  const dsaTrack = (tracks as any[]).find((t) => t.domain === 'dsa');

  // Drill: a short practice set, easier when the focus topic is shaky/untouched.
  const drill = {
    domain: 'dsa',
    count: 8,
    difficulty: !focusW || focusW.score >= 0.6 ? 'beginner' : 'intermediate',
  };
  // A tiny sample so the UI can preview without a second round-trip.
  const drillSample = await getPracticeSet({ domain: 'dsa', difficulty: drill.difficulty, n: 5 }).catch(() => []);

  return {
    date: new Date().toISOString().slice(0, 10),
    streak: overview.currentStreak,
    longestStreak: overview.longestStreak,
    coverage: coverage.summary,
    primary,
    platforms,
    focus,
    solve,
    revise,
    read,
    learnTrack: dsaTrack ? { slug: dsaTrack.slug, title: dsaTrack.title } : null,
    drill: { ...drill, sample: (drillSample as any[]).length },
    generatedAt: new Date().toISOString(),
  };
}
