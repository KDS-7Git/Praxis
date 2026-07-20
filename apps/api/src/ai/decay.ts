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
 * Per-canonical-topic activity with TIME, straight from the user's submission history.
 * The "recent" acceptance window is the topic's last RECENT_WINDOW submissions rather than a
 * calendar window: a user whose history is a year old would have an empty 90-day window and
 * no trend at all, whereas last-N is always well defined. `solvedLast90d` is still reported
 * on the calendar, because that one IS a question about the calendar.
 */
export async function getTopicStats(userId: number): Promise<Map<string, TopicStat>> {
  const res = await query<RawTopicRow>(
    // LEFT joins throughout: an inner join silently DELETED every submission whose problem is
    // untagged (or missing), so ~73% of history — all of AtCoder, most of LeetCode — never
    // reached the decay model and a topic could read "untouched for 2 months" on no evidence.
    // Untagged rows now survive into an explicit UNTAGGED_TAG bucket (dropped from the topic
    // map below, and reported by getUntaggedStats) instead of vanishing.
    `with tagged as (
        select coalesce(jt.tag, '${UNTAGGED_TAG}') as tag, s.verdict as verdict, s.submitted_at as submitted_at,
               s.platform as platform, s.platform_problem_id as pid
          from submissions s
          left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
          ${D.jsonArrayLeftJoin('p.tags', 'jt', 'tag')}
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
    [userId],
  );

  const now = Date.now();
  const byCanon = new Map<string, TopicStat & { _labelSubs: number }>();
  for (const r of res.rows) {
    if (r.tag === UNTAGGED_TAG) continue; // not a topic — see getUntaggedStats
    const slug = canonicalTag(r.tag);
    const cur = byCanon.get(slug) ?? {
      slug, label: MASTER_LABEL.get(slug) ?? r.tag, _labelSubs: -1,
      lastSolvedAt: null, lastTouchedAt: null, daysSinceTouch: null,
      subs: 0, ac: 0, solved: 0, solvedLast90d: 0,
      recentSubs: 0, recentAc: 0, prevSubs: 0, prevAc: 0,
    };
    // Prefer the canonical curriculum label; otherwise the raw tag the user hits most.
    if (!MASTER_LABEL.has(slug) && Number(r.subs) > cur._labelSubs) { cur.label = r.tag; cur._labelSubs = Number(r.subs); }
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
  for (const s of byCanon.values()) {
    // "Touched" means SOLVED where possible — a failed attempt is contact, not recall.
    const ref = s.lastSolvedAt ?? s.lastTouchedAt;
    s.daysSinceTouch = ref ? Math.max(0, Math.floor((now - ref.getTime()) / 86_400_000)) : null;
  }
  return byCanon as Map<string, TopicStat>;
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
  acceptance: number | null;   // acceptance across the topic's last RECENT_WINDOW submissions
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
