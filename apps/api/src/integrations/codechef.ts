import type {
  AuthCredential, CanonicalSubmission, PlatformAdapter, Profile, RatingPoint, UpcomingContest,
} from './adapter.js';

const UA = { 'User-Agent': 'Mozilla/5.0 (Praxis)' };

function starsRank(stars: number | null): string | null {
  if (stars == null) return null;
  return `${stars}★`;
}

/**
 * CodeChef has no official public API. A community endpoint exposes rating/stars and rating
 * history by handle. Per-submission history isn't publicly available (Tier-3), so the heatmap
 * gets CodeChef via contests/rating rather than individual solves.
 */
export const codechefAdapter: PlatformAdapter = {
  id: 'codechef',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    const empty: Profile = { handle, displayName: null, rating: null, maxRating: null, rank: null, avatar: null };
    try {
      const res = await fetch(`https://codechef-api.vercel.app/handle/${encodeURIComponent(handle)}`, { headers: UA });
      if (!res.ok) return empty;
      const d = (await res.json()) as any;
      const stars = d.stars ? Number(String(d.stars).replace(/[^\d]/g, '')) : null;
      return {
        handle,
        displayName: d.name ?? null,
        rating: d.currentRating ?? null,
        maxRating: d.highestRating ?? null,
        rank: starsRank(stars),
        avatar: d.profile ?? null,
      };
    } catch { return empty; }
  },

  async fetchRatingHistory({ handle }: AuthCredential): Promise<RatingPoint[]> {
    try {
      const res = await fetch(`https://codechef-api.vercel.app/handle/${encodeURIComponent(handle)}`, { headers: UA });
      if (!res.ok) return [];
      const d = (await res.json()) as any;
      const arr: any[] = d.ratingData ?? [];
      return arr.map((c) => ({
        contestId: String(c.code ?? c.getyear ?? c.name),
        contestName: c.name ?? c.code ?? 'CodeChef',
        newRating: Number(c.rating),
        delta: null,
        rank: c.rank != null ? Number(c.rank) : null,
        occurredAt: c.end_date ? new Date(c.end_date.replace(' ', 'T') + 'Z').toISOString()
          : new Date(`${c.getyear || 2020}-${String(c.getmonth || 1).padStart(2, '0')}-${String(c.getday || 1).padStart(2, '0')}T00:00:00Z`).toISOString(),
      })).filter((r) => !Number.isNaN(r.newRating) && !Number.isNaN(new Date(r.occurredAt).getTime()));
    } catch { return []; }
  },

  async fetchSubmissions(): Promise<CanonicalSubmission[]> { return []; },
  async fetchUpcomingContests(): Promise<UpcomingContest[]> { return []; }, // covered by the aggregator
};
