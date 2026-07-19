import type {
  AuthCredential, CanonicalSubmission, PlatformAdapter, Profile, RatingPoint, UpcomingContest,
} from './adapter.js';

const UA = { 'User-Agent': 'Praxis/0.1 (self-hosted dashboard)' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const VERDICT: Record<string, string> = {
  AC: 'OK', WA: 'WRONG_ANSWER', TLE: 'TLE', MLE: 'MLE', RE: 'RTE',
  CE: 'CE', OLE: 'OLE', IE: 'IE', WJ: 'TESTING', WR: 'TESTING',
};

/** AtCoder rating band → colour/rank name. */
function atcoderRank(r: number | null): string | null {
  if (r == null) return null;
  if (r < 400) return 'gray';
  if (r < 800) return 'brown';
  if (r < 1200) return 'green';
  if (r < 1600) return 'cyan';
  if (r < 2000) return 'blue';
  if (r < 2400) return 'yellow';
  if (r < 2800) return 'orange';
  return 'red';
}

interface AcHistory {
  IsRated: boolean; Place: number; OldRating: number; NewRating: number;
  ContestName: string; ContestScreenName: string; EndTime: string;
}
interface AcSubmission {
  id: number; epoch_second: number; problem_id: string; contest_id: string;
  user_id: string; language: string; point: number; result: string;
  execution_time: number | null;
}
interface AcContest { id: string; start_epoch_second: number; duration_second: number; title: string; }

async function history(handle: string): Promise<AcHistory[]> {
  const res = await fetch(`https://atcoder.jp/users/${encodeURIComponent(handle)}/history/json`, { headers: UA });
  if (!res.ok) return [];
  return (await res.json()) as AcHistory[];
}

export const atcoderAdapter: PlatformAdapter = {
  id: 'atcoder',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    const h = await history(handle);
    const rated = h.filter((x) => x.IsRated);
    const rating = rated.length ? rated[rated.length - 1].NewRating : null;
    const maxRating = rated.length ? Math.max(...rated.map((x) => x.NewRating)) : null;
    return { handle, displayName: null, rating, maxRating, rank: atcoderRank(rating), avatar: null };
  },

  async fetchSubmissions({ handle }: AuthCredential, max = 3000): Promise<CanonicalSubmission[]> {
    const out: CanonicalSubmission[] = [];
    let from = 0;
    // kenkoooo v3 returns up to 500 per call; paginate by last epoch_second.
    for (let page = 0; page < 40 && out.length < max; page++) {
      const url = `https://kenkoooo.com/atcoder/atcoder-api/v3/user/submissions?user=${encodeURIComponent(handle)}&from_second=${from}`;
      const res = await fetch(url, { headers: UA });
      if (!res.ok) break;
      const batch = (await res.json()) as AcSubmission[];
      if (!batch.length) break;
      for (const s of batch) {
        out.push({
          platform: 'atcoder',
          platformSubmissionId: String(s.id),
          platformProblemId: s.problem_id,
          verdict: VERDICT[s.result] ?? s.result,
          language: s.language,
          submittedAt: new Date(s.epoch_second * 1000).toISOString(),
          runtimeMs: s.execution_time ?? null,
          memoryKb: null,
          problem: {
            platform: 'atcoder',
            platformProblemId: s.problem_id,
            name: s.problem_id,
            rating: null,
            tags: [],
            url: `https://atcoder.jp/contests/${s.contest_id}/tasks/${s.problem_id}`,
          },
        });
      }
      const last = batch[batch.length - 1].epoch_second;
      if (last + 1 <= from) break;
      from = last + 1;
      await sleep(250); // be polite
    }
    return out.slice(0, max);
  },

  async fetchRatingHistory({ handle }: AuthCredential): Promise<RatingPoint[]> {
    const h = await history(handle);
    return h.filter((x) => x.IsRated).map((x) => ({
      contestId: x.ContestScreenName,
      contestName: x.ContestName,
      newRating: x.NewRating,
      delta: x.NewRating - x.OldRating,
      rank: x.Place,
      occurredAt: new Date(x.EndTime).toISOString(),
    }));
  },

  async fetchUpcomingContests(): Promise<UpcomingContest[]> {
    const res = await fetch('https://kenkoooo.com/atcoder/resources/contests.json', { headers: UA });
    if (!res.ok) return [];
    const all = (await res.json()) as AcContest[];
    const now = Date.now() / 1000;
    const WEEK = 7 * 86400;
    return all
      .filter((c) => c.start_epoch_second > now && c.duration_second > 0 && c.duration_second < WEEK)
      .map((c) => ({
        platform: 'atcoder',
        contestId: c.id,
        name: c.title,
        url: `https://atcoder.jp/contests/${c.id}`,
        startsAt: new Date(c.start_epoch_second * 1000).toISOString(),
        durationMin: Math.round(c.duration_second / 60),
        phase: 'BEFORE',
      }))
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  },
};
