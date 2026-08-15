/**
 * Daily plan generator — composes the existing engines (weaknesses, suggestions, SRS
 * revisions, coverage, resources, practice) into one actionable "today" track:
 *   Focus → a weak/untouched topic to attack today
 *   Solve → weakness-driven problem picks (unsolved, difficulty-matched)
 *   Revise → SRS items due (spaced repetition)
 *   Read  → an article/lesson for the focus topic
 *   Drill → a quick practice set
 * Recomputed on each request (cheap); no persistence needed.
 */
import { query } from '../db.js';
import { upsert } from '../dialect.js';
import {
  getSuggestions, getRevisions, computeWeaknesses, splitItemId,
  eligiblePlatforms, rotateByDay, allocateByWeight, type SourceStatus,
} from './mentor.js';
import { getCoverage } from './topics.js';
import { getResources, getPracticeSet } from '../practice/service.js';
import { getTracks } from '../learn/service.js';
import { getSkillPlanItems } from '../learn/skillmap.js';
import { getOverview } from '../tracker/queries.js';
import { activeWeekTopicSlugs } from './roadmap.js';
import { getDecayHighlights } from './decay.js';
import { problemKey } from './problemsets.js';

// ── Stable, content-derived item keys ────────────────────────────────────────
/**
 * A plan item's identity. NEVER an array index: the client used to tick items in
 * localStorage under `praxis_plan_<date>_solve0`, so "slot 0" was the whole identity and a
 * tick silently jumped to a different problem the moment the list re-ordered (which it does
 * on every regeneration). These keys are derived from the item's CONTENT, so a tick means
 * "I did THIS problem" and survives re-ordering, regeneration and history.
 */
export const planKey = {
  // Normalized, so a tick on `1847/B` and a tick on `1847B` are the same tick (and the same
  // identity the solved-set check uses). A no-op for ids that already arrive canonical.
  solve: (platform: string, id: string) => `solve:${problemKey(platform, id)}`,
  revise: (itemId: string) => `revise:${itemId}`,
  read: (resourceId: number | string) => `read:${resourceId}`,
  drill: (domain: string, difficulty: string) => `drill:${domain}:${difficulty}`,
};

export const PLAN_DATE_RE = /^\d{4}-\d\d-\d\d$/;
const today = () => new Date().toISOString().slice(0, 10);
const normDate = (d?: string) => (d && PLAN_DATE_RE.test(d) ? d : today());

// ── Server-side plan progress (replaces browser localStorage) ────────────────
/** Explicit ticks for one day: itemKey → done. */
export async function getPlanProgress(userId: number, dateRaw?: string): Promise<Record<string, boolean>> {
  const date = normDate(dateRaw);
  const r = await query<{ item_key: string; done: boolean }>(
    'select item_key, done from plan_progress where user_id=$1 and date=$2', [userId, date],
  ).catch(() => ({ rows: [] as any[] }));
  const out: Record<string, boolean> = {};
  for (const row of r.rows) out[row.item_key] = Boolean(row.done);
  return out;
}

/**
 * Was a slate ever pinned for this day — i.e. did the user open the plan on it?
 * `null` means the LOOKUP failed, which must never be read as "no".
 */
async function slateExists(userId: number, date: string): Promise<boolean | null> {
  try {
    const r = await query<{ one: number }>(
      `select 1 as one from plans where user_id=$1 and kind='day' and period=$2 limit 1`, [userId, date],
    );
    return r.rows.length > 0;
  } catch (e) {
    console.warn(`[plan] could not check whether ${date} has a pinned slate: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * Tick / untick one item. Upsert so re-ticking is idempotent.
 *
 * Guarded by the same rule the slate paths keep: a day either happened and was planned, or it
 * did not. Without this, a tick was accepted for ANY date — a future day, or a past day the
 * rest of the app correctly reports as unplanned — and the 200 said it had been recorded
 * against that day, leaving a progress row as the only trace of a day that never existed.
 */
export async function setPlanProgress(userId: number, dateRaw: string, itemKey: string, done: boolean) {
  // A malformed date used to be rewritten to TODAY by normDate and answered with a 200, so a
  // bad client stamped its tick on the wrong day and was told it had worked.
  if (dateRaw && !PLAN_DATE_RE.test(String(dateRaw))) {
    throw Object.assign(new Error('date must be YYYY-MM-DD'), { statusCode: 400 });
  }
  const date = normDate(dateRaw);
  const now = today();
  if (date > now) {
    throw Object.assign(new Error(`Cannot record progress for ${date} — that day has not happened yet.`), { statusCode: 400 });
  }
  // Past day, and no slate was ever pinned for it: there was no plan to do. An unknown result
  // (the lookup itself failed) is NOT a rejection — the insert below is the source of truth.
  if (date < now && (await slateExists(userId, date)) === false) {
    throw Object.assign(
      new Error(`No plan was recorded on ${date}, so there is nothing there to tick. Only days you opened the plan on carry a slate.`),
      { statusCode: 409 },
    );
  }
  const key = String(itemKey).slice(0, 191);
  await query(
    `insert into plan_progress (user_id, date, item_key, done, done_at)
     values ($1,$2,$3,$4,${done ? 'now()' : 'null'})
     ${upsert('user_id, date, item_key',
      `done=excluded.done, done_at=${done ? 'now()' : 'null'}`,
      `done=values(done), done_at=${done ? 'now()' : 'null'}`)}`,
    [userId, date, key, done],
  );
  return { date, itemKey: key, done };
}

/**
 * Every problem the user has ever got an AC on → the LAST time they did.
 *
 * Two different questions are answered from this one index, and conflating them was the bug:
 *   • "did they solve this ON or AFTER the plan date?" → auto-complete the item (observed truth,
 *     no tick needed — ticks are for what the app cannot observe, like reading or drilling).
 *   • "did they solve this BEFORE the plan date?" → the item was never legitimate work and must
 *     leave the slate. The old query only fetched submissions from `date` onwards, so anything
 *     solved earlier was invisible here AND already pinned into the slate: silently re-offered.
 *
 * Keys are normalized via problemKey(), so `1847/B` in submissions matches `1847B` from the
 * Codeforces catalogue.
 */
async function acceptedIndex(userId: number): Promise<Map<string, number>> {
  const r = await query<{ platform: string; pid: string; last_ok: any }>(
    `select platform, platform_problem_id as pid, max(submitted_at) as last_ok
       from submissions
      where user_id=$1 and verdict='OK' and platform_problem_id is not null
      group by platform, platform_problem_id`, [userId],
  ).catch(() => ({ rows: [] as any[] }));
  const m = new Map<string, number>();
  for (const x of r.rows) m.set(problemKey(x.platform, x.pid), new Date(x.last_ok).getTime());
  return m;
}

/**
 * The day's SOLVE/READ slate, persisted so item keys are stable for that date.
 *
 * Without this the plan is rebuilt from live suggestions on every request, and
 * getSuggestions excludes already-solved problems — so the instant a user solved a
 * suggested problem it dropped out of the list entirely and could never be shown as done.
 * Pinning the slate for the day is what lets auto-completion actually be visible, and what
 * makes a tick from this morning still refer to the same problem this evening.
 */
const SLATE_SOLVE = 6; // how many solve items a day's slate carries
/** Questions in a drill set. Constant, but pinned with the day so history reads back exact. */
const DRILL_COUNT = 8;

/**
 * What the day was planned AROUND, stored with the slate.
 *
 * The focus and the drill are derived from the CURRENT week and the CURRENT weakness model
 * (activeWeekTopicSlugs is documented "always the current period"), so they can only ever
 * describe today. Recording them with the day is what lets a past day show the focus it
 * actually had instead of borrowing this week's theme, and what keeps the drill's tick key
 * (`drill:<domain>:<difficulty>`) matching the one that day's page issued.
 */
type SlateMeta = { focus: any | null; drill: any | null };

async function persistSlate(
  userId: number, date: string,
  slate: { solve: any[]; read: any[]; mixKey?: string; focus?: any; drill?: any },
) {
  // A past date is a historical record — never invent a slate for a day that has gone.
  if (date !== today()) return;
  await query(
    `insert into plans (user_id, kind, period, payload, updated_at) values ($1,'day',$2,$3,now())
     ${upsert('user_id, kind, period', 'payload=excluded.payload, updated_at=now()', 'payload=values(payload), updated_at=now()')}`,
    [userId, date, JSON.stringify(slate)],
  ).catch(() => { /* persistence is an optimization, never fail the plan on it */ });
}

type Slate = { solve: any[]; read: any[]; sources?: SourceStatus[] };

/**
 * Fingerprint of everything that decides HOW the slate is shared out: the mode,
 * each eligible platform's weight, and which platforms are connected at all.
 *
 * The pin exists to keep a day's list stable, but "stable" must not mean "deaf".
 * Changing the platform mix in Settings, or connecting a new site, has to take
 * effect now — a user who sets equal weighting and still sees five Codeforces
 * problems concludes the setting is broken, and they would be right to. A day
 * pinned under the old mix is rebuilt rather than topped up, because the whole
 * distribution is wrong, not just a slot or two.
 */
const mixFingerprint = (shares: { platform: string; weight: number }[], mode: string) =>
  `${mode}|${[...shares].sort((a, b) => a.platform.localeCompare(b.platform))
    .map((s) => `${s.platform}:${s.weight}`).join(',')}`;

async function pinnedSlate(
  userId: number,
  date: string,
  /** True when a pinned item was already solved BEFORE this date — i.e. stale, not real work. */
  isStale: (item: any) => boolean,
  build: () => Promise<Slate>,
  /** How the slots are currently shared out; a change re-balances the pin. */
  mixKey: string,
  /** Most items the CURRENT mix entitles each platform to. Absent platform → 0, i.e. excluded. */
  entitlement: Map<string, number>,
  /** Today's focus/drill, pinned WITH the day so history can read back what it was planned around. */
  meta: SlateMeta,
) {
  const isToday = date === today();
  const sel = await query<{ payload: any }>(
    `select payload from plans where user_id=$1 and kind='day' and period=$2`, [userId, date],
  ).catch((e) => {
    console.warn(`[plan] could not read the pinned slate for ${date}: ${e instanceof Error ? e.message : String(e)}`);
    return { rows: [] as any[] };
  });
  /** The row exists but cannot be used. NOT the same as "the day was never planned". */
  let unreadable = false;
  if (sel.rows.length) {
    try {
      const p = typeof sel.rows[0].payload === 'string' ? JSON.parse(sel.rows[0].payload) : sel.rows[0].payload;
      if (p && Array.isArray(p.solve)) {
        const read = Array.isArray(p.read) ? p.read : [];
        // What this day was planned around, as recorded THEN. Absent on slates pinned before
        // the plan started storing it — null, not today's, because we do not know.
        const was: SlateMeta = { focus: p.focus ?? null, drill: p.drill ?? null };
        const kept = p.solve.filter((it: any) => !isStale(it));
        const stale = kept.length !== p.solve.length;

        // A day that has GONE is a record, not a recommendation. Serve exactly what was pinned:
        // re-balancing it against today's Settings, or topping it up from today's suggestions,
        // edits history — and persistSlate rightly refuses to write a past day, so the "healed"
        // list could not even be saved and every visit would produce a different past.
        if (!isToday) {
          return { solve: kept, read, ...was, pinned: true, healed: false, sources: [] as SourceStatus[] };
        }
        // The mix changed under this pin (a new weighting, a platform connected or zeroed).
        // Re-balance rather than rebuild: drop only what the NEW mix cannot justify — items
        // from an excluded platform, and any overflow beyond a platform's fresh entitlement —
        // and let the top-up below refill from the new distribution.
        //
        // A wholesale rebuild would satisfy the new weighting but silently delete problems the
        // user may already have started or ticked this morning, which is the same disrespect in
        // the other direction. A missing fingerprint counts as changed: that slate predates the
        // mix logic, so nothing certifies it reflects the current weighting.
        let rebalanced = false;
        if (p.mixKey !== mixKey) {
          const perPlatform = new Map<string, number>();
          const within: any[] = [];
          // Forward pass: the EARLIEST items of each platform are the ones the user has
          // actually looked at today, so they are the ones worth keeping.
          for (const it of kept) {
            const plat = String(it?.platform ?? '');
            const n = (perPlatform.get(plat) ?? 0) + 1;
            perPlatform.set(plat, n);
            if (n <= (entitlement.get(plat) ?? 0)) within.push(it); else rebalanced = true;
          }
          kept.length = 0; kept.push(...within);
        }
        // A SHORT slate is the fingerprint of a degraded build: a healthy day fills all
        // SLATE_SOLVE slots, so anything less means sources were down when this slate was
        // pinned. Left alone, one bad minute at 6am froze a single-platform list for the whole
        // day — exactly the "why is everything Codeforces" experience — because the pin was
        // never revisited once the other sources came back. Re-check and top up.
        const short = kept.length < SLATE_SOLVE;
        if (!stale && !short && !rebalanced && p.mixKey === mixKey) {
          // Today's slate is good, but if it predates focus/drill pinning it carries no record
          // of what the day was planned around. Stamp that on now, while "now" is still this
          // day — tomorrow it is unknowable. Same items, same mix: only the metadata is added.
          if (!was.focus && !was.drill && (meta.focus || meta.drill)) {
            await persistSlate(userId, date, { solve: kept, read, mixKey, focus: meta.focus, drill: meta.drill });
            return { solve: kept, read, ...meta, pinned: true, healed: false, sources: [] as SourceStatus[] };
          }
          return { solve: kept, read, ...was, pinned: true, healed: false, sources: [] as SourceStatus[] };
        }

        // SELF-HEALING. A pin is meant to keep the day's slate STABLE, not to freeze a stale
        // or degraded recommendation forever. Everything the user has not solved stays put (so
        // their ticks and this morning's list still line up), and the gap is topped up from
        // live suggestions, which exclude solved problems by construction.
        const seen = new Set(kept.map((it: any) => problemKey(it.platform, it.id)));
        const fresh = await build().catch(() => ({ solve: [] as any[], read: [] as any[], sources: [] as SourceStatus[] }));
        for (const c of fresh.solve) {
          if (kept.length >= SLATE_SOLVE) break;
          const k = problemKey(c.platform, c.id);
          if (seen.has(k) || isStale(c)) continue;
          seen.add(k); kept.push(c);
        }
        const healed = {
          solve: kept, read: read.length ? read : fresh.read, mixKey,
          focus: was.focus ?? meta.focus, drill: was.drill ?? meta.drill,
        };
        await persistSlate(userId, date, healed);
        return { ...healed, pinned: true, healed: true, sources: fresh.sources ?? [] };
      }
      unreadable = true;
      console.warn(`[plan] pinned slate for ${date} has no solve list — treating it as unusable.`);
    } catch (e) {
      // Was: a bare `catch {}`. For TODAY that only meant a rebuild, but for a past date it now
      // decides between "no plan was recorded" and "the record is broken", and those must not
      // look the same to anyone reading the logs.
      unreadable = true;
      console.warn(`[plan] pinned slate for ${date} could not be parsed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // A day that has gone and left no row was never planned. persistSlate already refuses to
  // WRITE a slate for a past date, but nothing stopped us from BUILDING one on read — so a
  // past day rendered six problems generated from today's weaknesses under the heading
  // "what you actually did", re-invented on every visit. History has to be allowed to be
  // empty. (Ticks, revisions and real solves are read elsewhere and are untouched by this.)
  if (!isToday) {
    return {
      solve: [], read: [], focus: null, drill: null,
      pinned: false, healed: false, recorded: false, unreadable, sources: [] as SourceStatus[],
    };
  }
  const built = await build();
  // Defence in depth: the builder already excludes solved problems, but the slate about to be
  // pinned for a whole day is the last place to take that on trust.
  const fresh = {
    solve: built.solve.filter((it: any) => !isStale(it)), read: built.read, mixKey,
    focus: meta.focus, drill: meta.drill,
  };
  await persistSlate(userId, date, fresh);
  return { ...fresh, pinned: false, healed: false, sources: built.sources ?? [] };
}

async function pickReading(focusLabel: string | null) {
  const res: any[] = await getResources({ domain: 'dsa' });
  const readable = res.filter((r) => ['article', 'text', 'video', 'docs', 'course', 'book'].includes(r.kind));
  const kw = (focusLabel || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
  const match = (r: any) => kw.some((w) => `${r.topic} ${r.title} ${r.note || ''}`.toLowerCase().includes(w));
  const ordered = [...readable.filter(match), ...readable];
  const seen = new Set<number>(); const out: any[] = [];
  for (const r of ordered) {
    if (seen.has(r.id)) continue; seen.add(r.id);
    out.push({ id: r.id, title: r.title, url: r.url, kind: r.kind, topic: r.topic, isText: !r.url && !!r.body });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * How many problems the plan asks EACH platform for.
 *
 * A full slate's worth per platform, not a per-platform share of the slate. That is what lets
 * the mix degrade gracefully: when three sources are down the surviving one can still fill the
 * day rather than handing back a stub, and when all four are up the allocator takes only the
 * first item or two from each.
 */
const PER_PLATFORM = SLATE_SOLVE;

export async function getDailyPlan(userId: number, dateRaw?: string) {
  const date = normDate(dateRaw);
  const isToday = date === today();
  const { shares, mode: suggestMode, excluded, ignoredWeights } = await eligiblePlatforms(userId);
  // Whose turn it is to lead today's list. Rotating here — before the allocator runs — is what
  // makes an equal split equal OVER TIME as well as within a single day.
  const order = rotateByDay(shares, date);
  const platforms = shares.map((s) => s.platform);
  // Kept only as a display label for legacy clients. It must never decide what the plan holds;
  // it used to be `platforms[0] || 'codeforces'`, i.e. an invented preference.
  const primary = order[0]?.platform ?? null;

  /** Why the decay signal is missing, when it is. Reported, not swallowed. */
  let decayError: string | null = null;
  const [overview, coverage, weak, revisions, tracks, decay, progress, accepted, skills] = await Promise.all([
    getOverview(userId), getCoverage(userId), computeWeaknesses(userId), getRevisions(userId, 12), getTracks(),
    // A failure here must not take the plan down, but it must not read as "nothing is decaying"
    // in silence either: an empty list is a claim about the user, and a broken query is not.
    getDecayHighlights(userId, 3).catch((e) => {
      const error = e instanceof Error ? e.message : String(e);
      console.warn(`[plan] decay highlights failed, revise reasons will be missing: ${error}`);
      decayError = error;
      return [];
    }),
    getPlanProgress(userId, date),
    acceptedIndex(userId),
    // Skill-roadmap lessons for the day (focused domains). Failure degrades this ONE section.
    getSkillPlanItems(userId, date, isToday).catch((e) => {
      console.warn(`[plan] skill items failed: ${e instanceof Error ? e.message : String(e)}`);
      return { focused: [] as string[], items: [] as any[] };
    }),
  ]);

  // Split the accepted history around the plan date: solved ON that day → the user did it as
  // part of this day's work (show it done); solved BEFORE it → it was never work at all.
  //
  // The window is CLOSED at the end of a past day. It used to be open-ended ("solved on or
  // after"), so a problem solved last night ticked itself on every earlier day that had
  // offered it, and a past page filled with green for work done days later. Today's window
  // stays open-ended, so a solve landing seconds from now still counts and a platform clock
  // running slightly fast cannot un-tick it.
  const dayStart = new Date(`${date}T00:00:00.000Z`).getTime();
  const dayEnd = isToday ? Infinity : dayStart + 24 * 3600_000;
  const solvedOnDate = (key: string) => {
    const at = accepted.get(key);
    return at !== undefined && at >= dayStart && at < dayEnd;
  };
  const solvedBefore = (key: string) => {
    const at = accepted.get(key);
    return at !== undefined && at < dayStart;
  };
  // Suggestions always carry their own platform; substituting a default here would test the
  // wrong problem's history.
  const staleSolve = (item: any) => solvedBefore(problemKey(String(item?.platform ?? ''), item?.id));

  // Derive today's focus from the ACTIVE WEEK of the roadmap: prefer the weakest topic that
  // the current week is themed around, so the daily track ladders up to the monthly plan.
  //
  // Everything here describes NOW: activeWeekTopicSlugs is always the CURRENT period and the
  // weakness model is the current one. Asked about a past date it answered anyway, which is how
  // a day in June came to be captioned with this week's theme. It is computed for today, pinned
  // with today's slate, and read back from the pin for any other date.
  const weekSlugs = new Set(isToday ? await activeWeekTopicSlugs(userId).catch(() => []) : []);
  const focusW = (weekSlugs.size ? weak.find((w) => weekSlugs.has(w.tag)) : null) || weak[0] || null;
  const derivedFromWeek = !!(weekSlugs.size && focusW && weekSlugs.has(focusW.tag));
  const liveFocus = focusW ? {
    slug: focusW.tag, label: focusW.label, why: focusW.why,
    untouched: focusW.attempted === 0,
    derivedFromWeek,
    also: weak.slice(1, 4).map((w) => ({ slug: w.tag, label: w.label, untouched: w.attempted === 0 })),
  } : null;
  // The drill follows from the focus ("easier when the focus topic is shaky"), so it is decided
  // here and pinned with the focus. Its difficulty is part of its tick key, so a past day that
  // shows a difficulty it never set would silently fail to light up that day's real tick.
  const liveDrill = {
    domain: 'dsa',
    count: DRILL_COUNT,
    difficulty: !focusW || focusW.score >= 0.6 ? 'beginner' : 'intermediate',
    planned: true,
  };

  // Solve + Read are PINNED for the date, so their keys (and therefore the user's ticks and
  // auto-completion) stay attached to the same items all day.
  const mixKey = mixFingerprint(shares, suggestMode);
  // Most slots each platform may hold under the CURRENT mix. Rounded up, so an even 3-way split
  // of 6 slots entitles each platform to 2 and nobody is trimmed for a rounding artefact; a
  // platform absent from `shares` gets 0, i.e. the user excluded it and its pinned items go.
  const totalW = shares.reduce((a, s) => a + s.weight, 0) || 1;
  const entitlement = new Map(shares.map((s) => [s.platform, Math.ceil((s.weight / totalW) * SLATE_SOLVE)]));
  const slate = await pinnedSlate(userId, date, staleSolve, async () => {
    // Solve: weakness-driven suggestions from EVERY eligible platform (cf+LC, LC+GFG, …),
    // interleaved so the list reflects the user's actual platform mix, not just one.
    //
    // Each platform is asked for a FULL slate's worth rather than a per-platform share, so the
    // mix degrades gracefully: when three sources are down the surviving one can still fill the
    // day instead of handing back a stub, and when all four are up the round-robin takes only
    // the first item or two from each. Failures are collected, never swallowed — `.catch(() =>
    // [])` here is what turned an outage into a silent Codeforces monoculture.
    const perPlat = await Promise.all(order.map(async ({ platform: p, weight }) => {
      try {
        const s = await getSuggestions(userId, p, PER_PLATFORM);
        return { platform: p, weight, list: (s.suggestions || []) as any[], sources: ((s as any).sources ?? []) as SourceStatus[] };
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        console.warn(`[plan] suggestions for "${p}" threw: ${error}`);
        return { platform: p, weight, list: [] as any[], sources: [{ platform: p, ok: false, count: 0, ms: 0, error }] as SourceStatus[] };
      }
    }));
    // Share the slots by weight (all weights equal unless the user chose 'weighted'), skipping
    // platforms that came back empty so their share is redistributed rather than lost.
    const { picked } = allocateByWeight(perPlat, SLATE_SOLVE);
    return {
      solve: picked,
      // Read: an article/lesson for today's focus topic.
      read: await pickReading(liveFocus?.label ?? null),
      sources: perPlat.flatMap((r) => r.sources),
    };
  }, mixKey, entitlement, { focus: liveFocus, drill: liveDrill });

  /**
   * What THIS date was planned around. Today's is live; any other date's is whatever was pinned
   * with its slate — never today's, because a past day cannot have been planned around a week
   * that had not started. `null` on days pinned before the plan recorded it: unknown, not guessed.
   */
  const recorded = (slate as any).recorded !== false;
  const focus = isToday ? liveFocus : ((slate as any).focus ?? null);

  /** Attach the stable key plus its done-state (explicit tick OR observed evidence). */
  const withState = <T extends object>(item: T, key: string, auto = false) => ({
    ...item, key,
    done: auto || progress[key] === true,
    // `auto` tells the UI this is server-observed truth, so it can render it as
    // "you already did this" rather than an ordinary checkbox the user may untick.
    autoDone: auto,
  });

  const solve = (slate.solve as any[]).map((p) => {
    const plat = String(p.platform ?? '');
    return withState(p, planKey.solve(plat, p.id), solvedOnDate(problemKey(plat, p.id)));
  });

  // Revise: SRS items due through the end of tomorrow. A rolling `now + 24h` cutoff silently
  // hid a full queue: seeds land at now+2d, so an item due tomorrow evening fell outside a
  // window measured from this afternoon, and the card rendered "nothing to revise" while
  // getRevisions() had eight items. Anchor to the day boundary instead of the clock.
  const now = Date.now();
  const reviseCutoff = new Date(date + 'T00:00:00Z').getTime() + 2 * 86_400_000;
  const revise = (revisions || [])
    .filter((r: any) => new Date(r.dueAt).getTime() <= reviseCutoff)
    .slice(0, 5)
    .map((r: any) => {
      const { platform, pid } = splitItemId(String(r.itemId));
      return withState(r, planKey.revise(r.itemId), solvedOnDate(problemKey(platform, pid)));
    });

  const read = (slate.read as any[]).map((r) => withState(r, planKey.read(r.id)));
  const dsaTrack = (tracks as any[]).find((t) => t.domain === 'dsa');

  // Drill: a short practice set, easier when the focus topic is shaky/untouched.
  //
  // Today's is the live one. A past day gets the one pinned with its slate; failing that (slates
  // pinned before the drill was recorded) the day's own ticks are the evidence — a stored
  // `drill:<domain>:<difficulty>` key is proof of what that page issued, and reusing it is what
  // makes the tick light up instead of orphaning it under a key today happens to prefer. A day
  // that was never planned gets no drill at all rather than today's.
  const tickedDrill = Object.keys(progress).find((k) => k.startsWith('drill:'));
  const drill: { domain: string; count: number; difficulty: string; planned: boolean } | null = (() => {
    if (!recorded) return null;
    if (isToday) return liveDrill;
    const pinned = (slate as any).drill;
    if (pinned && pinned.domain && pinned.difficulty) {
      return { domain: String(pinned.domain), count: Number(pinned.count) || DRILL_COUNT, difficulty: String(pinned.difficulty), planned: true };
    }
    const parts = tickedDrill ? tickedDrill.split(':') : [];
    if (parts.length >= 3) return { domain: parts[1], count: DRILL_COUNT, difficulty: parts.slice(2).join(':'), planned: false };
    // Nothing recorded the drill for this day. Shape kept so the surface still renders, but
    // `planned:false` says the difficulty is this app's default, not that day's decision.
    return { ...liveDrill, planned: false };
  })();
  // A tiny sample so the UI can preview without a second round-trip.
  const drillSample = drill
    ? await getPracticeSet({ domain: drill.domain, difficulty: drill.difficulty, n: 5 }).catch(() => [])
    : [];
  const drillKey = drill ? planKey.drill(drill.domain, drill.difficulty) : null;

  // Unfinished business: problems you ATTEMPTED but never got accepted. The user
  // asked for these to be visible as weaknesses — they're not "revisions" (you
  // can't revise what you never solved), but they're the clearest signal of what
  // to go finish. Once one is solved after a struggle it becomes a 'hard_won'
  // revision (see computeAuthenticity). At least 2 attempts, worst first.
  const unfinished = (await query<{ platform: string; pid: string; attempts: number; name: string | null; url: string | null; rating: number | null; last_at: string }>(
    `select s.platform, s.platform_problem_id as pid, count(*) as attempts,
            p.name, p.url, p.rating, max(s.submitted_at) as last_at
       from submissions s
       join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
      where s.user_id=$1
      group by s.platform, s.platform_problem_id, p.name, p.url, p.rating
     having max(case when s.verdict='OK' then 1 else 0 end)=0 and count(*) >= 2
      order by count(*) desc, max(s.submitted_at) desc
      limit 6`,
    [userId],
  ).catch(() => ({ rows: [] as any[] }))).rows.map((r) => ({
    platform: r.platform, id: r.pid, name: r.name || r.pid, url: r.url,
    rating: r.rating, attempts: Number(r.attempts), lastAt: r.last_at,
  }));

  // Topics quietly slipping — the plan's own reason to revise today, not just "SRS says so".
  const decayTop = decay.slice(0, 3).map((t) => ({
    slug: t.slug, label: t.label, verdict: t.verdict,
    daysSinceLastSolve: t.daysSinceLastSolve, decayScore: t.decayScore, why: t.why,
  }));
  // Sentences the Revise card shows above the item list. `revise` stays a plain ARRAY (an
  // added property on it would be dropped by JSON.stringify), so these live alongside it.
  const reviseReasons = decayTop
    .filter((t) => t.verdict !== 'fresh')
    .map((t) => `You have not touched ${t.label} recently and it is slipping — revise now (${t.why}).`);

  // ── Platform-mix report (additive) ─────────────────────────────────────────
  // What the user is entitled to know: which sources were asked, which answered, and what the
  // list they are looking at is actually made of. Without this a one-platform plan is
  // indistinguishable from a deliberate one-platform recommendation.
  const sources = (slate.sources ?? []) as SourceStatus[];
  const mixCounts = new Map<string, number>(platforms.map((p) => [p, 0]));
  for (const s of solve) if (s.platform) mixCounts.set(s.platform, (mixCounts.get(s.platform) ?? 0) + 1);
  const weightOf = new Map(shares.map((s) => [s.platform, s.weight]));
  const totalWeight = shares.reduce((a, s) => a + s.weight, 0) || 1;
  const platformMix = [...mixCounts.entries()]
    .map(([platform, count]) => ({
      platform,
      count,
      weight: weightOf.get(platform) ?? 0,
      /** Slots this platform was entitled to, so a shortfall is checkable rather than felt. */
      expected: Math.round(((weightOf.get(platform) ?? 0) / totalWeight) * SLATE_SOLVE * 10) / 10,
    }))
    .sort((a, b) => b.count - a.count || a.platform.localeCompare(b.platform));
  const failed = sources.filter((s) => !s.ok);
  // Asked for, reachable, but contributed nothing to the list: its share went to the others.
  // Only meaningful when the platforms were actually ASKED. A pinned day (and any past day) is
  // served without refetching, so every count is 0 there — reporting that as "answered but had
  // nothing for you" invented an explanation for a list that was never requested.
  const starved = sources.length
    ? platformMix.filter((m) => m.count === 0 && !failed.some((f) => f.platform === m.platform))
    : [];

  const mixNotes: string[] = [];
  if (!platforms.length) {
    mixNotes.push(excluded.length
      ? `Every connected platform (${excluded.join(', ')}) is set to weight 0 in Settings, so there is nothing to draw from.`
      : 'No coding platform is connected yet — connect one to get a daily solve list.');
  }
  if (failed.length) {
    mixNotes.push(
      `${failed.length} of ${sources.length} problem sources could not be reached (${failed
        .map((s) => `${s.platform}: ${s.error}`).join('; ')}). Their slots were redistributed to the platforms that answered — today's list is narrower because of that, not by choice.`,
    );
  }
  if (starved.length) {
    mixNotes.push(`${starved.map((s) => s.platform).join(', ')} answered but had no unsolved problems matching your level and weak areas, so ${starved.length === 1 ? 'its share was' : 'their shares were'} redistributed.`);
  }
  if (suggestMode === 'weighted') {
    mixNotes.push(`Weighted mode: slots are shared as ${shares.map((s) => `${s.platform}×${s.weight}`).join(', ')}.`);
  }
  if (excluded.length && platforms.length) {
    mixNotes.push(`Excluded by your Settings weights (weight 0): ${excluded.join(', ')}.`);
  }
  if (ignoredWeights.length) {
    mixNotes.push(`Ignored weight(s) for platform(s) you have not connected: ${ignoredWeights.join(', ')}.`);
  }
  // A broken decay query is not the same as a user with nothing slipping, and the Revise card
  // draws its reasons from it — say which one this is.
  if (decayError) {
    mixNotes.push(`Topic decay could not be computed just now (${decayError}), so the "why revise this" reasons are missing from this plan — they are not a claim that nothing is slipping.`);
  }
  if ((slate as any).unreadable) {
    mixNotes.push(`A plan was recorded for ${date} but its stored slate could not be read, so this day is shown empty. The ticks and solves below are still that day's own.`);
  }

  return {
    date,
    isToday,
    streak: overview.currentStreak,
    longestStreak: overview.longestStreak,
    coverage: coverage.summary,
    primary,
    platforms,
    // NEW, additive: per-source health + what the Solve list is actually composed of.
    // `sources` is empty when the slate was served from the day's pin without refetching.
    sources,
    platformMix,
    /** 'equal' (default) or 'weighted', straight from Settings. */
    suggestMode,
    mixNotes,
    /**
     * False only for a past date that never had a slate pinned — i.e. the user did not open
     * Praxis that day. The lists are then genuinely empty rather than merely unfilled, and the
     * client says so instead of showing today's suggestions as that day's history.
     */
    recorded,
    /** True when at least one source failed — the plan is thinner than it should be. */
    degraded: failed.length > 0,
    /** Which platform led today's rotation (each takes the lead in turn, day by day). */
    leadPlatform: primary,
    focus,
    /**
     * Skill-roadmap lessons for this day. Today: each focused domain's completed-today lessons
     * plus the next ones up to its pace. Past days: the lessons actually completed that day.
     * Lesson completion is its own observed record (the Learn page's "mark complete"), so these
     * carry no tick keys — `done` here is server-observed truth.
     */
    skills,
    solve,
    revise,
    reviseReasons,
    decay: decayTop,
    unfinished,
    read,
    learnTrack: dsaTrack ? { slug: dsaTrack.slug, title: dsaTrack.title } : null,
    /** Null only for a day that was never planned — there was no drill to do, so none is shown. */
    drill: drill && drillKey
      ? { ...drill, sample: (drillSample as any[]).length, key: drillKey, done: progress[drillKey] === true }
      : null,
    progress: {
      date,
      ticks: progress,
      // The drill is the fourth part of the daily rep ("solve · revise · read · drill"), so it
      // counts like the other three. It used to be tickable but uncounted: the client could
      // POST its key and the server stored it, yet the total ignored it — so a day could read
      // 100% with the drill outstanding. It counts exactly when it is shown (`drill !== null`),
      // which is the same rule the plan view applies, so the two agree on the denominator.
      done: [...solve, ...revise, ...read].filter((i: any) => i.done).length
        + (drillKey && progress[drillKey] === true ? 1 : 0),
      total: solve.length + revise.length + read.length + (drillKey ? 1 : 0),
    },
    generatedAt: new Date().toISOString(),
  };
}
