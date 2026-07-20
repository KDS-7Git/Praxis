import { query } from '../db.js';
import { D } from '../dialect.js';
import { getSetting } from '../settings.js';

/**
 * Per-contest performance analysis: which problems the user attempted in a rated contest,
 * what they solved, how fast, and which topics they missed.
 *
 * The hard part is correlating `submissions` to a contest, because no platform gives us a
 * contest id on the submission row. The rule is per-platform and its reliability differs,
 * so every response carries `matchMethod` and the UI must caveat the heuristic one:
 *
 *   'contest-id'  — EXACT. The problem id embeds the contest (Codeforces `2234` → `2234A`;
 *                   AtCoder `abc068` → `abc068_b`). A problem matched this way provably
 *                   belongs to that contest.
 *   'time-window' — HEURISTIC. LeetCode contest slugs (`weekly-contest-505`) share nothing
 *                   with problem slugs, so we fall back to "submitted during the round".
 *                   Anything else the user happened to submit in that window is caught too.
 */
export type MatchMethod = 'contest-id' | 'time-window';

/** Platforms whose problem ids embed the contest id, and how they embed it. */
const ID_MATCH: Record<string, 'prefix' | 'before-underscore'> = {
  codeforces: 'prefix',        // 2234 → 2234A, 2234B …
  atcoder: 'before-underscore', // agc053 → agc053_d
};

/**
 * Fallback round length, minutes, when the `contests` table has no row (it only holds
 * UPCOMING contests, so every past contest lands here). Used to place the contest window.
 */
const DEFAULT_DURATION_MIN: Record<string, number> = {
  codeforces: 120, atcoder: 100, leetcode: 90, codechef: 150, gfg: 90,
};
const FALLBACK_DURATION_MIN = 120;

export function matchMethodFor(platform: string): MatchMethod {
  return ID_MATCH[platform] ? 'contest-id' : 'time-window';
}

/**
 * The contest id in the form the PROBLEM ids use, which is not always how `rating_history`
 * stores it. AtCoder rows arrive from the rating scrape as a hostname —
 * `agc077.contest.atcoder.jp` — while its problems are `agc077_a`, so matching on the stored
 * id verbatim correlated 0 of 71 AtCoder contests; taking the label before the first dot
 * correlates 63. Everything else is already stored in problem-id form.
 */
export function contestSlug(platform: string, contestId: string): string {
  return platform === 'atcoder' ? contestId.split('.')[0] : contestId;
}

export interface ContestFacts {
  platform: string; contestId: string; name: string; occurredAt: string;
  rating: number | null; delta: number | null; place: number | null;
}

interface SubRow {
  platform_problem_id: string; verdict: string | null; submitted_at: string;
  name: string | null; url: string | null; rating: number | null; tags: unknown;
}

export interface ProblemStat {
  id: string; name: string | null; url: string | null;
  rating: number | null; tags: string[];
  solved: boolean; attempts: number;
  firstAcMinutes: number | null; verdicts: string[];
  /** Whether the first AC landed inside the contest window (false ⇒ solved later, an upsolve). */
  inContest: boolean;
}

/** A verdict string meaning "accepted" across the platforms we ingest. */
const isAc = (v: string | null): boolean => (v ?? '').toUpperCase() === 'OK';

/** jsonb/json tag columns come back parsed (pg) or as text (mysql); empty for most LC/AtCoder. */
function parseTags(raw: unknown): string[] {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
  return Array.isArray(v) ? v.map((t) => String(t)).filter(Boolean) : [];
}

/** Contest ids are used in LIKE patterns and URLs — keep them to an inert character set. */
export const CONTEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Where the contest window starts. `rating_history.occurred_at` does NOT mean the same thing
 * on every platform, which is the trap that would otherwise make every pacing number negative:
 *
 *   LeetCode  — occurred_at IS the start (verified: weekly-contest-505 at 02:30Z, its
 *               submissions land 02:36–02:48Z).
 *   Codeforces— occurred_at is the rating-update/end time; real submissions sit ~2h EARLIER
 *               (verified: contest 2234 occurred_at 16:50Z, its only submission 14:42Z).
 *
 * So for id-matched platforms we walk back one round length, and if the user's own earliest
 * correlated submission is earlier still we trust that instead — a measured fact beats an
 * assumed duration. `source` is returned so the UI can say how the clock was set.
 */
function resolveStart(
  platform: string, occurredAt: Date, durationMin: number, earliestSub: Date | null,
  tableStart: Date | null,
): { startedAt: Date; source: 'contests-table' | 'rating-time' | 'contest-end-minus-duration' | 'first-submission' } {
  if (tableStart) return { startedAt: tableStart, source: 'contests-table' };
  if (matchMethodFor(platform) === 'time-window') return { startedAt: occurredAt, source: 'rating-time' };
  const backed = new Date(occurredAt.getTime() - durationMin * 60_000);
  if (earliestSub && earliestSub < backed) return { startedAt: earliestSub, source: 'first-submission' };
  return { startedAt: backed, source: 'contest-end-minus-duration' };
}

/** Recent rated contests, newest first. */
async function loadContests(userId: number, limit: number, platform?: string, contestId?: string): Promise<ContestFacts[]> {
  const params: unknown[] = [userId];
  let where = 'user_id=$1';
  if (platform) { params.push(platform); where += ` and platform=$${params.length}`; }
  if (contestId) { params.push(contestId); where += ` and contest_id=$${params.length}`; }
  params.push(limit);
  const res = await query<{ platform: string; contest_id: string; contest_name: string; rating: number | null; delta: number | null; place: number | null; occurred_at: string }>(
    `select platform, contest_id, contest_name, rating, delta, place, occurred_at
       from rating_history where ${where}
       order by occurred_at desc limit $${params.length}`, params);
  return res.rows.map((r) => ({
    platform: r.platform, contestId: r.contest_id, name: r.contest_name,
    occurredAt: new Date(r.occurred_at).toISOString(),
    rating: r.rating == null ? null : Number(r.rating),
    delta: r.delta == null ? null : Number(r.delta),
    place: r.place == null ? null : Number(r.place),
  }));
}

/** Start time + duration + url for contests we happen to have a `contests` row for. */
async function loadContestMeta(contests: ContestFacts[]): Promise<Map<string, { startsAt: Date | null; durationMin: number | null; url: string | null }>> {
  const out = new Map<string, { startsAt: Date | null; durationMin: number | null; url: string | null }>();
  if (!contests.length) return out;
  const params: unknown[] = [];
  const ors = contests.map((c) => {
    params.push(c.platform, c.contestId);
    return `(platform=$${params.length - 1} and contest_id=$${params.length})`;
  });
  try {
    const res = await query<{ platform: string; contest_id: string; starts_at: string | null; duration_min: number | null; url: string | null }>(
      `select platform, contest_id, starts_at, duration_min, url from contests where ${ors.join(' or ')}`, params);
    for (const r of res.rows) {
      out.set(`${r.platform}:${r.contest_id}`, {
        startsAt: r.starts_at ? new Date(r.starts_at) : null,
        durationMin: r.duration_min == null ? null : Number(r.duration_min), url: r.url,
      });
    }
  } catch { /* contests table unavailable → fall back to derived windows */ }
  return out;
}

const SUB_SELECT =
  `select s.platform_problem_id, s.verdict, s.submitted_at,
          p.name, p.url, p.rating, p.tags
     from submissions s
     left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id`;

/**
 * Every submission that correlates to any of `contests`, keyed `platform:contestId`.
 *
 * One query per platform rather than per contest, so a 50-contest list stays cheap.
 * Tags are read as the raw JSON column and unpacked in JS instead of via D.jsonArrayJoin:
 * the join form multiplies rows per tag and — even in its left-join form — makes an
 * untagged problem easy to lose, and MOST LeetCode/AtCoder problems here have `tags = []`.
 * Unpacking in JS keeps every problem regardless of whether it carries tags.
 */
async function correlate(
  userId: number, contests: ContestFacts[],
  windows: Map<string, { startedAt: Date; endsAt: Date }>,
): Promise<Map<string, SubRow[]>> {
  const byKey = new Map<string, SubRow[]>();
  for (const c of contests) byKey.set(`${c.platform}:${c.contestId}`, []);

  const platforms = [...new Set(contests.map((c) => c.platform))];
  for (const platform of platforms) {
    const mine = contests.filter((c) => c.platform === platform);
    const mode = ID_MATCH[platform];
    const params: unknown[] = [userId, platform];
    let cond: string;

    if (mode === 'prefix') {
      // LIKE narrows in SQL; the exact boundary check happens in JS (below), because a bare
      // prefix would also match a LONGER contest id — '213' would swallow all of '2130A'.
      cond = mine.map((c) => { params.push(`${contestSlug(platform, c.contestId)}%`); return `s.platform_problem_id like $${params.length}`; }).join(' or ');
    } else if (mode === 'before-underscore') {
      cond = mine.map((c) => { params.push(contestSlug(platform, c.contestId)); return `${D.before('s.platform_problem_id', '_')}=$${params.length}`; }).join(' or ');
    } else {
      cond = mine.map((c) => {
        const w = windows.get(`${platform}:${c.contestId}`)!;
        params.push(w.startedAt, w.endsAt);
        return `(s.submitted_at >= $${params.length - 1} and s.submitted_at < $${params.length})`;
      }).join(' or ');
    }

    const res = await query<SubRow>(
      `${SUB_SELECT} where s.user_id=$1 and s.platform=$2 and (${cond}) order by s.submitted_at asc`,
      params);

    for (const row of res.rows) {
      for (const c of mine) {
        const key = `${platform}:${c.contestId}`;
        const slug = contestSlug(platform, c.contestId);
        if (mode === 'prefix') {
          const id = row.platform_problem_id ?? '';
          // contest id followed by a NON-digit (the problem index) — never another contest.
          if (!(id.startsWith(slug) && !/^\d/.test(id.slice(slug.length)))) continue;
        } else if (mode === 'before-underscore') {
          if ((row.platform_problem_id ?? '').split('_')[0] !== slug) continue;
        } else {
          const w = windows.get(key)!;
          const t = new Date(row.submitted_at).getTime();
          if (t < w.startedAt.getTime() || t >= w.endsAt.getTime()) continue;
        }
        byKey.get(key)!.push(row);
      }
    }
  }
  return byKey;
}

/**
 * Drop time-window matches that cannot be contest problems: a problem whose FIRST submission
 * ever predates the round did not debut in it, so it is practice the window happened to
 * straddle. Cheap, and it is the only false-positive filter available without a problem→contest
 * mapping. (Measured on this DB: it removes nothing — every windowed LeetCode problem debuted
 * inside its contest — so the window is clean here rather than merely unchecked.)
 */
async function dropPreExistingProblems(
  userId: number, platform: string, rows: SubRow[], startedAt: Date,
): Promise<SubRow[]> {
  const ids = [...new Set(rows.map((r) => r.platform_problem_id).filter(Boolean))];
  if (!ids.length) return rows;
  const params: unknown[] = [userId, platform, startedAt];
  const ph = ids.map((id) => { params.push(id); return `$${params.length}`; }).join(',');
  const res = await query<{ platform_problem_id: string }>(
    `select platform_problem_id from submissions
      where user_id=$1 and platform=$2 and submitted_at < $3 and platform_problem_id in (${ph})
      group by platform_problem_id`, params);
  const stale = new Set(res.rows.map((r) => r.platform_problem_id));
  return stale.size ? rows.filter((r) => !stale.has(r.platform_problem_id)) : rows;
}

/** Fold correlated submissions into per-problem stats. */
function buildProblems(rows: SubRow[], startedAt: Date, endsAt: Date): ProblemStat[] {
  const by = new Map<string, SubRow[]>();
  for (const r of rows) {
    const id = r.platform_problem_id ?? '';
    if (!id) continue;
    (by.get(id) ?? by.set(id, []).get(id)!).push(r);
  }
  const out: ProblemStat[] = [];
  for (const [id, subs] of by) {
    subs.sort((a, b) => new Date(a.submitted_at).getTime() - new Date(b.submitted_at).getTime());
    const firstAc = subs.find((s) => isAc(s.verdict));
    const firstAcAt = firstAc ? new Date(firstAc.submitted_at) : null;
    const meta = subs.find((s) => s.name) ?? subs[0];
    out.push({
      id, name: meta.name ?? null, url: meta.url ?? null,
      rating: meta.rating == null ? null : Number(meta.rating),
      tags: parseTags(meta.tags),
      solved: !!firstAc, attempts: subs.length,
      firstAcMinutes: firstAcAt
        ? Math.max(0, Math.round((firstAcAt.getTime() - startedAt.getTime()) / 60_000))
        : null,
      verdicts: subs.map((s) => (s.verdict ?? 'UNKNOWN')),
      inContest: !!firstAcAt && firstAcAt.getTime() < endsAt.getTime(),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

function windowFor(
  c: ContestFacts, meta: { startsAt: Date | null; durationMin: number | null; url: string | null } | undefined,
  earliestSub: Date | null,
): { startedAt: Date; endsAt: Date; durationMin: number; source: string } {
  const durationMin = meta?.durationMin ?? DEFAULT_DURATION_MIN[c.platform] ?? FALLBACK_DURATION_MIN;
  const { startedAt, source } = resolveStart(
    c.platform, new Date(c.occurredAt), durationMin, earliestSub, meta?.startsAt ?? null);
  return { startedAt, endsAt: new Date(startedAt.getTime() + durationMin * 60_000), durationMin, source };
}

/**
 * Correlation is chicken-and-egg for id-matched platforms: the window depends on the earliest
 * correlated submission, which we only know after correlating. Resolve in two passes — a
 * provisional window (used only by time-window platforms, whose window does NOT depend on the
 * submissions) then the real one once the id matches are in hand.
 */
async function analyseAll(userId: number, contests: ContestFacts[]) {
  const metas = await loadContestMeta(contests);
  const provisional = new Map<string, { startedAt: Date; endsAt: Date }>();
  for (const c of contests) {
    const w = windowFor(c, metas.get(`${c.platform}:${c.contestId}`), null);
    provisional.set(`${c.platform}:${c.contestId}`, { startedAt: w.startedAt, endsAt: w.endsAt });
  }
  const correlated = await correlate(userId, contests, provisional);

  const out = [];
  for (const c of contests) {
    const key = `${c.platform}:${c.contestId}`;
    const method = matchMethodFor(c.platform);
    let rows = correlated.get(key) ?? [];
    const earliest = rows.length ? new Date(rows[0].submitted_at) : null;
    const w = windowFor(c, metas.get(key), earliest);
    if (method === 'time-window' && rows.length) {
      rows = await dropPreExistingProblems(userId, c.platform, rows, w.startedAt);
    }
    out.push({
      contest: c, meta: metas.get(key), method, window: w,
      problems: buildProblems(rows, w.startedAt, w.endsAt),
      submissions: rows.length,
    });
  }
  return out;
}

/** The configured default contest count, clamped. */
export async function analysisContestCount(): Promise<number> {
  try { return await getSetting('analysisContestCount'); } catch { return 8; }
}

/** GET /api/contests/analysis — recent rated contests with solved/attempted per contest. */
export async function getContestAnalysisList(userId: number, limit: number) {
  const contests = await loadContests(userId, limit);
  const analysed = await analyseAll(userId, contests);
  return {
    limit, count: analysed.length,
    contests: analysed.map((a) => ({
      platform: a.contest.platform, contestId: a.contest.contestId, name: a.contest.name,
      occurredAt: a.contest.occurredAt, rating: a.contest.rating, delta: a.contest.delta,
      place: a.contest.place,
      solved: a.problems.filter((p) => p.solved).length,
      attempted: a.problems.length,
      matchMethod: a.method,
    })),
  };
}

/** A platform-appropriate deep link, used when no `contests` row carries a real url. */
function contestUrl(platform: string, contestId: string, fallback: string | null): string | null {
  if (fallback) return fallback;
  const slug = contestSlug(platform, contestId);
  if (platform === 'codeforces') return `https://codeforces.com/contest/${slug}`;
  if (platform === 'atcoder') return `https://atcoder.jp/contests/${slug}`;
  if (platform === 'leetcode') return `https://leetcode.com/contest/${slug}/`;
  return null;
}

/** GET /api/contests/analysis/:platform/:contestId — the single-contest deep dive. */
export async function getContestAnalysis(userId: number, platform: string, contestId: string) {
  const found = await loadContests(userId, 1, platform, contestId);
  if (!found.length) return null;
  const c = found[0];
  const [a] = await analyseAll(userId, [c]);

  const solvedProblems = a.problems.filter((p) => p.solved);
  const submissions = a.problems.reduce((s, p) => s + p.attempts, 0);
  const accepted = a.problems.reduce((s, p) => s + p.verdicts.filter((v) => isAc(v)).length, 0);

  // Pacing: cumulative solve count against minutes from the start, in solve order.
  const pacing = solvedProblems
    .filter((p) => p.firstAcMinutes != null)
    .sort((x, y) => x.firstAcMinutes! - y.firstAcMinutes!)
    .map((p, i) => ({ minutes: p.firstAcMinutes!, solved: i + 1 }));

  // Topics. `missed` = tags of problems attempted but NOT solved, minus anything they did
  // solve here — that is the actionable list. Untagged problems simply contribute nothing
  // rather than being dropped from the analysis.
  const solvedTags = new Set(solvedProblems.flatMap((p) => p.tags));
  const missedTags = new Set(a.problems.filter((p) => !p.solved).flatMap((p) => p.tags));
  for (const t of solvedTags) missedTags.delete(t);
  const untagged = a.problems.filter((p) => p.tags.length === 0).length;

  // Context: this contest against the user's own rated history.
  const hist = await query<{ delta: number | null }>(
    'select delta from rating_history where user_id=$1 and delta is not null', [userId]);
  const deltas = hist.rows.map((r) => Number(r.delta));
  const avgDelta = deltas.length ? Math.round(deltas.reduce((s, d) => s + d, 0) / deltas.length) : null;
  const bestDelta = deltas.length ? Math.max(...deltas) : null;
  const worstDelta = deltas.length ? Math.min(...deltas) : null;

  let note: string | null = null;
  if (!a.problems.length) {
    note = a.method === 'contest-id'
      ? `No submissions for contest ${contestId} are stored, so only the rating result is known. `
        + `Problem-level detail needs submissions whose problem id starts with "${contestSlug(platform, contestId)}"; the sync may not reach back this far.`
      : `No submissions were found between ${a.window.startedAt.toISOString()} and ${a.window.endsAt.toISOString()}. `
        + `${platform} submissions carry no contest id, so participation can only be inferred from that window — `
        + `nothing landed in it, so the rating result is all that is known.`;
  } else if (a.method === 'time-window') {
    note = `Problems were matched by submission time (${a.window.startedAt.toISOString()} → ${a.window.endsAt.toISOString()}), `
      + `not by contest id — ${platform} does not expose one. Anything else submitted during the round would appear here too. `
      + `Problems already attempted before the round started were excluded.`;
  }

  return {
    contest: {
      platform: c.platform, contestId: c.contestId, name: c.name, occurredAt: c.occurredAt,
      url: contestUrl(c.platform, c.contestId, a.meta?.url ?? null),
    },
    rating: {
      before: c.rating != null && c.delta != null ? c.rating - c.delta : null,
      after: c.rating, delta: c.delta, place: c.place,
    },
    problems: a.problems,
    totals: {
      solved: solvedProblems.length,
      attempted: a.problems.length,
      submissions,
      accuracy: submissions ? Math.round((accepted / submissions) * 100) / 100 : 0,
      solvedInContest: solvedProblems.filter((p) => p.inContest).length,
      untagged,
    },
    pacing,
    topics: { solved: [...solvedTags].sort(), missed: [...missedTags].sort() },
    context: {
      avgDelta, bestDelta, worstDelta, ratedContests: deltas.length,
      isBest: c.delta != null && bestDelta != null && c.delta === bestDelta,
      isWorst: c.delta != null && worstDelta != null && c.delta === worstDelta,
    },
    matchMethod: a.method,
    // How the clock was set, so the UI can caveat pacing when it was not an authoritative start.
    window: {
      startedAt: a.window.startedAt.toISOString(), endsAt: a.window.endsAt.toISOString(),
      durationMin: a.window.durationMin, startSource: a.window.source,
    },
    ...(note ? { note } : {}),
  };
}
