import type {
  AuthCredential, CanonicalSubmission, PlatformAdapter, Profile, RatingPoint, SubmissionRef, UpcomingContest,
} from './adapter.js';

const UA = { 'User-Agent': 'Praxis/0.1 (self-hosted dashboard)' };
// atcoder.jp's nginx WAF 403s a bare UA — public submission pages need browser-like headers.
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Decode the HTML entities AtCoder escapes inside the <pre id="submission-code"> block.
 *  AtCoder numeric-escapes many chars (e.g. '+' → &#43;), so decode numeric entities too. */
function decodeEntities(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&'); // last, so we don't re-trigger the above
}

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

  /**
   * AtCoder serves every submission's source PUBLICLY (cookie-free) at
   * /contests/{contest}/submissions/{id} — just needs browser-like headers to clear the WAF.
   * contest id is parsed from the stored problem url, falling back to the problem_id prefix
   * (problem_id is always "{contest}_{index}").
   */
  async fetchSubmissionCode(_cred: AuthCredential, ref: SubmissionRef): Promise<string | null> {
    const contest = ref.url?.match(/contests\/([^/]+)\/tasks/)?.[1]
      ?? (ref.problemId.includes('_') ? ref.problemId.slice(0, ref.problemId.lastIndexOf('_')) : ref.problemId);
    if (!contest || !ref.submissionId) return null;
    try {
      const res = await fetch(`https://atcoder.jp/contests/${contest}/submissions/${ref.submissionId}`, { headers: BROWSER_HEADERS });
      if (!res.ok) return null;
      const html = await res.text();
      const m = html.match(/<pre[^>]*id="submission-code"[^>]*>([\s\S]*?)<\/pre>/);
      const code = m ? decodeEntities(m[1]) : null;
      return code && code.trim() ? code : null;
    } catch { return null; }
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
