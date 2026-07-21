import type {
  ActivityDay, AuthCredential, CanonicalSubmission, FetchLimit, PagedFetchOpts, PlatformAdapter,
  ProblemMeta, Profile, RatingPoint, SubmissionPage, SubmissionRef, UpcomingContest,
} from './adapter.js';

const ENDPOINT = 'https://leetcode.com/graphql';
/** Cookied GraphQL endpoint (trailing slash) — what leetcode.com's own pages POST to. */
const LC_GRAPHQL = 'https://leetcode.com/graphql/';

/**
 * GraphQL helper. Returns null on failure, but NEVER silently — a Cloudflare 403 or a
 * GraphQL error used to vanish into `catch {}` and surface only as a short/empty result,
 * which is precisely how a failed profile fetch could look like "0 solved".
 */
async function gql<T>(query: string, variables: Record<string, unknown>, label = 'query'): Promise<T | null> {
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Praxis)',
        Referer: 'https://leetcode.com',
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      console.warn(`[leetcode] ${label}: HTTP ${res.status}${res.status === 403 ? ' — Cloudflare/bot check' : ''}`);
      return null;
    }
    const body = (await res.json()) as { data?: T; errors?: unknown };
    if (body.errors) console.warn(`[leetcode] ${label}: GraphQL errors ${JSON.stringify(body.errors).slice(0, 200)}`);
    return body.data ?? null;
  } catch (e) {
    console.warn(`[leetcode] ${label}: fetch failed — ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const LC_VERDICT: Record<string, string> = {
  Accepted: 'OK', 'Wrong Answer': 'WRONG_ANSWER', 'Time Limit Exceeded': 'TLE',
  'Memory Limit Exceeded': 'MLE', 'Runtime Error': 'RTE', 'Compile Error': 'CE',
  'Output Limit Exceeded': 'OLE',
};
const parseMs = (s?: string) => { const m = /([\d.]+)\s*ms/.exec(s ?? ''); return m ? Math.round(Number(m[1])) : null; };
const parseKb = (s?: string) => { const m = /([\d.]+)\s*(k|m|g)?b/i.exec(s ?? ''); if (!m) return null; const u = (m[2] ?? '').toLowerCase(); const mult = u === 'm' ? 1024 : u === 'g' ? 1024 * 1024 : u === 'k' ? 1 : 1 / 1024; return Math.round(Number(m[1]) * mult); };

/** Build the Cookie + csrf headers from a stored token (raw session value or full cookie string). */
function cookieHeaders(token: string): Record<string, string> {
  const cookie = token.includes('=') ? token : `LEETCODE_SESSION=${token}`;
  const csrf = /csrftoken=([^;]+)/.exec(cookie)?.[1] ?? '';
  return {
    Cookie: cookie,
    Referer: 'https://leetcode.com/',
    'User-Agent': 'Mozilla/5.0 (Praxis)',
    ...(csrf ? { 'x-csrftoken': csrf } : {}),
  };
}

interface LcDump {
  id: number; title: string; title_slug: string; status_display: string;
  lang: string; timestamp: number; runtime: string; memory: string;
  // Optional: the REST dump serves source inline, but the GraphQL submissionList path
  // (which reuses toCanonical) carries no code — it is filled later by fetchSubmissionCode.
  code?: string | null;
}

/** One row of GraphQL `submissionList.submissions` — same fields, camelCase, and NO code. */
interface LcGqlSubmission {
  id: number | string; title: string; titleSlug: string; status?: number | null;
  statusDisplay: string; lang: string; timestamp: number | string;
  url?: string | null; runtime?: string; memory?: string;
}

/** LeetCode's authed dump serves a fixed 20 rows per page. */
export const LC_PAGE_SIZE = 20;
const LC_PAGE_DELAY_MS = 700;  // polite pacing between pages
const LC_MAX_PAGES = 5000;     // hard safety bound (~100k submissions) — never an expected stop
const LC_STALE_PAGES = 3;      // incremental mode: stop after this many all-known pages
const LC_MAX_SOFT_FAILS = 5;   // consecutive transport hiccups before we give up and report
const LC_MAX_THROTTLE_RETRIES = 3; // mid-run 403/throttle backoffs before parking until next run

function toCanonical(s: LcDump): CanonicalSubmission {
  return {
    platform: 'leetcode',
    platformSubmissionId: String(s.id),
    platformProblemId: s.title_slug,
    verdict: LC_VERDICT[s.status_display] ?? s.status_display,
    language: s.lang ?? null,
    submittedAt: new Date(Number(s.timestamp) * 1000).toISOString(),
    runtimeMs: parseMs(s.runtime),
    memoryKb: parseKb(s.memory),
    code: s.code ?? null,
    problem: {
      platform: 'leetcode', platformProblemId: s.title_slug, name: s.title,
      rating: null, tags: [], url: `https://leetcode.com/problems/${s.title_slug}/`,
    },
  };
}

/** Map a GraphQL submissionList row onto the same canonical shape the REST dump produces.
 *  timestamp is epoch-seconds (string); titleSlug is the problem id; code is null here. */
function gqlRowToCanonical(s: LcGqlSubmission): CanonicalSubmission {
  return toCanonical({
    id: Number(s.id), title: s.title, title_slug: s.titleSlug,
    status_display: s.statusDisplay, lang: s.lang, timestamp: Number(s.timestamp),
    runtime: s.runtime ?? '', memory: s.memory ?? '',
    code: null, // submissionList never returns source — fetchSubmissionCode backfills it
  });
}

/** POST a GraphQL operation with the session cookie (mirrors leetcode.com's own pages). */
function postCookiedGraphQL(
  fetchImpl: typeof fetch,
  headers: Record<string, string>,
  query: string,
  variables: Record<string, unknown>,
): Promise<Response> {
  return fetchImpl(LC_GRAPHQL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ query, variables }),
  });
}

/**
 * Page the FULL authenticated history via the GraphQL `submissionList` endpoint — the one
 * leetcode.com's own /submissions page uses.
 *
 * WHY THIS OVER THE REST DUMP: the REST dump (`/api/submissions/`) reports `has_next=false`
 * before the whole logged-in history is reached, so a cookied account sees "history complete"
 * with fewer rows than actually exist. `submissionList` pages the entire authenticated history
 * (offset += limit while hasNext), which is exactly what the website shows when logged in.
 *
 * WHAT IT DOESN'T CARRY: `submissionList` returns NO source code. The REST dump served `code`
 * inline; here `code` is null and each accepted submission's source is filled lazily and
 * separately by `fetchSubmissionCode` (the GraphQL `submissionDetails` query) via the existing
 * code-backfill machinery. Rows are otherwise mapped through the same `toCanonical`/`LC_VERDICT`
 * path as the REST dump (statusDisplay → verdict, epoch-seconds timestamp → submittedAt,
 * titleSlug → problem id/slug), so downstream code cannot tell the two sources apart.
 *
 * FALLBACK CONTRACT: this returns the same `{ submissions, nextOffset, complete, error }` shape
 * as the REST pager and honours the identical per-run `max` budget, `startOffset` cursor,
 * `stopOnKnown`/`isKnown` incremental-stop, and `LC_MAX_PAGES` safety bound. Any failure is
 * reported in `error` (never thrown for the expected HTTP cases) so the caller can degrade to
 * the REST dump — see `fetchAuthedSubmissionsPaged`, which tries THIS first and falls back to
 * REST on error/throw/zero-rows, guaranteeing the change is never worse than before.
 *
 * Exported so the pagination contract is unit-testable against a stubbed fetch — the live
 * full-history path needs a session cookie we can't assume in CI.
 */
export async function fetchAuthedSubmissionsViaGraphQL(
  token: string,
  opts: PagedFetchOpts = {},
  fetchImpl: typeof fetch = fetch,
): Promise<SubmissionPage> {
  const headers = cookieHeaders(token);
  const budget = opts.max && opts.max > 0 ? opts.max : Number.POSITIVE_INFINITY;
  const isKnown = opts.isKnown ?? (() => false);
  const log = opts.log ?? (() => {});
  const out: CanonicalSubmission[] = [];
  const seen = new Set<string>();          // dedupe within the run (offsets shift as new rows land)
  let offset = Math.max(0, Math.floor(opts.startOffset ?? 0));
  let lastKey: string | null = null;       // opaque cursor the API may hand back; passed forward
  let complete = false;
  let error: string | null = null;
  let stalePages = 0;
  let softFails = 0;

  const QUERY =
    `query submissionList($offset:Int!,$limit:Int!,$lastKey:String,$questionSlug:String){
       submissionList(offset:$offset,limit:$limit,lastKey:$lastKey,questionSlug:$questionSlug){
         lastKey hasNext
         submissions{ id title titleSlug status statusDisplay lang timestamp url runtime memory }
       }
     }`;

  for (let page = 0; page < LC_MAX_PAGES; page++) {
    if (out.length >= budget) {
      log(`[leetcode] submissionList: per-run budget of ${budget} reached at offset ${offset} — will resume here next run`);
      break;
    }
    let rows: LcGqlSubmission[] = [];
    let hasNext = false;
    try {
      const res = await postCookiedGraphQL(fetchImpl, headers, QUERY,
        { offset, limit: LC_PAGE_SIZE, lastKey, questionSlug: null });
      if (res.status === 401 || res.status === 403) {
        // Same distinction the REST pager draws: a refusal mid-run is throttling (back off and
        // resume), a refusal on the first page is a bad/expired cookie. Either way `error` is
        // set (not thrown) so the caller degrades to the REST dump instead of trusting a short
        // result. See fetchAuthedSubmissionsPaged.
        const midRun = out.length > 0;
        if (midRun && ++softFails <= LC_MAX_THROTTLE_RETRIES) {
          log(`[leetcode] submissionList throttled (HTTP ${res.status}) at offset ${offset} — backing off (${softFails}/${LC_MAX_THROTTLE_RETRIES})`);
          await sleep(Math.min(5000 * softFails, 15000));
          continue;
        }
        error = midRun
          ? `LeetCode throttled submissionList (HTTP ${res.status}) after ${out.length} rows — fetched up to offset ${offset}.`
          : `LeetCode refused submissionList (HTTP ${res.status} — invalid/expired cookie or bot check).`;
        break;
      }
      if (res.status === 429) {
        if (++softFails >= LC_MAX_SOFT_FAILS) { error = 'LeetCode rate-limited submissionList (HTTP 429).'; break; }
        await sleep(5000);
        continue;
      }
      if (!res.ok) {
        if (++softFails >= LC_MAX_SOFT_FAILS) { error = `submissionList failed with HTTP ${res.status}.`; break; }
        await sleep(1500);
        continue;
      }
      const body = (await res.json()) as {
        data?: { submissionList?: { lastKey: string | null; hasNext: boolean; submissions: LcGqlSubmission[] } | null };
        errors?: unknown;
      };
      const list = body.data?.submissionList;
      if (!list) {
        // No submissionList payload — GraphQL errors, an unexpected shape, or an endpoint that
        // simply isn't serving it. Signal "unavailable" so the caller falls back to REST rather
        // than treating this as an empty history.
        error = body.errors
          ? `submissionList GraphQL error ${JSON.stringify(body.errors).slice(0, 160)}`
          : 'submissionList returned no data';
        break;
      }
      rows = list.submissions ?? [];
      hasNext = Boolean(list.hasNext);
      lastKey = list.lastKey ?? lastKey; // carry the cursor forward when the API returns one
      softFails = 0;
    } catch (e) {
      if (++softFails >= LC_MAX_SOFT_FAILS) {
        error = `submissionList unreachable — ${e instanceof Error ? e.message : String(e)}`;
        break;
      }
      await sleep(1500);
      continue;
    }

    if (!rows.length) { complete = true; log(`[leetcode] submissionList: end of history at offset ${offset}`); break; }

    let fresh = 0;
    for (const s of rows) {
      const id = String(s.id);
      if (seen.has(id)) continue;         // same row served twice (offset drift) — count once
      seen.add(id);
      if (!isKnown(id)) fresh++;
      out.push(gqlRowToCanonical(s));
    }
    offset += rows.length;
    log(`[leetcode] submissionList page ${page + 1}: ${rows.length} rows (${fresh} new) · offset=${offset} · run total=${out.length}`);

    if (!hasNext) { complete = true; log(`[leetcode] submissionList: reached end of history (hasNext=false) at offset ${offset}`); break; }
    if (opts.stopOnKnown && fresh === 0) {
      if (++stalePages >= LC_STALE_PAGES) {
        complete = true;
        log(`[leetcode] submissionList: ${LC_STALE_PAGES} consecutive pages already stored — history is up to date`);
        break;
      }
    } else {
      stalePages = 0;
    }
    await sleep(LC_PAGE_DELAY_MS);
  }

  return { submissions: out, nextOffset: complete ? 0 : offset, complete, error };
}

/**
 * Resumable Tier-3 history pager. Tries the GraphQL `submissionList` path FIRST (the full
 * logged-in history — see fetchAuthedSubmissionsViaGraphQL) and falls back to the REST
 * `/api/submissions/` dump below on any failure, so behaviour is never worse than REST.
 *
 * The REST dump serves the source code inline but reports `has_next=false` before the whole
 * logged-in history is reached (which is the reported truncation bug). It stays here as the
 * safe fallback: `max` is only a per-run budget — the offset reached is returned as
 * `nextOffset` so the next run RESUMES instead of re-walking from the top, and `complete` is
 * set only when LeetCode itself says there is nothing older. Auth failures are reported,
 * never swallowed.
 *
 * Exported (rather than inlined) so the pagination contract is unit-testable against a
 * stubbed fetch — the live full-history path needs a session cookie we can't assume in CI.
 */
export async function fetchAuthedSubmissionsPaged(
  token: string,
  opts: PagedFetchOpts = {},
  fetchImpl: typeof fetch = fetch,
): Promise<SubmissionPage> {
  // ── Primary Tier-3 path: GraphQL submissionList (the FULL logged-in history) ──────────────
  // Try it first; fall back to the REST dump on ANY failure (throw, reported error, or zero
  // rows). This guarantees the change is never worse than before: best case we get the fuller
  // history submissionList exposes, worst case identical behaviour to the REST dump. The path
  // used and its row count are logged so the outcome is visible in the server log.
  try {
    const viaGql = await fetchAuthedSubmissionsViaGraphQL(token, opts, fetchImpl);
    if (!viaGql.error && viaGql.submissions.length > 0) {
      console.log(`[leetcode] history via submissionList (GraphQL): ${viaGql.submissions.length} rows, complete=${viaGql.complete}`);
      return viaGql;
    }
    console.log(`[leetcode] submissionList unavailable (${viaGql.error ? `error: ${viaGql.error}` : 'zero rows'}) — falling back to the REST submissions dump`);
  } catch (e) {
    console.log(`[leetcode] submissionList threw (${e instanceof Error ? e.message : String(e)}) — falling back to the REST submissions dump`);
  }

  const headers = cookieHeaders(token);
  const budget = opts.max && opts.max > 0 ? opts.max : Number.POSITIVE_INFINITY;
  const isKnown = opts.isKnown ?? (() => false);
  const log = opts.log ?? (() => {});
  const out: CanonicalSubmission[] = [];
  const seen = new Set<string>();          // dedupe within the run (offsets shift as new rows land)
  let offset = Math.max(0, Math.floor(opts.startOffset ?? 0));
  let complete = false;
  let error: string | null = null;
  let stalePages = 0;
  let softFails = 0;

  for (let page = 0; page < LC_MAX_PAGES; page++) {
    if (out.length >= budget) {
      log(`[leetcode] per-run budget of ${budget} reached at offset ${offset} — will resume here next run`);
      break;
    }
    let dump: LcDump[] = [];
    let hasNext = false;
    try {
      const res = await fetchImpl(`https://leetcode.com/api/submissions/?offset=${offset}&limit=${LC_PAGE_SIZE}`, { headers });
      if (res.status === 401 || res.status === 403) {
        // A dead cookie must NOT look like "you have 300 submissions" — say so out loud.
        // But distinguish the two cases, because they need different actions from the user:
        // a refusal on the FIRST page means the credential itself is bad, whereas a refusal
        // after pages have already come back means we simply paged too hard and got throttled
        // (LeetCode serves 403, not 429, for this). The latter is transient — back off once,
        // and if it persists, stop and resume from the cursor on the next run.
        const midRun = out.length > 0;
        if (midRun && ++softFails <= LC_MAX_THROTTLE_RETRIES) {
          log(`[leetcode] throttled (HTTP ${res.status}) at offset ${offset} — backing off (${softFails}/${LC_MAX_THROTTLE_RETRIES})`);
          await sleep(Math.min(5000 * softFails, 15000));
          continue;
        }
        error = midRun
          ? `LeetCode throttled the submissions dump (HTTP ${res.status}) after ${out.length} rows — fetched up to offset ${offset}; the next sync resumes from there.`
          : res.status === 401
            ? 'LeetCode session cookie is expired or invalid (HTTP 401) — re-paste LEETCODE_SESSION in Settings.'
            : 'LeetCode refused the submissions dump (HTTP 403 — Cloudflare bot check or an invalid/expired cookie). Re-paste LEETCODE_SESSION in Settings.';
        console.warn(`[leetcode] ${error}`);
        break;
      }
      if (res.status === 429) {
        if (++softFails >= LC_MAX_SOFT_FAILS) { error = 'LeetCode rate-limited the submissions dump (HTTP 429) — try again later.'; console.warn(`[leetcode] ${error}`); break; }
        log(`[leetcode] rate-limited at offset ${offset}, backing off`);
        await sleep(5000);
        continue;
      }
      if (!res.ok) {
        if (++softFails >= LC_MAX_SOFT_FAILS) { error = `LeetCode submissions dump failed with HTTP ${res.status}.`; console.warn(`[leetcode] ${error}`); break; }
        await sleep(1500);
        continue;
      }
      const body = (await res.json()) as { submissions_dump?: LcDump[]; has_next?: boolean };
      dump = body.submissions_dump ?? [];
      hasNext = Boolean(body.has_next);
      softFails = 0;
    } catch (e) {
      if (++softFails >= LC_MAX_SOFT_FAILS) {
        error = `LeetCode submissions dump unreachable — ${e instanceof Error ? e.message : String(e)}`;
        console.warn(`[leetcode] ${error}`);
        break;
      }
      await sleep(1500);
      continue;
    }

    // An empty page with no `has_next` is the natural end of history.
    if (!dump.length) { complete = true; log(`[leetcode] end of history at offset ${offset}`); break; }

    let fresh = 0;
    for (const s of dump) {
      const id = String(s.id);
      if (seen.has(id)) continue;         // same row served twice (offset drift) — count it once
      seen.add(id);
      if (!isKnown(id)) fresh++;
      out.push(toCanonical(s));
    }
    offset += dump.length;
    log(`[leetcode] page ${page + 1}: ${dump.length} rows (${fresh} new) · offset=${offset} · run total=${out.length}`);

    if (!hasNext) { complete = true; log(`[leetcode] reached end of history (has_next=false) at offset ${offset}`); break; }
    // Incremental pass: once several consecutive pages are entirely rows we already hold,
    // everything older is already stored — stop rather than re-walking the whole history.
    if (opts.stopOnKnown && fresh === 0) {
      if (++stalePages >= LC_STALE_PAGES) {
        complete = true;
        log(`[leetcode] ${LC_STALE_PAGES} consecutive pages already stored — history is up to date`);
        break;
      }
    } else {
      stalePages = 0;
    }
    await sleep(LC_PAGE_DELAY_MS);
  }

  // Once complete, the next run should start fresh at the top to pick up NEW submissions.
  console.log(`[leetcode] history via REST submissions dump: ${out.length} rows, complete=${complete}`);
  return { submissions: out, nextOffset: complete ? 0 : offset, complete, error };
}

/** Strip HTML to readable plain text (problem statements come as HTML). */
function htmlToText(html: string): string {
  return html
    .replace(/<(sup)>/g, '^').replace(/<\/sup>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Resolve loose user input (slug, URL, question number, or title) to a titleSlug. */
async function resolveTitleSlug(input: string): Promise<string | null> {
  const s = input.trim();
  const urlMatch = /leetcode\.(?:com|cn)\/problems\/([^/?#]+)/.exec(s);
  if (urlMatch) return urlMatch[1];
  if (/^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) && !/^\d+$/.test(s)) return s; // already a slug
  // A question number ("239") or free-text title — search the problemset.
  const data = await gql<{
    questionList: { data: { questionFrontendId: string; titleSlug: string; title: string }[] } | null;
  }>(
    `query($f:QuestionListFilterInput){
      questionList(categorySlug:"", limit:5, skip:0, filters:$f){
        data{ questionFrontendId titleSlug title }
      }
    }`,
    { f: { searchKeywords: s } },
  );
  const list = data?.questionList?.data ?? [];
  if (!list.length) return null;
  if (/^\d+$/.test(s)) return list.find((q) => q.questionFrontendId === s)?.titleSlug ?? list[0].titleSlug;
  return (
    list.find((q) => q.title.toLowerCase() === s.toLowerCase())?.titleSlug ?? list[0].titleSlug
  );
}

/**
 * LeetCode: with just a handle we get profile + solved counts + contest ratings + the most
 * recent accepted submissions. With a Tier-3 session cookie we page the full submission
 * history INCLUDING source code (used by the AI mentor). See docs/INTEGRATIONS.md.
 */
export const leetcodeAdapter: PlatformAdapter = {
  id: 'leetcode',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    // submitStatsGlobal.acSubmissionNum is public (no cookie) and reports the TRUE
    // all-time solved count — the ["All"] entry. We need this because the public
    // submission list caps at ~20, so counting stored rows alone badly undercounts.
    const data = await gql<{
      matchedUser: {
        profile: { realName: string | null; userAvatar: string | null };
        submitStatsGlobal: { acSubmissionNum: { difficulty: string; count: number }[] } | null;
      } | null;
      userContestRanking: { rating: number } | null;
    }>(
      `query($u:String!){
        matchedUser(username:$u){
          profile{ realName userAvatar }
          submitStatsGlobal{ acSubmissionNum{ difficulty count } }
        }
        userContestRanking(username:$u){ rating }
      }`,
      { u: handle },
      'profile',
    );
    const rating = data?.userContestRanking?.rating != null ? Math.round(data.userContestRanking.rating) : null;
    const acNums = data?.matchedUser?.submitStatsGlobal?.acSubmissionNum ?? [];
    // null means UNKNOWN (the stats call failed), never "zero solved" — the sync coalesces
    // it against the stored value so a transient Cloudflare 403 can't wipe a real count.
    const solvedCount = acNums.find((a) => a.difficulty === 'All')?.count ?? null;
    if (solvedCount == null) console.warn(`[leetcode] profile: no solved count for ${handle} — keeping the previously stored value`);
    return {
      handle,
      displayName: data?.matchedUser?.profile?.realName ?? null,
      rating,
      maxRating: rating,
      rank: null,
      avatar: data?.matchedUser?.profile?.userAvatar ?? null,
      solvedCount,
    };
  },

  async fetchSubmissions(cred: AuthCredential, max = 20): Promise<CanonicalSubmission[]> {
    // Tier-3: with a session cookie we page the authenticated dump — FULL history + code.
    if (cred.token) return (await fetchAuthedSubmissionsPaged(cred.token, { max })).submissions;
    // Public fallback: the ~20 most recent submissions (all verdicts, no code).
    // LeetCode caps this list server-side; the full-history heatmap comes from
    // fetchDailyActivity (userCalendar) instead.
    const limit = Math.min(max, LC_PAGE_SIZE);
    const data = await gql<{
      recentSubmissionList: {
        id: string; title: string; titleSlug: string; timestamp: string; statusDisplay: string; lang: string;
      }[] | null;
    }>(
      `query($u:String!,$n:Int!){
        recentSubmissionList(username:$u, limit:$n){ id title titleSlug timestamp statusDisplay lang }
      }`,
      { u: cred.handle, n: limit },
    );
    let list = data?.recentSubmissionList ?? [];
    if (!list.length) {
      // Some accounts hide non-AC submissions — fall back to accepted-only.
      const ac = await gql<{
        recentAcSubmissionList: { id: string; title: string; titleSlug: string; timestamp: string }[] | null;
      }>(
        `query($u:String!,$n:Int!){
          recentAcSubmissionList(username:$u, limit:$n){ id title titleSlug timestamp }
        }`,
        { u: cred.handle, n: limit },
      );
      list = (ac?.recentAcSubmissionList ?? []).map((s) => ({ ...s, statusDisplay: 'Accepted', lang: '' }));
    }
    return list.map((s) => ({
      platform: 'leetcode',
      platformSubmissionId: String(s.id),
      platformProblemId: s.titleSlug,
      verdict: LC_VERDICT[s.statusDisplay] ?? s.statusDisplay ?? 'OK',
      language: s.lang || null,
      submittedAt: new Date(Number(s.timestamp) * 1000).toISOString(),
      runtimeMs: null, memoryKb: null,
      problem: {
        platform: 'leetcode', platformProblemId: s.titleSlug, name: s.title,
        rating: null, tags: [], url: `https://leetcode.com/problems/${s.titleSlug}/`,
      },
    }));
  },

  /**
   * Resumable paging over the submission history. With a session cookie this walks the
   * authenticated dump to exhaustion across runs; cookie-free it returns the single page of
   * ~20 recent submissions LeetCode is willing to serve — and reports that as `complete`,
   * because 20 really IS the whole of what is fetchable at that tier.
   */
  async fetchSubmissionsPaged(cred: AuthCredential, opts: PagedFetchOpts = {}): Promise<SubmissionPage> {
    if (cred.token) return fetchAuthedSubmissionsPaged(cred.token, opts);
    const submissions = await leetcodeAdapter.fetchSubmissions(cred, LC_PAGE_SIZE);
    (opts.log ?? (() => {}))(`[leetcode] public tier: ${submissions.length} recent submissions (LeetCode serves no more without a session cookie)`);
    return { submissions, nextOffset: 0, complete: true, error: null };
  },

  /**
   * Fetch ONE accepted submission's source code (for the AI mentor). The GraphQL submissionList
   * path that now drives the full history carries NO code, so the code-backfill machinery calls
   * this to fill it in lazily over subsequent passes. Uses the GraphQL `submissionDetails` query
   * with the account's session cookie — the only way to read another endpoint's source. Needs a
   * Tier-3 cookie; returns null (never throws) whenever the code can't be read, which is exactly
   * what the backfill loop expects.
   */
  async fetchSubmissionCode(cred: AuthCredential, ref: SubmissionRef): Promise<string | null> {
    if (!cred.token) return null; // no session cookie → nothing to fetch
    const id = Number(ref.submissionId);
    if (!Number.isFinite(id)) return null;
    try {
      const res = await postCookiedGraphQL(fetch, cookieHeaders(cred.token),
        `query submissionDetails($submissionId:Int!){ submissionDetails(submissionId:$submissionId){ code lang{ name } } }`,
        { submissionId: id });
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: { submissionDetails?: { code?: string | null } | null } };
      const code = body.data?.submissionDetails?.code ?? null;
      return code && code.trim() ? code : null;
    } catch { return null; }
  },

  /**
   * What LeetCode will actually hand over at this tier. Cookie-free that is ~20 recent
   * submissions no matter what we ask for — which is why stored rows can sit far below the
   * solved count without anything being broken. This is the sentence the UI shows.
   */
  submissionFetchLimit(authTier: number, solvedCount: number | null): FetchLimit {
    if (authTier >= 3) return { fetchable: null, capReason: null };
    const solved = solvedCount != null ? `your ${solvedCount} solved count is` : 'your solved count is';
    return {
      fetchable: LC_PAGE_SIZE,
      capReason: `LeetCode only exposes your ${LC_PAGE_SIZE} most recent submissions without a session cookie — ${solved} read from LeetCode's own stats API. Add a LEETCODE_SESSION cookie in Settings to pull the full history.`,
    };
  },

  /**
   * Full per-day submission counts, cookie-free: userCalendar exposes every active
   * year, and each year's submissionCalendar maps epoch-day → count. This is what
   * keeps the heatmap complete even though the public submission list caps at ~20.
   */
  async fetchDailyActivity({ handle }: AuthCredential, opts?: { recentYears?: number }): Promise<ActivityDay[]> {
    const meta = await gql<{ matchedUser: { userCalendar: { activeYears: number[] } } | null }>(
      `query($u:String!){ matchedUser(username:$u){ userCalendar{ activeYears } } }`,
      { u: handle },
    );
    let years = meta?.matchedUser?.userCalendar?.activeYears ?? [];
    // Past years are immutable — routine syncs only re-pull the most recent N (huge speedup).
    if (opts?.recentYears && years.length > opts.recentYears) years = years.slice(-opts.recentYears);
    const byDate = new Map<string, number>();
    for (const year of years) {
      const data = await gql<{ matchedUser: { userCalendar: { submissionCalendar: string } } | null }>(
        `query($u:String!,$y:Int){ matchedUser(username:$u){ userCalendar(year:$y){ submissionCalendar } } }`,
        { u: handle, y: year },
      );
      const raw = data?.matchedUser?.userCalendar?.submissionCalendar;
      if (!raw) continue;
      try {
        for (const [ts, n] of Object.entries(JSON.parse(raw) as Record<string, number>)) {
          const iso = new Date(Number(ts) * 1000).toISOString().slice(0, 10);
          byDate.set(iso, Math.max(byDate.get(iso) ?? 0, Number(n)));
        }
      } catch { /* skip malformed year */ }
      await sleep(300); // polite pacing
    }
    return [...byDate].map(([date, count]) => ({ date, count }));
  },

  /** Real problem metadata (topic tags + statement) so mentor hints never guess. */
  async fetchProblemMeta(problemId: string): Promise<ProblemMeta | null> {
    const slug = await resolveTitleSlug(problemId);
    if (!slug) return null;
    const data = await gql<{
      question: {
        questionFrontendId: string; title: string; titleSlug: string; difficulty: string;
        topicTags: { name: string }[] | null; content: string | null;
      } | null;
    }>(
      `query($s:String!){
        question(titleSlug:$s){ questionFrontendId title titleSlug difficulty topicTags{ name } content }
      }`,
      { s: slug },
    );
    const q = data?.question;
    if (!q) return null;
    return {
      problem: {
        platform: 'leetcode',
        platformProblemId: q.titleSlug,
        name: `${q.questionFrontendId}. ${q.title}`,
        rating: null,
        tags: (q.topicTags ?? []).map((t) => t.name),
        url: `https://leetcode.com/problems/${q.titleSlug}/`,
      },
      difficulty: q.difficulty ?? null,
      statement: q.content ? htmlToText(q.content).slice(0, 1600) : null,
    };
  },

  async fetchRatingHistory({ handle }: AuthCredential): Promise<RatingPoint[]> {
    const data = await gql<{
      userContestRankingHistory: {
        attended: boolean; rating: number; ranking: number;
        contest: { title: string; startTime: number };
      }[] | null;
    }>(
      `query($u:String!){
        userContestRankingHistory(username:$u){
          attended rating ranking contest{ title startTime }
        }
      }`,
      { u: handle },
    );
    const attended = (data?.userContestRankingHistory ?? []).filter((x) => x.attended);
    let prev: number | null = null;
    return attended.map((x) => {
      const newRating = Math.round(x.rating);
      const delta = prev == null ? null : newRating - prev;
      prev = newRating;
      return {
        contestId: x.contest.title.replace(/\s+/g, '-').toLowerCase(),
        contestName: x.contest.title,
        newRating,
        delta,
        rank: x.ranking,
        occurredAt: new Date(x.contest.startTime * 1000).toISOString(),
      };
    });
  },

  async fetchUpcomingContests(): Promise<UpcomingContest[]> {
    const data = await gql<{
      upcomingContests: { title: string; titleSlug: string; startTime: number; duration: number }[] | null;
    }>(`query{ upcomingContests{ title titleSlug startTime duration } }`, {});
    const list = data?.upcomingContests ?? [];
    return list.map((c) => ({
      platform: 'leetcode',
      contestId: c.titleSlug,
      name: c.title,
      url: `https://leetcode.com/contest/${c.titleSlug}`,
      startsAt: new Date(c.startTime * 1000).toISOString(),
      durationMin: Math.round(c.duration / 60),
      phase: 'BEFORE',
    }));
  },
};
