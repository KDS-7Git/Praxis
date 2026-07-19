import { query } from '../db.js';
import { upsert, D } from '../dialect.js';
import { getAdapter } from '../integrations/registry.js';
import { decryptSecret } from '../crypto.js';
import type { AuthCredential } from '../integrations/adapter.js';

export interface PlatformSyncSummary {
  platform: string;
  handle: string;
  submissions: number;
  problems: number;
  ratingPoints: number;
  contests: number;
  activityDays?: number;
  ok: boolean;
  error?: string;
  durationMs: number;
}

interface AccountRow {
  id: number;
  platform: string;
  handle: string;
  auth_tier: number;
  encrypted_credential: Buffer | null;
}

async function upsertSubmissionsAndProblems(userId: number, subs: import('../integrations/adapter.js').CanonicalSubmission[]) {
  const seen = new Set<string>();
  for (const s of subs) {
    if (s.problem && !seen.has(s.problem.platform + s.problem.platformProblemId)) {
      seen.add(s.problem.platform + s.problem.platformProblemId);
      await query(
        `insert into problems (platform, platform_problem_id, name, rating, tags, url)
         values ($1,$2,$3,$4,$5,$6)
         ${upsert('platform, platform_problem_id',
           'name=excluded.name, rating=coalesce(excluded.rating, problems.rating), tags=excluded.tags, url=excluded.url',
           'name=values(name), rating=coalesce(values(rating), rating), tags=values(tags), url=values(url)')}`,
        [s.problem.platform, s.problem.platformProblemId, s.problem.name, s.problem.rating, s.problem.tags, s.problem.url],
      );
    }
    await query(
      `insert into submissions
         (user_id, platform, platform_submission_id, platform_problem_id, verdict, language,
          submitted_at, runtime_ms, memory_kb, code)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ${upsert('user_id, platform, platform_submission_id',
         'verdict=excluded.verdict, code=coalesce(excluded.code, submissions.code)',
         'verdict=values(verdict), code=coalesce(values(code), code)')}`,
      [userId, s.platform, s.platformSubmissionId, s.platformProblemId, s.verdict, s.language,
       s.submittedAt, s.runtimeMs, s.memoryKb, s.code ?? null],
    );
  }
  return seen.size;
}

/** Upsert calendar-API day counts (full-history heatmap data) in bulk. */
async function upsertActivityDays(userId: number, platform: string, days: import('../integrations/adapter.js').ActivityDay[]) {
  const CHUNK = 200;
  for (let i = 0; i < days.length; i += CHUNK) {
    const chunk = days.slice(i, i + CHUNK);
    const values = chunk.map((_, j) => `($1,$2,$${j * 2 + 3},$${j * 2 + 4})`).join(',');
    await query(
      `insert into activity_days (user_id, platform, day, cnt) values ${values}
       ${upsert('user_id, platform, day', 'cnt=excluded.cnt', 'cnt=values(cnt)')}`,
      [userId, platform, ...chunk.flatMap((d) => [d.date, d.count])],
    );
  }
}

/** Sync one platform account for one user. Never throws — records status instead. */
export async function syncPlatformAccount(userId: number, account: AccountRow, max = 3000): Promise<PlatformSyncSummary> {
  const start = Date.now();
  const adapter = getAdapter(account.platform);
  const cred: AuthCredential = { handle: account.handle };
  if (account.encrypted_credential) {
    try { cred.token = decryptSecret(account.encrypted_credential); } catch { /* ignore */ }
  }
  const summary: PlatformSyncSummary = {
    platform: account.platform, handle: account.handle,
    submissions: 0, problems: 0, ratingPoints: 0, contests: 0, ok: true, durationMs: 0,
  };
  try {
    const profile = await adapter.fetchProfile(cred);
    await query(
      `update platform_accounts set display_name=$3, rating=$4, max_rating=$5, place=$6, avatar=$7,
         status='ok', last_synced_at=now() where user_id=$1 and platform=$2`,
      [userId, account.platform, profile.displayName, profile.rating, profile.maxRating, profile.rank, profile.avatar],
    );

    const subs = await adapter.fetchSubmissions(cred, max);
    summary.submissions = subs.length;
    summary.problems = await upsertSubmissionsAndProblems(userId, subs);

    // Calendar APIs give per-day counts for the WHOLE account history even when the
    // submission list above is capped (e.g. LeetCode/GfG without a session cookie).
    if (adapter.fetchDailyActivity) {
      const days = await adapter.fetchDailyActivity(cred);
      summary.activityDays = days.length;
      await upsertActivityDays(userId, account.platform, days);
    }

    const rating = await adapter.fetchRatingHistory(cred);
    summary.ratingPoints = rating.length;
    for (const r of rating) {
      await query(
        `insert into rating_history (user_id, platform, contest_id, contest_name, rating, delta, place, occurred_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         ${upsert('user_id, platform, contest_id',
           'rating=excluded.rating, delta=excluded.delta, place=excluded.place',
           'rating=values(rating), delta=values(delta), place=values(place)')}`,
        [userId, account.platform, r.contestId, r.contestName, r.newRating, r.delta, r.rank, r.occurredAt],
      );
    }
  } catch (err) {
    summary.ok = false;
    summary.error = err instanceof Error ? err.message : String(err);
    await query(`update platform_accounts set status='error' where user_id=$1 and platform=$2`,
      [userId, account.platform]).catch(() => {});
  }
  summary.durationMs = Date.now() - start;
  return summary;
}

/** Sync all of a user's connected platforms, then refresh their skill graph. */
export async function syncUser(userId: number, max = 3000): Promise<PlatformSyncSummary[]> {
  const accounts = await query<AccountRow>(
    `select id, platform, handle, auth_tier, encrypted_credential from platform_accounts where user_id=$1`,
    [userId],
  );
  const summaries: PlatformSyncSummary[] = [];
  for (const acc of accounts.rows) {
    summaries.push(await syncPlatformAccount(userId, acc, max));
  }
  await refreshContests(); // global upcoming-contest feed
  await updateMastery(userId);
  return summaries;
}

/** Pull upcoming contests from per-platform adapters + the CLIST/keyless aggregator. */
export async function refreshContests(): Promise<number> {
  const { supportedPlatforms } = await import('../integrations/registry.js');
  const { fetchAggregatedContests } = await import('../integrations/contest-sources.js');
  const sources: import('../integrations/adapter.js').UpcomingContest[][] = [];
  for (const platform of supportedPlatforms) {
    try { sources.push(await getAdapter(platform).fetchUpcomingContests()); } catch { /* skip */ }
  }
  try { sources.push(await fetchAggregatedContests()); } catch { /* skip */ }

  let total = 0;
  for (const contests of sources) {
    for (const c of contests) {
      if (!c.startsAt) continue;
      try {
        await query(
          `insert into contests (platform, contest_id, name, url, starts_at, duration_min, phase)
           values ($1,$2,$3,$4,$5,$6,$7)
           ${upsert('platform, contest_id',
             'name=excluded.name, starts_at=excluded.starts_at, duration_min=excluded.duration_min, phase=excluded.phase',
             'name=values(name), starts_at=values(starts_at), duration_min=values(duration_min), phase=values(phase)')}`,
          [c.platform, c.contestId, c.name, c.url, c.startsAt, c.durationMin, c.phase],
        );
        total++;
      } catch { /* one bad row must not abort the batch */ }
    }
  }
  // Prune contests that have already started/ended so the table stays small and tidy.
  await query(`delete from contests where starts_at < ${D.intervalAgo(1, 'day')}`).catch(() => {});
  return total;
}

/** Recompute the skill graph (solved-per-tag → mastery score) from stored data. */
export async function updateMastery(userId: number): Promise<void> {
  const res = await query<{ tag: string; solved: number; attempts: number }>(
    `select jt.tag as tag,
            count(distinct case when s.verdict='OK' then s.platform_problem_id end) as solved,
            count(distinct s.platform_problem_id) as attempts
       from submissions s
       join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
       ${D.jsonArrayJoin('p.tags', 'jt', 'tag')}
      where s.user_id=$1
      group by jt.tag`,
    [userId],
  );
  for (const row of res.rows) {
    const solved = Number(row.solved);
    const attempts = Math.max(1, Number(row.attempts));
    // Simple saturating mastery: grows with solved count, tempered by success ratio.
    const score = Math.min(1, (solved / (solved + 8)) * (0.5 + 0.5 * (solved / attempts)));
    await query(
      `insert into mastery (user_id, topic, score, solved, attempts, updated_at)
       values ($1,$2,$3,$4,$5,now())
       ${upsert('user_id, topic',
         'score=excluded.score, solved=excluded.solved, attempts=excluded.attempts, updated_at=now()',
         'score=values(score), solved=values(solved), attempts=values(attempts), updated_at=now()')}`,
      [userId, row.tag, score, solved, Number(row.attempts)],
    );
  }
}
