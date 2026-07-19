import type {
  AuthCredential, CanonicalSubmission, PlatformAdapter, Profile, RatingPoint, UpcomingContest,
} from './adapter.js';

/**
 * Hack The Box — the v4 API requires an App Token (Profile → App Tokens on HTB). Store it as the
 * platform credential (Tier-3). `handle` is your numeric HTB user id. Without a token this returns
 * an empty-but-valid result. HTB exposes no per-machine timeline via this endpoint, so submissions
 * are empty; rank/points power the cyber dashboard.
 */
export const hacktheboxAdapter: PlatformAdapter = {
  id: 'hackthebox',

  async fetchProfile({ handle, token }: AuthCredential): Promise<Profile> {
    const empty: Profile = { handle, displayName: null, rating: null, maxRating: null, rank: null, avatar: null };
    if (!token) return empty;
    const auth = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
    try {
      const res = await fetch(`https://labs.hackthebox.com/api/v4/user/profile/basic/${encodeURIComponent(handle)}`, {
        headers: { Authorization: auth, 'User-Agent': 'Mozilla/5.0 (Praxis)', Accept: 'application/json' },
      });
      if (!res.ok) return empty;
      const d = ((await res.json()) as any).profile ?? {};
      return {
        handle,
        displayName: d.name ?? null,
        rating: d.points != null ? Number(d.points) : null,
        maxRating: null,
        rank: d.rank ?? null,
        avatar: d.avatar ? `https://labs.hackthebox.com${d.avatar}` : null,
      };
    } catch { return empty; }
  },

  async fetchSubmissions(): Promise<CanonicalSubmission[]> { return []; },
  async fetchRatingHistory(): Promise<RatingPoint[]> { return []; },
  async fetchUpcomingContests(): Promise<UpcomingContest[]> { return []; },
};
