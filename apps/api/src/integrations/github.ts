import type {
  AuthCredential, CanonicalSubmission, PlatformAdapter, Profile, RatingPoint, UpcomingContest,
} from './adapter.js';

const UA = { 'User-Agent': 'Praxis/0.1', Accept: 'application/vnd.github+json' };

/**
 * GitHub as an activity source: push events feed the unified heatmap so commits
 * count as practice. The public events API only exposes ~90 days / 300 events;
 * a token (Tier-2 OAuth) unlocks the full contribution graph — a later phase.
 */
export const githubAdapter: PlatformAdapter = {
  id: 'github',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(handle)}`, { headers: UA });
    if (!res.ok) return { handle, displayName: null, rating: null, maxRating: null, rank: null, avatar: null };
    const u = (await res.json()) as { name?: string; avatar_url?: string; public_repos?: number };
    return {
      handle,
      displayName: u.name ?? null,
      rating: u.public_repos ?? null, // not a rating; surfaced as "repos" in UI
      maxRating: null,
      rank: null,
      avatar: u.avatar_url ?? null,
    };
  },

  async fetchSubmissions({ handle }: AuthCredential, max = 300): Promise<CanonicalSubmission[]> {
    const out: CanonicalSubmission[] = [];
    for (let page = 1; page <= 3 && out.length < max; page++) {
      const res = await fetch(
        `https://api.github.com/users/${encodeURIComponent(handle)}/events?per_page=100&page=${page}`,
        { headers: UA },
      );
      if (!res.ok) break;
      const events = (await res.json()) as {
        id: string; type: string; created_at: string;
        repo?: { name: string }; payload?: { commits?: unknown[] };
      }[];
      if (!events.length) break;
      for (const e of events) {
        if (e.type !== 'PushEvent') continue;
        const repo = e.repo?.name ?? 'repo';
        out.push({
          platform: 'github',
          platformSubmissionId: e.id,
          platformProblemId: repo,
          verdict: 'OK', // a push counts as activity
          language: null,
          submittedAt: new Date(e.created_at).toISOString(),
          runtimeMs: null,
          memoryKb: null,
          problem: {
            platform: 'github',
            platformProblemId: repo,
            name: repo,
            rating: null,
            tags: ['commit'],
            url: `https://github.com/${repo}`,
          },
        });
      }
    }
    return out.slice(0, max);
  },

  async fetchRatingHistory(): Promise<RatingPoint[]> {
    return [];
  },
  async fetchUpcomingContests(): Promise<UpcomingContest[]> {
    return [];
  },
};
