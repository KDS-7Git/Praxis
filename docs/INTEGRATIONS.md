# Platform Integrations — sync & auth strategy

This is the hardest and riskiest part of the project, so it gets the most careful design.
Two problems: **how we authenticate** to each platform, and **how we pull data** from each.

## Auth: the layered strategy (read this first)

You asked for password login *and* a strong low-restriction alternative. Here is the ladder,
best → fallback. Praxis always prefers the highest tier a platform supports.

| Tier | Method | Where it applies | Safety |
|------|--------|------------------|--------|
| **1. Public handle** | Just your username. Read public API/profile. | Codeforces, AtCoder, most solved/rating data | ✅ No secrets stored at all. **Default.** |
| **2. Official API key / OAuth** | Platform-issued token, read-only scope | Codeforces API key (optional), GitHub, Google Calendar | ✅ Revocable, scoped, no password. |
| **3. Session cookie / token** | You paste a session token from your browser | LeetCode, GFG (no public API) | ⚠️ Encrypted at rest; you can revoke by logging out on the platform. |
| **4. Password (guarded fallback)** | You provide credentials; server logs in headlessly | Only where nothing else works | 🔒 Encrypted with a per-user key derived from *your* master password; only ever decrypted in-memory on your own server. Off by default. |

**The "minimum restriction" alternative you wanted = Tier 1 + Tier 3.** Most of what a CP
tracker needs (solved problems, ratings, submission history) is *public* and reachable by handle
alone. Session tokens cover the two platforms without APIs. Passwords become a rarely-needed last
resort, not the primary mechanism — which is both safer and less friction for users who won't
share credentials.

> Legal/ToS note: LeetCode and GFG have no official public API and their ToS restrict scraping.
> Praxis is self-hosted and single-user, syncing **your own** account at a polite rate — the
> personal-use equivalent of opening your own profile. This is fine for you and a handful of
> friends. If it ever becomes a public multi-tenant service, each user must connect *their own*
> account (never centralized scraping), and we honor rate limits + robots. This constraint is
> baked into the adapter design (per-user credentials, per-user rate budget).

## Per-platform adapters

All adapters implement one interface so the tracker doesn't care which platform it's talking to:

```ts
interface PlatformAdapter {
  id: 'codeforces' | 'leetcode' | 'atcoder' | 'gfg' | ...
  authTiersSupported: AuthTier[]
  fetchProfile(cred): Promise<Profile>          // handle, current rating, rank
  fetchSubmissions(cred, since): Promise<Submission[]>
  fetchRatingHistory(cred): Promise<RatingPoint[]>
  fetchUpcomingContests(): Promise<Contest[]>    // platform-wide, no auth
  normalize(raw): CanonicalSubmission            // → shared shape
}
```

| Platform | Data source | Auth tier | Notes |
|----------|-------------|-----------|-------|
| **Codeforces** | Official public API (`user.status`, `user.rating`, `contest.list`) | 1 (2 optional) | Cleanest. Full submission verdicts, rating history, contests. Build this **first**. |
| **AtCoder** | Public API via kenkoooo AtCoder Problems API + official contest feed | 1 | Well-documented community API. |
| **LeetCode** | Private GraphQL endpoint | 1 for stats + full heatmap, 3 for per-submission history | `userCalendar` gives every active year's per-day counts cookie-free (full heatmap); public submission list caps at ~20; session cookie unlocks the full dump incl. source code. |
| **GFG** | Public profile APIs (`authapi` + `practiceapi`) | 1 | Profile, full solved history (with timestamps) and per-day yearwise calendar are all public — no cookie needed. |
| **CodeChef** | Public profile | 1 | Similar to CF pattern. |
| **GitHub** | Official REST/GraphQL + OAuth | 2 | Optional — commits feed into the unified heatmap. |

New platforms = one new file implementing the interface. Nothing else changes.

## Sync engine

- **Scheduler** enqueues per-user, per-platform sync jobs (default every 30–60 min; contests
  hourly). Cron-like, driven by BullMQ repeatable jobs.
- **Incremental**: store a per-platform `syncCursor` (last submission id/time) so we only pull
  deltas. First sync backfills history in pages.
- **Rate-limit-aware**: each adapter declares a rate budget; the worker respects it with token-
  bucket throttling and exponential backoff on 429/5xx.
- **Idempotent upserts**: canonical submissions keyed by `(platform, platformSubmissionId)` so
  re-syncs never duplicate.
- **Resilience**: a failing platform never blocks others; failures surface as a per-platform
  "last synced / needs attention" chip in the UI.

## The unified heatmap

All platforms normalize to a single `activity` stream (date, platform, kind, weight). The heatmap
aggregates across every connected source — a solved CF problem, a LeetCode AC, a GitHub commit,
and a completed lab all count — giving one true picture of daily practice instead of five
fragmented calendars.

## "Peeked at the solution" detection

A differentiator the AI mentor relies on. Signals we normalize per submission:

- Time-to-first-submission after opening a problem (very short → likely looked up).
- Verdict pattern (straight AC on a hard problem with no wrong attempts, no prior related solves).
- Editorial/solution page visited before AC (when the platform exposes it, or via optional
  browser-extension telemetry the user installs).
- Submission code similarity to known editorial solutions (embedding compare).

These feed a per-problem `authenticityScore` used to schedule genuine revisions (see AI doc).
