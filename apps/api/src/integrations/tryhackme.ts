import type {
  AuthCredential, CanonicalSubmission, PlatformAdapter, Profile, RatingPoint, UpcomingContest,
} from './adapter.js';

const UA = { 'User-Agent': 'Mozilla/5.0 (Praxis)' };

/**
 * TryHackMe — best effort. Public profile stats (rank/points) via community endpoints; these
 * change often and may require a session, so this degrades gracefully to an empty-but-valid
 * result. A cookie (Tier-3) can be added later for richer detail.
 */
export const tryhackmeAdapter: PlatformAdapter = {
  id: 'tryhackme',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    const empty: Profile = { handle, displayName: null, rating: null, maxRating: null, rank: null, avatar: null };
    for (const url of [
      `https://tryhackme.com/api/user/${encodeURIComponent(handle)}`,
      `https://tryhackme.com/api/user/rank/${encodeURIComponent(handle)}`,
    ]) {
      try {
        const res = await fetch(url, { headers: UA });
        if (!res.ok) continue;
        const d = (await res.json()) as any;
        const points = d.points ?? d.userPoints ?? null;
        if (points == null && d.userRank == null) continue;
        return { handle, displayName: d.username ?? handle, rating: points != null ? Number(points) : null,
          maxRating: null, rank: d.userRank != null ? `#${d.userRank}` : null, avatar: d.avatar ?? null };
      } catch { /* try next */ }
    }
    return empty;
  },

  async fetchSubmissions(): Promise<CanonicalSubmission[]> { return []; },
  async fetchRatingHistory(): Promise<RatingPoint[]> { return []; },
  async fetchUpcomingContests(): Promise<UpcomingContest[]> { return []; },
};
