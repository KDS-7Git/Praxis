import type {
  AuthCredential, CanonicalSubmission, PlatformAdapter, Profile, RatingPoint, UpcomingContest,
} from './adapter.js';

// CTFtime blocks the default UA; a browser-like UA is required.
const UA = { 'User-Agent': 'Mozilla/5.0 (Praxis CTF tracker)' };

/**
 * CTFtime is team-based and public. `handle` is a team id (from ctftime.org/team/<id>).
 * We surface the team's yearly rating (as a rating series) and upcoming CTF events (great for
 * the cyber contest radar). There is no per-user solve feed, so submissions are empty.
 */
export const ctftimeAdapter: PlatformAdapter = {
  id: 'ctftime',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    const empty: Profile = { handle, displayName: null, rating: null, maxRating: null, rank: null, avatar: null };
    if (!/^\d+$/.test(handle)) return empty;
    try {
      const res = await fetch(`https://ctftime.org/api/v1/teams/${handle}/`, { headers: UA });
      if (!res.ok) return empty;
      const d = (await res.json()) as any;
      const years = Object.keys(d.rating ?? {}).sort();
      const latest = years.length ? d.rating[years[years.length - 1]] : null;
      const points = years.map((y) => Number(d.rating[y]?.rating_points ?? 0)).filter((n) => n > 0);
      return {
        handle,
        displayName: d.name ?? null,
        rating: latest?.rating_points != null ? Math.round(Number(latest.rating_points)) : null,
        maxRating: points.length ? Math.round(Math.max(...points)) : null,
        rank: latest?.rating_place != null ? `#${latest.rating_place}` : null,
        avatar: d.logo ?? null,
      };
    } catch { return empty; }
  },

  async fetchRatingHistory({ handle }: AuthCredential): Promise<RatingPoint[]> {
    if (!/^\d+$/.test(handle)) return [];
    try {
      const res = await fetch(`https://ctftime.org/api/v1/teams/${handle}/`, { headers: UA });
      if (!res.ok) return [];
      const d = (await res.json()) as any;
      return Object.entries(d.rating ?? {})
        .map(([year, v]: [string, any]) => ({
          contestId: year,
          contestName: `${year} season`,
          newRating: Math.round(Number(v?.rating_points ?? 0)),
          delta: null,
          rank: v?.rating_place != null ? Number(v.rating_place) : null,
          occurredAt: new Date(`${year}-12-31T00:00:00Z`).toISOString(),
        }))
        .filter((r) => r.newRating > 0)
        .sort((a, b) => a.contestId.localeCompare(b.contestId));
    } catch { return []; }
  },

  async fetchSubmissions(): Promise<CanonicalSubmission[]> { return []; },

  /** Upcoming CTF competitions — feeds the cyber contest radar. */
  async fetchUpcomingContests(): Promise<UpcomingContest[]> {
    try {
      const now = Math.floor(Date.now() / 1000);
      const res = await fetch(`https://ctftime.org/api/v1/events/?limit=30&start=${now}`, { headers: UA });
      if (!res.ok) return [];
      const list = (await res.json()) as any[];
      return list.map((e) => ({
        platform: 'ctftime',
        contestId: String(e.id),
        name: e.title,
        url: e.url || e.ctftime_url,
        startsAt: new Date(e.start).toISOString(),
        durationMin: e.duration ? (e.duration.days * 1440 + e.duration.hours * 60) : null,
        phase: 'BEFORE',
      })).filter((c) => new Date(c.startsAt).getTime() > Date.now());
    } catch { return []; }
  },
};
