/**
 * Cross-platform pattern transfer: "you solved this pattern on platform A — here's a matching
 * unsolved problem on platform B." Uses the (now tag-enriched) topic tags of recently-solved
 * problems to find a same-topic, unsolved problem on a different connected platform. Reliable
 * offline (tag-based); an embedding-similarity variant is a future enhancement.
 */
import { query } from '../db.js';
import { D } from '../dialect.js';
import {
  canonicalTag, cfProblemset, lcProblemsByTopic, gfgProblemsByCategory, lcTopicFor, gfgCategoryFor,
} from './problemsets.js';
import { platformHistory, rejectSolved, rotateByDay } from './mentor.js';

const TAG_TARGETS = ['codeforces', 'leetcode', 'gfg']; // platforms we can fetch by tag/topic
async function candidatesFor(platform: string, tag: string) {
  try {
    if (platform === 'codeforces') return (await cfProblemset()).filter((p) => p.tags.map(canonicalTag).includes(tag));
    if (platform === 'leetcode') { const t = lcTopicFor(tag); return t ? await lcProblemsByTopic(t) : []; }
    if (platform === 'gfg') { const c = gfgCategoryFor(tag); return c ? await gfgProblemsByCategory(c) : []; }
  } catch (e) {
    // The catalogue fetchers throw now, so this is a real outage rather than an empty topic.
    // Transfers are a garnish, not the plan, so we still degrade — but never in silence.
    console.warn(`[transfer] ${platform} catalogue unavailable for "${tag}": ${e instanceof Error ? e.message : String(e)}`);
  }
  return [];
}

export async function getPatternTransfer(userId: number, limit = 5) {
  const accts = (await query<{ platform: string }>('select platform from platform_accounts where user_id=$1', [userId])).rows.map((r) => r.platform);
  // Rotated by day: the recommendation below takes the FIRST target that differs from the
  // source platform, so a fixed order meant every "practice this pattern elsewhere" pointed at
  // the same site forever — another place the product looked like it had a favourite.
  const targets = rotateByDay(accts.filter((p) => TAG_TARGETS.includes(p)).sort(), new Date());
  if (!targets.length) return { transfers: [] as any[] };

  const solved = (await query<{ platform: string; pid: string; name: string; tags: any; url: string; rating: number | null; at: string }>(
    `select s.platform, s.platform_problem_id as pid, p.name, p.tags, p.url, p.rating, max(s.submitted_at) as at
       from submissions s join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
      where s.user_id=$1 and s.verdict='OK' and p.tags is not null and ${D.jsonLen('p.tags')} > 0
      group by s.platform, s.platform_problem_id, p.name, p.tags, p.url, p.rating
      order by at desc limit 30`, [userId])).rows;

  const histories: Record<string, Awaited<ReturnType<typeof platformHistory>>> = {};
  for (const t of targets) histories[t] = await platformHistory(userId, t);

  const transfers: any[] = []; const used = new Set<string>();
  for (const s of solved) {
    if (transfers.length >= limit) break;
    const tags = (Array.isArray(s.tags) ? s.tags : JSON.parse(s.tags || '[]')).map(canonicalTag);
    const domTag = tags[0]; if (!domTag) continue;
    const target = targets.find((t) => t !== s.platform); // recommend on a DIFFERENT platform
    if (!target) continue;
    const cands = rejectSolved(target, await candidatesFor(target, domTag), histories[target])
      .filter((c) => !used.has(target + ':' + c.id));
    if (!cands.length) continue;
    const to = cands[0]; used.add(target + ':' + to.id);
    transfers.push({
      tag: domTag,
      from: { platform: s.platform, name: s.name, url: s.url },
      to: { platform: target, name: to.name, url: to.url, rating: to.rating, difficulty: to.difficulty },
    });
  }
  return { transfers };
}
