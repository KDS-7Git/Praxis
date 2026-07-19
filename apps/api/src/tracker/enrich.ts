import { query } from '../db.js';
import { D } from '../dialect.js';
import { getAdapter } from '../integrations/registry.js';
import { updateMastery } from './sync.js';
import { generate, providerStatus } from '../ai/provider.js';
import { parseJSON } from '../ai/generation.js';
import { MASTER_TOPICS } from '../ai/topics.js';
import { canonicalTag } from '../ai/problemsets.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Adapters whose fetchProblemMeta returns real topic tags for a problem id.
const ENRICHABLE = ['leetcode', 'gfg'];
// Platforms with NO problem-meta API (AtCoder publishes no tags) — tag these via an LLM from
// the problem title, but only when a real provider is configured (offline: leave them alone).
const LLM_TAGGABLE = ['atcoder'];
const CANON_SLUGS = MASTER_TOPICS.map((t) => t.slug);

/**
 * Pull the canonical tag slugs out of a model reply. Providers in JSON mode (Ollama's
 * `format:'json'`) tend to wrap the answer as `{"tags":[...]}` rather than emit a bare array,
 * so accept either the array itself or the first array-valued property of an object. Slugs
 * outside the canonical vocabulary are dropped. Never throws — a bad reply yields [].
 */
function parseTagArray(raw: string): string[] {
  let val: any;
  try { val = parseJSON<any>(raw); } catch { return []; }
  const arr: unknown[] = Array.isArray(val)
    ? val
    : val && typeof val === 'object'
      ? (Object.values(val).find((v) => Array.isArray(v)) as unknown[] | undefined) ?? []
      : [];
  return arr.filter((t): t is string => typeof t === 'string' && CANON_SLUGS.includes(t)).slice(0, 4);
}

/** Ask the LLM to tag a problem from its title using only the canonical topic vocabulary. */
async function llmTag(name: string, rating: number | null): Promise<string[]> {
  try {
    const raw = await generate(
      `You tag competitive-programming problems. Choose 1-4 topic tags ONLY from this list: ${CANON_SLUGS.join(', ')}.`,
      `Problem title: "${name}"${rating ? `, difficulty ~${rating}` : ''}. Respond ONLY as a JSON array of tag slugs from the list.`,
      { json: true, maxTokens: 80, temperature: 0.2 });
    return parseTagArray(raw);
  } catch { return []; }
}

async function stamp(platform: string, pid: string) {
  await query('update problems set tags_enriched=now() where platform=$1 and platform_problem_id=$2', [platform, pid]).catch(() => {});
}

/**
 * Backfill topic tags for SOLVED problems that arrived tagless (LeetCode/AtCoder submissions
 * carry no tags), so each solve actually categorizes into a skill area for coverage & mastery.
 * Global (problems are user-independent), resumable via the tags_enriched stamp, rate-limited,
 * and it recomputes mastery for affected users when it changes anything.
 */
export async function enrichProblemTags(max = 40, log: (s: string) => void = () => {}): Promise<number> {
  const jl = D.jsonLen('p.tags');
  // LLM-taggable platforms are only in scope when a real model is available.
  let llmOn = false;
  try { llmOn = providerStatus().provider !== 'heuristic'; } catch { /* ignore */ }
  const platforms = llmOn ? [...ENRICHABLE, ...LLM_TAGGABLE] : [...ENRICHABLE];
  const res = await query<{ platform: string; pid: string; name: string; rating: number | null }>(
    `select p.platform, p.platform_problem_id as pid, p.name, p.rating
       from problems p
      where p.platform in (${platforms.map((_, i) => '$' + (i + 1)).join(',')})
        and p.tags_enriched is null
        and (p.tags is null or ${jl} = 0)
        and exists (select 1 from submissions s
                     where s.platform=p.platform and s.platform_problem_id=p.platform_problem_id and s.verdict='OK')
      limit ${Math.max(1, Math.floor(max))}`,
    platforms,
  );
  if (!res.rows.length) return 0;
  let enriched = 0;
  for (const row of res.rows) {
    const adapter = getAdapter(row.platform);
    try {
      let tags: string[] = [];
      if (adapter.fetchProblemMeta) {
        const meta = await adapter.fetchProblemMeta(row.pid);
        tags = (meta?.problem?.tags ?? []).filter(Boolean);
      } else if (LLM_TAGGABLE.includes(row.platform) && llmOn) {
        tags = await llmTag(row.name || row.pid, row.rating);
      }
      if (tags.length) {
        await query('update problems set tags=$3, tags_enriched=now() where platform=$1 and platform_problem_id=$2', [row.platform, row.pid, tags]);
        enriched++;
      } else {
        await stamp(row.platform, row.pid); // nothing came back — stamp so we don't retry forever
      }
    } catch { /* transient — leave unstamped, retried next run */ }
    await sleep(350); // polite pacing (meta API / LLM)
  }
  log(`tag enrichment: ${enriched}/${res.rows.length} problems tagged`);
  if (enriched) {
    const users = await query<{ user_id: number }>(
      `select distinct user_id from submissions where platform in (${platforms.map((_, i) => '$' + (i + 1)).join(',')})`, platforms);
    for (const u of users.rows) await updateMastery(u.user_id).catch(() => {});
  }
  return enriched;
}

// ── LLM tag cross-check (opt-in, GPU-heavy) ──────────────────────────────────
// Unlike enrichProblemTags (which only fills TAGLESS problems), this reconciles problems that
// ALREADY carry platform tags (LeetCode / GfG / Codeforces / everything) against a canonical
// second opinion from the model. Because it runs the model over every solved problem it's
// expensive, so it's gated behind the `llmTagCrosscheck` app setting and stamped separately.

/** How many solved, already-tagged problems are still waiting for a cross-check pass. */
export async function crosscheckPendingCount(): Promise<number> {
  const jl = D.jsonLen('p.tags');
  const res = await query<{ n: number }>(
    `select count(*) as n
       from problems p
      where p.tags_crosschecked is null
        and p.tags is not null and ${jl} > 0
        and exists (select 1 from submissions s
                     where s.platform=p.platform and s.platform_problem_id=p.platform_problem_id and s.verdict='OK')`);
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Ask the model for a canonical second opinion, giving it the platform's own tags as context.
 * Returns the slugs on success (possibly []), or `null` when the model call itself FAILED —
 * the caller must not stamp a failed problem as checked, or a transient outage would silently
 * consume the whole backlog without any real cross-check.
 */
async function llmCrosscheckOne(name: string, rating: number | null, existing: string[]): Promise<string[] | null> {
  let raw: string;
  try {
    raw = await generate(
      `You audit the topic tags of competitive-programming problems. Choose the 1-4 topics that TRULY apply, ONLY from this list: ${CANON_SLUGS.join(', ')}. Correct wrong tags and add missing core ones; do not pad.`,
      `Problem title: "${name}"${rating ? `, difficulty ~${rating}` : ''}. The platform already tags it: [${existing.join(', ') || 'none'}]. Respond ONLY as a JSON array of tag slugs from the list.`,
      { json: true, maxTokens: 80, temperature: 0.2 });
  } catch { return null; } // model unreachable / timeout — signal failure so we retry later
  return parseTagArray(raw); // model replied — extract slugs (bare array or {"tags":[...]}); [] is a real empty
}

/**
 * Cross-check the tags of already-tagged solved problems across ALL platforms with the LLM.
 * The model's canonical slugs are UNIONed onto the existing (raw) tags so coverage/mastery can
 * only gain signal, never lose the platform's own tags. Resumable via `tags_crosschecked`,
 * rate-limited, and it recomputes mastery for affected users when anything changes.
 */
export async function llmCrosscheckTags(max = 30, log: (s: string) => void = () => {}): Promise<number> {
  let llmOn = false;
  try { llmOn = providerStatus().provider !== 'heuristic'; } catch { /* ignore */ }
  if (!llmOn) { log('tag cross-check: no real AI provider — skipped'); return 0; }
  const jl = D.jsonLen('p.tags');
  const res = await query<{ platform: string; pid: string; name: string; rating: number | null; tags: any }>(
    `select p.platform, p.platform_problem_id as pid, p.name, p.rating, p.tags
       from problems p
      where p.tags_crosschecked is null
        and p.tags is not null and ${jl} > 0
        and exists (select 1 from submissions s
                     where s.platform=p.platform and s.platform_problem_id=p.platform_problem_id and s.verdict='OK')
      order by ${D.rand} limit ${Math.max(1, Math.floor(max))}`);
  if (!res.rows.length) return 0;
  const affected = new Set<string>();
  let changed = 0, fails = 0;
  for (const row of res.rows) {
    // tags comes back as a JS array (pg jsonb / mysql json) but tolerate a raw JSON string too.
    let existing: string[] = [];
    try {
      const t = Array.isArray(row.tags) ? row.tags : typeof row.tags === 'string' ? JSON.parse(row.tags) : [];
      existing = (Array.isArray(t) ? t : []).filter((x: unknown): x is string => typeof x === 'string');
    } catch { existing = []; }
    const suggested = await llmCrosscheckOne(row.name || row.pid, row.rating, existing);
    if (suggested === null) {
      // Model call failed — leave the problem unstamped so it's retried, and bail if the
      // provider looks down (3 in a row) rather than hammering a dead endpoint 40 times.
      if (++fails >= 3) { log('tag cross-check: provider unavailable — aborting batch'); break; }
      await sleep(350);
      continue;
    }
    fails = 0;
    // Union: keep the platform's tags, add any canonical topic the model surfaced that isn't
    // already represented (compared in canonical space so "dp" vs "dynamic-programming" dedupe).
    const haveCanon = new Set(existing.map(canonicalTag));
    const added = suggested.filter((s) => !haveCanon.has(canonicalTag(s)));
    const merged = added.length ? [...existing, ...added] : existing;
    if (added.length) {
      await query('update problems set tags=$3, tags_crosschecked=now() where platform=$1 and platform_problem_id=$2',
        [row.platform, row.pid, merged]).catch(() => {});
      changed++;
      affected.add(row.platform);
    } else {
      await query('update problems set tags_crosschecked=now() where platform=$1 and platform_problem_id=$2',
        [row.platform, row.pid]).catch(() => {});
    }
    await sleep(350); // polite pacing (LLM)
  }
  log(`tag cross-check: ${changed}/${res.rows.length} problems adjusted`);
  if (affected.size) {
    const plats = [...affected];
    const users = await query<{ user_id: number }>(
      `select distinct user_id from submissions where platform in (${plats.map((_, i) => '$' + (i + 1)).join(',')})`, plats);
    for (const u of users.rows) await updateMastery(u.user_id).catch(() => {});
  }
  return changed;
}
