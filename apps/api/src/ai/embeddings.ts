import { query } from '../db.js';
import { upsert, D } from '../dialect.js';
import { config } from '../config.js';
import { embedOne } from './provider.js';

// MySQL 8 has no vector type, so embeddings are stored as JSON arrays and cosine
// similarity is computed in JS over a small in-memory cache.

interface Row { sourceType: string; sourceId: string; content: string; vec: number[]; }
let cache: Row[] | null = null;
let cacheAt = 0;

function parseVec(v: unknown): number[] {
  if (Array.isArray(v)) return v as number[];
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return []; } }
  return [];
}

async function loadCache(force = false): Promise<Row[]> {
  if (!force && cache && Date.now() - cacheAt < 60_000) return cache;
  const res = await query<{ source_type: string; source_id: string; content: string; embedding: unknown }>(
    'select source_type, source_id, content, embedding from embeddings');
  cache = res.rows.map((r) => ({ sourceType: r.source_type, sourceId: r.source_id, content: r.content, vec: parseVec(r.embedding) }))
    .filter((r) => r.vec.length > 0);
  cacheAt = Date.now();
  return cache;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/** Embed and upsert one item. No-op if embeddings are disabled/unavailable. */
export async function upsertEmbedding(sourceType: string, sourceId: string, content: string): Promise<boolean> {
  if (!config.ai.embedEnabled) return false;
  const vec = await embedOne(content);
  if (!vec) return false;
  await query(
    `insert into embeddings (source_type, source_id, content, embedding, updated_at)
     values ($1,$2,$3,$4, now())
     ${upsert('source_type, source_id',
       'content=excluded.content, embedding=excluded.embedding, updated_at=now()',
       'content=values(content), embedding=values(embedding), updated_at=now()')}`,
    [sourceType, sourceId, content.slice(0, 2000), JSON.stringify(vec)],
  );
  cache = null; // invalidate
  return true;
}

/**
 * Semantic search over embedded items. Cosine similarity computed in JS.
 *
 * `perType` caps how many hits any one source type may contribute, which a plain top-k cannot do
 * and which matters more than it sounds: problems outnumber prose ~2:1 here and are indexed as
 * just `name + tags`, so their cosines sit in a narrow high band. A top-60 for "what is the two
 * pointer technique?" came back sixty problems and zero explanations. Capping per type surfaces
 * the best row from every class in one embed and one sweep.
 */
export async function semanticSearch(queryText: string, opts: { sourceType?: string; limit?: number; perType?: number } = {}) {
  if (!config.ai.embedEnabled) return [];
  const vec = await embedOne(queryText);
  if (!vec) return [];
  const rows = await loadCache();
  const scored = rows
    .filter((r) => !opts.sourceType || r.sourceType === opts.sourceType)
    .map((r) => ({ sourceType: r.sourceType, sourceId: r.sourceId, content: r.content, score: Math.round(cosine(vec, r.vec) * 1000) / 1000 }))
    .sort((a, b) => b.score - a.score);
  if (opts.perType && opts.perType > 0) {
    const seen = new Map<string, number>();
    const capped = scored.filter((r) => {
      const n = seen.get(r.sourceType) ?? 0;
      if (n >= opts.perType!) return false;
      seen.set(r.sourceType, n + 1);
      return true;
    });
    return capped.slice(0, opts.limit ?? capped.length);
  }
  return scored.slice(0, opts.limit ?? 10);
}

/**
 * Backfill embeddings for existing content. Bounded per call; run repeatedly (the scheduler does)
 * until everything is covered. Content strings are assembled in JS (no SQL array funcs).
 */
export async function backfillEmbeddings(limitPerType = 40): Promise<{ embedded: number }> {
  if (!config.ai.embedEnabled) return { embedded: 0 };
  let embedded = 0;

  const items: { type: string; id: string; content: string }[] = [];

  const problems = await query<{ id: string; name: string; tags: unknown }>(
    `select concat(platform,':',platform_problem_id) as id, coalesce(name,'') as name, tags
       from problems p where name is not null
         and not exists (select 1 from embeddings e where e.source_type='problem' and e.source_id=concat(p.platform,':',p.platform_problem_id))
       limit $1`, [limitPerType]);
  for (const r of problems.rows) {
    const tags = Array.isArray(r.tags) ? r.tags.join(' ') : '';
    items.push({ type: 'problem', id: r.id, content: `${r.name} ${tags}`.trim() });
  }

  const lessons = await query<{ id: number; title: string; body: string }>(
    `select l.id as id, l.title as title, coalesce(l.body,'') as body from lessons l
      where not exists (select 1 from embeddings e where e.source_type='lesson' and e.source_id=${D.asText('l.id')})
      limit $1`, [limitPerType]);
  for (const r of lessons.rows) items.push({ type: 'lesson', id: String(r.id), content: `${r.title} ${String(r.body).slice(0, 1500)}` });

  const labs = await query<{ id: string; title: string; summary: string; category: string }>(
    `select l.slug as id, l.title, coalesce(l.summary,'') as summary, l.category from labs l
      where not exists (select 1 from embeddings e where e.source_type='lab' and e.source_id=l.slug)
      limit $1`, [limitPerType]);
  for (const r of labs.rows) items.push({ type: 'lab', id: r.id, content: `${r.title} ${r.summary} ${r.category}` });

  const resources = await query<{ id: number; title: string; note: string; topic: string }>(
    `select r.id as id, r.title, coalesce(r.note,'') as note, r.topic from resources r
      where not exists (select 1 from embeddings e where e.source_type='resource' and e.source_id=${D.asText('r.id')})
      limit $1`, [limitPerType]);
  for (const r of resources.rows) items.push({ type: 'resource', id: String(r.id), content: `${r.title} ${r.note} ${r.topic}` });

  for (const it of items) {
    if (await upsertEmbedding(it.type, it.id, it.content)) embedded++;
  }
  return { embedded };
}
