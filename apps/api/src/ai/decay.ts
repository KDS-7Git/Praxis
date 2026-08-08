/**
 * Topic DECAY — the "what am I quietly losing?" signal.
 *
 * Every other scorer in this codebase is cumulative: mastery.score, coverage status and the
 * weakness model all treat a topic solved two years ago exactly like one solved yesterday.
 * That is wrong for recall — skill fades. This module is the one place that knows WHEN the
 * user last touched each topic, derived from the only per-topic-per-DATE data that exists:
 *   submissions (submitted_at) → problems (platform, platform_problem_id) → problems.tags
 * with raw platform tags folded into the canonical space by canonicalTag().
 *
 * It has NO dependency on mentor.ts (which imports it) so the import graph stays acyclic.
 *
 * Caveat inherited from the data: LeetCode/AtCoder problems frequently land with tags=[]
 * (see migration 009), so a topic can look untouched simply because the tag backfill has
 * not reached those problems. Callers treat "unknown" as neutral, never as evidence.
 */
import { query } from '../db.js';
import { D } from '../dialect.js';
import { canonicalTag, UNTAGGED_TAG } from './problemsets.js';
import { MASTER_TOPICS } from './topics.js';

/** How many of a topic's most recent submissions count as the "recent" acceptance window. */
const RECENT_WINDOW = 10;
/** Below this many submissions an acceptance rate is noise, not a signal. */
const MIN_RATE_SUBS = 4;
/** Recall is assumed intact for this long; staleness then ramps to 1 over STALE_RAMP days. */
const STALE_GRACE_DAYS = 21;
const STALE_RAMP_DAYS = 120;
/** A topic with prior volume untouched this long is "stale". */
const STALE_DAYS = 45;
/** Acceptance must fall by at least this much to count as "slipping". */
const SLIP_DROP = 0.15;

export interface TopicDecay {
  slug: string;
  label: string;
  lastSolvedAt: string | null;
  daysSinceTouch: number | null;
  solvedTotal: number;
  solvedLast90d: number;
  prevAcceptance: number | null;
  recentAcceptance: number | null;
  trend: 'slipping' | 'stale' | 'steady';
  severity: number;
  why: string;
}

/**
 * Staleness of a topic, 0 (fresh) → 1 (fully faded). Flat during a grace period — a week off
 * is rest, not decay — then ramping linearly. Deliberately linear and readable rather than an
 * exponential: this number is shown to the user as a reason, so it has to be explainable.
 */
export function staleness(daysSinceTouch: number | null): number {
  if (daysSinceTouch == null) return 0; // unknown ≠ stale
  return Math.min(1, Math.max(0, (daysSinceTouch - STALE_GRACE_DAYS) / STALE_RAMP_DAYS));
}

/** "47 days" → a phrase a human reads without doing arithmetic. */
export function humanDays(days: number): string {
  if (days <= 0) return 'today';
  if (days === 1) return '1 day';
  if (days < 14) return `${days} days`;
  if (days < 60) return `${Math.round(days / 7)} weeks`;
  if (days < 365) return `${Math.round(days / 30)} months`;
  const y = days / 365;
  return y < 1.5 ? 'over a year' : `${Math.round(y)} years`;
}

const MASTER_LABEL = new Map(MASTER_TOPICS.map((t) => [t.slug, t.label]));

interface RawTopicRow {
  /** CANONICAL slug — raw synonym tags are folded in SQL, before anything is counted. */
  tag: string;
  last_any: string | null;
  last_ok: string | null;
  subs: number;
  ac: number;
  solved: number;
  solved_90: number;
  recent_subs: number;
  recent_ac: number;
  prev_subs: number;
  prev_ac: number;
}

export interface TopicStat {
  slug: string;
  label: string;
  lastSolvedAt: Date | null;
  lastTouchedAt: Date | null;
  daysSinceTouch: number | null;
  subs: number; ac: number; solved: number; solvedLast90d: number;
  recentSubs: number; recentAc: number; prevSubs: number; prevAc: number;
}

/**
 * Byte-exact string equality for a join key.
 *
 * The raw→canonical mapping below is matched on tag TEXT, and MySQL's `utf8mb4_0900_ai_ci`
 * is case- and accent-INSENSITIVE: under it 'Math' and 'math' are the SAME string, so a
 * dataset carrying both spellings would match one submission row against TWO mapping rows
 * and silently double every count — reintroducing precisely the bug this fold exists to
 * remove. `canonicalTag()` is a case-SENSITIVE JS lookup, so the SQL side has to compare
 * the same way: byte for byte. (Do not reach for `D.asText()` here — it pins the ai_ci
 * collation, which is the opposite of what this join needs.)
 */
function exactText(expr: string): string {
  return D.dialect === 'pg' ? `(${expr})::text` : `cast(${expr} as binary)`;
}

interface TagFold {
  /** [rawTag, canonicalSlug] pairs, including an identity row for UNTAGGED_TAG. */
  pairs: [string, string][];
  /** canonical slug → the raw tag the user hits most, for topics the curriculum cannot label. */
  label: Map<string, string>;
}

/**
 * The user's raw platform tags paired with their canonical slug, so the aggregate below can
 * fold BEFORE it counts. `canonicalTag()` is JS (a slug regex plus an alias table), so the
 * mapping cannot be expressed in SQL without duplicating it — and a second copy of that
 * table would drift. Reading the distinct raw tags first and feeding the mapping back into
 * the next query keeps canonicalTag() the single source of truth.
 *
 * Rows come back most-used first, which is also the label preference: when MASTER_TOPICS has
 * no label for a slug, the raw spelling the user hits most often is the one shown.
 */
async function getTagFold(userId: number): Promise<TagFold> {
  // `group by jt.tag` would be WRONG here: the connection collation (utf8mb4_general_ci) is
  // case-insensitive, so MySQL folds 'Math' and 'math' into ONE group and emits whichever
  // spelling it saw first. The other spelling then has no mapping row, misses the join below
  // and silently splits back off as its own topic — the exact bug this function exists to
  // fix, reintroduced one layer down. Grouping on the BYTES keeps the spellings distinct;
  // min() then picks a representative from a group whose members are all byte-identical.
  const res = await query<{ raw_tag: string; subs: number }>(
    `select min(jt.tag) as raw_tag, count(*) as subs
       from submissions s
       left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
       ${D.jsonArrayLeftJoin('p.tags', 'jt', 'tag')}
      where s.user_id=$1 and jt.tag is not null
      group by ${exactText('jt.tag')}
      order by count(*) desc, min(jt.tag)`,
    [userId],
  );
  const pairs: [string, string][] = [[UNTAGGED_TAG, UNTAGGED_TAG]];
  const label = new Map<string, string>();
  for (const r of res.rows) {
    const slug = canonicalTag(r.raw_tag);
    pairs.push([r.raw_tag, slug]);
    if (!label.has(slug)) label.set(slug, r.raw_tag);
  }
  return { pairs, label };
}

/**
 * Per-canonical-topic activity with TIME, straight from the user's submission history.
 * The "recent" acceptance window is the topic's last RECENT_WINDOW submissions rather than a
 * calendar window: a user whose history is a year old would have an empty 90-day window and
 * no trend at all, whereas last-N is always well defined. `solvedLast90d` is still reported
 * on the calendar, because that one IS a question about the calendar.
 *
 * Raw tags are folded into canonical slugs INSIDE the query — both the `group by` and the
 * `row_number()` partition key are the canonical slug. Grouping by the raw tag and summing
 * the per-tag rows in JS afterwards was wrong twice over, because `math` is fed by both
 * `math` and `number theory`: `solved` is a COUNT(DISTINCT problem), so a problem carrying
 * two synonym tags was counted once per tag (decay reported 514 solved where /api/coverage
 * reported 506), and `rn` was ranked per raw tag, so N synonyms produced an N*RECENT_WINDOW
 * "last 10 submissions" window (math scored 0.90 over 20 submissions, not 1.00 over 10).
 * Same "fold first, then limit/aggregate" rule that getTagBreakdown (tracker/queries.ts) and
 * computeWeaknesses (mentor.ts) already follow.
 */
export async function getTopicStats(userId: number): Promise<Map<string, TopicStat>> {
  const fold = await getTagFold(userId);
  // $1 is the user; the raw→canonical mapping binds as $2.. in [rawTag, slug] pairs. Bound
  // rather than inlined so a tag containing a quote cannot break (or rewrite) the statement.
  const params: unknown[] = [userId, ...fold.pairs.flat()];
  const mapping = fold.pairs
    .map((_, i) => `select $${2 + i * 2} as raw_tag, $${3 + i * 2} as slug`)
    .join(' union all ');
  const rawTag = `coalesce(jt.tag, '${UNTAGGED_TAG}')`;
  const res = await query<RawTopicRow>(
    // LEFT joins throughout: an inner join silently DELETED every submission whose problem is
    // untagged (or missing), so ~73% of history — all of AtCoder, most of LeetCode — never
    // reached the decay model and a topic could read "untouched for 2 months" on no evidence.
    // Untagged rows now survive into an explicit UNTAGGED_TAG bucket (dropped from the topic
    // map below, and reported by getUntaggedStats) instead of vanishing.
    //
    // `distinct` is what makes one submission count ONCE per canonical topic however many of
    // its raw tags collapse into that topic: without it the fold would still double `subs`,
    // and a duplicated row would burn two of the ten slots in the recent window. s.id is in
    // the projection so only true duplicates of one submission collapse, never two distinct
    // submissions that happen to share a timestamp and verdict.
    `with tagged as (
        select distinct coalesce(cm.slug, ${rawTag}) as tag, s.id as sid, s.verdict as verdict,
               s.submitted_at as submitted_at, s.platform as platform,
               s.platform_problem_id as pid
          from submissions s
          left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
          ${D.jsonArrayLeftJoin('p.tags', 'jt', 'tag')}
          left join (${mapping}) cm on ${exactText('cm.raw_tag')} = ${exactText(rawTag)}
         where s.user_id=$1),
      ranked as (
        select t.*, row_number() over (partition by t.tag order by t.submitted_at desc) as rn
          from tagged t)
     select tag,
            max(submitted_at) as last_any,
            max(case when verdict='OK' then submitted_at end) as last_ok,
            count(*) as subs,
            sum(case when verdict='OK' then 1 else 0 end) as ac,
            count(distinct case when verdict='OK' then concat(platform,':',pid) end) as solved,
            count(distinct case when verdict='OK' and submitted_at >= ${D.intervalAgo(90, 'day')}
                           then concat(platform,':',pid) end) as solved_90,
            sum(case when rn <= ${RECENT_WINDOW} then 1 else 0 end) as recent_subs,
            sum(case when rn <= ${RECENT_WINDOW} and verdict='OK' then 1 else 0 end) as recent_ac,
            sum(case when rn > ${RECENT_WINDOW} then 1 else 0 end) as prev_subs,
            sum(case when rn > ${RECENT_WINDOW} and verdict='OK' then 1 else 0 end) as prev_ac
       from ranked
      group by tag`,
    params,
  );

  const now = Date.now();
  const byCanon = new Map<string, TopicStat>();
  const canonical = new Set(fold.pairs.map(([, slug]) => slug));
  const unmapped: string[] = [];
  for (const r of res.rows) {
    if (r.tag === UNTAGGED_TAG) continue; // not a topic — see getUntaggedStats
    // SQL has already folded, so each canonical slug arrives exactly once and these `+=` add
    // a single row. canonicalTag stays here as a NET for a raw tag written between the two
    // queries (a sync running mid-request) that therefore missed the mapping: it is
    // idempotent on canonical slugs, and merging such a straggler over-counts only the few
    // rows carrying that brand-new tag rather than dropping them. Self-heals next call.
    //
    // That fallback is also the one way this whole fix can quietly stop working — an
    // unmapped tag comes back as its own group and every count for it doubles again — and it
    // renders as a perfectly ordinary topic. So say so out loud rather than let a silently
    // unfolded topic pass for a real one.
    if (!canonical.has(r.tag)) unmapped.push(r.tag);
    const slug = canonicalTag(r.tag);
    const cur = byCanon.get(slug) ?? {
      // Prefer the canonical curriculum label; otherwise the raw tag the user hits most.
      slug, label: MASTER_LABEL.get(slug) ?? fold.label.get(slug) ?? r.tag,
      lastSolvedAt: null, lastTouchedAt: null, daysSinceTouch: null,
      subs: 0, ac: 0, solved: 0, solvedLast90d: 0,
      recentSubs: 0, recentAc: 0, prevSubs: 0, prevAc: 0,
    };
    const lastOk = r.last_ok ? new Date(r.last_ok) : null;
    const lastAny = r.last_any ? new Date(r.last_any) : null;
    if (lastOk && (!cur.lastSolvedAt || lastOk > cur.lastSolvedAt)) cur.lastSolvedAt = lastOk;
    if (lastAny && (!cur.lastTouchedAt || lastAny > cur.lastTouchedAt)) cur.lastTouchedAt = lastAny;
    cur.subs += Number(r.subs); cur.ac += Number(r.ac);
    cur.solved += Number(r.solved); cur.solvedLast90d += Number(r.solved_90);
    cur.recentSubs += Number(r.recent_subs); cur.recentAc += Number(r.recent_ac);
    cur.prevSubs += Number(r.prev_subs); cur.prevAc += Number(r.prev_ac);
    byCanon.set(slug, cur);
  }
  if (unmapped.length) {
    console.warn(`[decay] ${unmapped.length} tag(s) reached the aggregate without a canonical mapping ` +
      `and were folded late, so their counts may be inflated: ${unmapped.slice(0, 10).join(', ')}`);
  }
  for (const s of byCanon.values()) {
    // "Touched" means SOLVED where possible — a failed attempt is contact, not recall.
    const ref = s.lastSolvedAt ?? s.lastTouchedAt;
    s.daysSinceTouch = ref ? Math.max(0, Math.floor((now - ref.getTime()) / 86_400_000)) : null;
  }
  return byCanon;
}

export interface UntaggedStat { platform: string; submissions: number; problems: number; }

/**
 * How much of the user's history carries NO topic tags, per platform — i.e. exactly what the
 * skill model cannot see. Every topic aggregate here is necessarily blind to these rows; this
 * makes that blindness a reported quantity instead of a silent omission, so "you have not
 * touched Graphs in 2 months" can be read against how much history was actually in scope.
 * Shrinks as enrichProblemTags backfills tags.
 */
export async function getUntaggedStats(userId: number): Promise<UntaggedStat[]> {
  const res = await query<{ platform: string; subs: number; problems: number }>(
    `select s.platform as platform, count(*) as subs,
            count(distinct s.platform_problem_id) as problems
       from submissions s
       left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
      where s.user_id=$1
        and (p.platform_problem_id is null or p.tags is null or ${D.jsonLen('p.tags')} = 0)
      group by s.platform
      order by count(*) desc`,
    [userId],
  );
  return res.rows.map((r) => ({
    platform: r.platform, submissions: Number(r.subs), problems: Number(r.problems),
  }));
}

/** Days since the user last SOLVED anything in each canonical topic. */
export async function topicRecency(userId: number): Promise<Map<string, number>> {
  const stats = await getTopicStats(userId);
  const out = new Map<string, number>();
  for (const [slug, s] of stats) if (s.daysSinceTouch != null) out.set(slug, s.daysSinceTouch);
  return out;
}

function rate(ac: number, subs: number): number | null {
  return subs >= MIN_RATE_SUBS ? ac / subs : null;
}

/** Classify one topic and write the sentence the UI shows verbatim. */
function classify(s: TopicStat): TopicDecay {
  const recentAcceptance = rate(s.recentAc, s.recentSubs);
  const prevAcceptance = rate(s.prevAc, s.prevSubs);
  const days = s.daysSinceTouch;
  const drop = recentAcceptance != null && prevAcceptance != null ? prevAcceptance - recentAcceptance : 0;

  const isSlipping = drop >= SLIP_DROP;
  const isStale = days != null && days >= STALE_DAYS && s.solved >= 3;
  const trend: TopicDecay['trend'] = isSlipping ? 'slipping' : isStale ? 'stale' : 'steady';

  const pct = (r: number) => `${Math.round(r * 100)}%`;
  let why: string;
  if (isSlipping) {
    why = `Acceptance here fell from ${pct(prevAcceptance!)} to ${pct(recentAcceptance!)} over your last ` +
      `${s.recentSubs} submissions${days != null && days >= STALE_DAYS ? `, and you have not solved one in ${humanDays(days)}` : ''}.`;
  } else if (isStale) {
    why = `You solved ${s.solved} problem${s.solved === 1 ? '' : 's'} here but have not touched it in ${humanDays(days!)} — ` +
      'the recall is going cold.';
  } else if (days != null) {
    why = `${s.solved} solved, last touched ${humanDays(days)} ago${recentAcceptance != null ? ` · ${pct(recentAcceptance)} recent acceptance` : ''}.`;
  } else {
    why = `${s.solved} solved.`;
  }

  // Severity blends how long it has been gone with how much was invested (more built = more
  // to lose) and how sharply acceptance dropped.
  const invested = Math.min(1, s.solved / 20);
  const severity = Math.round((staleness(days) * 0.5 + invested * 0.2 + Math.min(1, Math.max(0, drop / 0.5)) * 0.3) * 100) / 100;

  return {
    slug: s.slug, label: s.label,
    lastSolvedAt: s.lastSolvedAt ? s.lastSolvedAt.toISOString() : null,
    daysSinceTouch: days,
    solvedTotal: s.solved, solvedLast90d: s.solvedLast90d,
    prevAcceptance: prevAcceptance == null ? null : Math.round(prevAcceptance * 100) / 100,
    recentAcceptance: recentAcceptance == null ? null : Math.round(recentAcceptance * 100) / 100,
    trend, severity, why,
  };
}

// ── The flat per-topic decay signal (GET /api/decay) ─────────────────────────
/** Days of untouched-ness at which a topic stops being "fresh" and starts cooling. */
const COOLING_DAYS = STALE_GRACE_DAYS; // 21

/**
 * One topic's decay, in the shape the daily plan and the /api/decay endpoint consume.
 * Deliberately flatter than TopicDecay: a single `decayScore` and a three-way `verdict`,
 * which is all a "you are quietly losing this" nudge needs.
 */
export interface TopicDecaySignal {
  slug: string;
  label: string;
  lastSolvedAt: string | null;
  daysSinceLastSolve: number | null;
  solved: number;
  recentSolved90d: number;
  /**
   * Acceptance across the CANONICAL topic's last RECENT_WINDOW (10) submissions — all of its
   * raw synonym tags folded together and each submission counted once. It used to be ranked
   * per RAW tag and summed, so a topic fed by N synonyms reported a window of N*10 under this
   * name; `math` read 0.90 over 20 submissions where the honest figure was 1.00 over 10.
   * null when the topic has fewer than MIN_RATE_SUBS submissions — too few to mean anything.
   */
  acceptance: number | null;
  decayScore: number;          // 0 (fresh) → 1 (gone cold and shaky)
  verdict: 'fresh' | 'cooling' | 'stale';
  why: string;
}

/**
 * Score one topic. The dominant term is TIME — this whole module exists because
 * `mastery.score` has none — softened by how much the user built there (more invested =
 * more to lose) and how reliably they were landing submissions in it.
 */
function toSignal(s: TopicStat): TopicDecaySignal {
  const days = s.daysSinceTouch;
  const acceptance = rate(s.recentAc, s.recentSubs);
  const stale = staleness(days);
  const invested = Math.min(1, s.solved / 20);
  const shaky = 1 - (acceptance ?? 0.6); // unknown acceptance sits neutral, never damning
  const decayScore = Math.round((stale * 0.55 + invested * 0.2 + shaky * 0.25) * 100) / 100;

  const verdict: TopicDecaySignal['verdict'] =
    days == null ? 'fresh'                       // never solved here / untagged → not evidence of decay
      : days >= STALE_DAYS ? 'stale'
        : days >= COOLING_DAYS ? 'cooling'
          : 'fresh';

  const pct = (r: number) => `${Math.round(r * 100)}%`;
  const bits: string[] = [];
  if (days == null) bits.push(`${s.solved} solved, no dated activity`);
  else if (verdict === 'stale') bits.push(`${s.solved} solved here but nothing in ${humanDays(days)}`);
  else if (verdict === 'cooling') bits.push(`last solved ${humanDays(days)} ago`);
  else bits.push(`last solved ${humanDays(days)} ago — still warm`);
  if (s.solvedLast90d === 0 && s.solved > 0 && days != null && days > 90) bits.push('nothing in the last 90 days');
  if (acceptance != null && acceptance < 0.5) bits.push(`${pct(acceptance)} acceptance on your recent tries`);

  return {
    slug: s.slug, label: s.label,
    lastSolvedAt: s.lastSolvedAt ? s.lastSolvedAt.toISOString() : null,
    daysSinceLastSolve: days,
    solved: s.solved, recentSolved90d: s.solvedLast90d,
    acceptance: acceptance == null ? null : Math.round(acceptance * 100) / 100,
    decayScore, verdict,
    why: bits.join(' · '),
  };
}

/**
 * Every tracked topic with its decay signal, most-decayed first.
 *
 * Degrades gracefully: `getTopicStats` is the only query, and it depends on the
 * dialect's JSON-array join (pg `jsonb_array_elements_text`, MySQL `json_table`). If
 * that path is unavailable the caller gets an empty list rather than a 500 — decay is
 * an advisory signal, never something worth failing a page over.
 */
export async function getTopicDecay(userId: number): Promise<TopicDecaySignal[]> {
  const stats = await getTopicStats(userId).catch(() => new Map<string, TopicStat>());
  return [...stats.values()]
    .map(toSignal)
    .sort((a, b) => b.decayScore - a.decayScore || (b.daysSinceLastSolve ?? 0) - (a.daysSinceLastSolve ?? 0));
}

/** The N worst-decayed topics that are actually decaying — what the daily plan nudges on. */
export async function getDecayHighlights(userId: number, n = 3): Promise<TopicDecaySignal[]> {
  const all = await getTopicDecay(userId);
  const decaying = all.filter((t) => t.verdict !== 'fresh');
  return (decaying.length ? decaying : all).slice(0, n);
}

/** GET /api/coverage/decay — topics the user is losing, worst first. */
export async function getTopicDecayReport(userId: number) {
  const stats = await getTopicStats(userId);
  const all = [...stats.values()].map(classify).sort((a, b) => b.severity - a.severity);
  const decaying = all.filter((t) => t.trend !== 'steady');
  const steady = all.filter((t) => t.trend === 'steady');

  const slipping = decaying.filter((t) => t.trend === 'slipping').length;
  const stale = decaying.filter((t) => t.trend === 'stale').length;
  const summary = !all.length
    ? 'No tagged submission history yet — solve a few tagged problems (or let the tag backfill run) and decay tracking starts.'
    : decaying.length
      ? `${decaying.length} of ${all.length} tracked topics are fading (${stale} stale, ${slipping} slipping).`
      : `All ${all.length} tracked topics are holding steady.`;

  return {
    decaying, steady, summary,
    counts: { tracked: all.length, stale, slipping, steady: steady.length },
    methodology:
      `A topic is "stale" when you solved at least 3 problems in it but have not solved one in ${STALE_DAYS}+ days; ` +
      `"slipping" when acceptance across your last ${RECENT_WINDOW} submissions in it fell ${Math.round(SLIP_DROP * 100)}+ points ` +
      'below your earlier rate. Computed from your own submission timestamps joined to problem tags.',
    generatedAt: new Date().toISOString(),
  };
}
