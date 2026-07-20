/**
 * Ask the Library — grounded RAG Q&A over Praxis's OWN content (lessons, labs, resources,
 * problems). Retrieves top-k passages via the local embedding index, then has the chat model
 * answer STRICTLY from those passages with inline [n] citations that deep-link into the app.
 *
 * Small-model-first: grounding the answer in retrieved text is exactly what a 7–9B local model
 * needs to be trustworthy — it summarizes provided passages instead of recalling from weights.
 * Degrades to pure retrieval when the provider is heuristic or embeddings are off.
 */
import { chatWithFallback, getProvider } from './provider.js';
import { semanticSearch } from './embeddings.js';
import { query } from '../db.js';
import { config } from '../config.js';

export interface Citation { n: number; sourceType: string; sourceId: string; title: string; link: string | null; score: number; }

async function resolve(sourceType: string, sourceId: string, content: string): Promise<{ title: string; link: string | null }> {
  const snippet = content.replace(/\s+/g, ' ').slice(0, 70).trim();
  try {
    if (sourceType === 'lesson') {
      const r = await query<{ title: string }>('select title from lessons where id=$1', [Number(sourceId)]);
      return { title: r.rows[0]?.title ?? snippet, link: `#/lesson/${sourceId}` };
    }
    if (sourceType === 'lab') {
      const r = await query<{ title: string }>('select title from labs where slug=$1', [sourceId]);
      return { title: r.rows[0]?.title ?? sourceId, link: `#/cyber/${sourceId}` };
    }
    if (sourceType === 'resource') {
      const r = await query<{ title: string; url: string }>('select title, url from resources where id=$1', [Number(sourceId)]);
      return { title: r.rows[0]?.title ?? snippet, link: r.rows[0]?.url || '#/resources' };
    }
  } catch { /* fall through */ }
  return { title: snippet || sourceId, link: null };
}

export async function askLibrary(question: string, opts: { k?: number } = {}): Promise<{ answer: string; citations: Citation[]; provider: string; grounded: boolean }> {
  const q = String(question || '').trim().slice(0, 500);
  if (q.length < 3) return { answer: 'Please ask a longer question.', citations: [], provider: 'none', grounded: false };
  if (!config.ai.embedEnabled) return { answer: 'Semantic search is disabled (AI_EMBED_ENABLED=false), so library Q&A is unavailable.', citations: [], provider: 'none', grounded: false };

  const k = Math.max(3, Math.min(8, opts.k ?? 6));
  const hits = await semanticSearch(q, { limit: k });
  if (!hits.length) return { answer: 'I could not find anything relevant in your library yet. Try rephrasing, or let the embedding backfill finish.', citations: [], provider: 'none', grounded: false };

  const citations: Citation[] = [];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const { title, link } = await resolve(h.sourceType, h.sourceId, h.content);
    citations.push({ n: i + 1, sourceType: h.sourceType, sourceId: h.sourceId, title, link, score: h.score });
  }

  // No chat model available → return retrieval only (still useful).
  if (getProvider().id === 'heuristic') {
    return { answer: 'AI synthesis needs a chat model (set AI_PROVIDER=ollama with a small model). Here are the most relevant passages from your library:', citations, provider: 'heuristic', grounded: false };
  }

  const context = hits.map((h, i) => `[${i + 1}] (${h.sourceType} · ${citations[i].title})\n${h.content}`).join('\n\n');
  const system = 'You are a precise tutor answering ONLY from the provided Praxis library passages. '
    + 'Use ONLY those passages; if they do not contain the answer, say so plainly rather than guessing. '
    + 'Cite every claim with its bracket number, e.g. [1], [2]. Be concise (1–3 short paragraphs). '
    + 'Never invent facts, APIs, commands, or numbers that are not in the passages.';
  const user = `Question: ${q}\n\nLibrary passages:\n${context}`;
  const r = await chatWithFallback([{ role: 'system', content: system }, { role: 'user', content: user }], { maxTokens: 650 });
  if (r.fellBack) return { answer: 'The AI is momentarily unavailable — here are the most relevant library passages instead.', citations, provider: 'heuristic', grounded: false };
  return { answer: r.text, citations, provider: r.provider, grounded: true };
}
