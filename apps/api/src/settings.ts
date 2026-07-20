import type { FastifyInstance } from 'fastify';
import { query } from './db.js';
import { upsert } from './dialect.js';
import { providerStatus } from './ai/provider.js';

/**
 * App-wide settings — global (user-independent) toggles persisted in the `app_settings`
 * KV table. Problems (and their tags) are shared across all profiles, so tagging policy
 * lives here rather than in per-user settings.
 */
export interface AppSettings {
  /** Run the GPU-heavy LLM tag cross-check over already-tagged solved problems. Off by default. */
  llmTagCrosscheck: boolean;
  /** AI feature: "Ask the Library" grounded RAG Q&A over your content. On by default; toggle off to cut AI usage. */
  aiAskLibrary: boolean;
  /** AI feature: "Explain-Back" Feynman check that grades your own-words explanations. On by default. */
  aiExplainBack: boolean;
}

const DEFAULTS: AppSettings = { llmTagCrosscheck: false, aiAskLibrary: true, aiExplainBack: true };

/** JSON columns come back parsed (pg jsonb / mysql json) but tolerate a raw string too. */
function readVal(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
}

export async function getSettings(): Promise<AppSettings> {
  const out: AppSettings = { ...DEFAULTS };
  try {
    const res = await query<{ k: string; v: unknown }>('select k, v from app_settings');
    for (const r of res.rows) {
      if (r.k in DEFAULTS) (out as unknown as Record<string, unknown>)[r.k] = readVal(r.v);
    }
  } catch { /* table missing pre-migrate — fall back to defaults */ }
  return out;
}

export async function getSetting<K extends keyof AppSettings>(k: K): Promise<AppSettings[K]> {
  return (await getSettings())[k];
}

export async function setSetting<K extends keyof AppSettings>(k: K, v: AppSettings[K]): Promise<void> {
  // Stringify so the value binds as JSON text into the jsonb/json column regardless of dialect.
  await query(
    `insert into app_settings (k, v) values ($1, $2) ${upsert('k', 'v=excluded.v, updated_at=now()', 'v=values(v), updated_at=now()')}`,
    [k, JSON.stringify(v)],
  );
}

export async function settingsRoutes(app: FastifyInstance) {
  // Whole settings blob + context the UI needs (whether a real model is available, backlog size).
  app.get('/api/settings', async () => {
    const settings = await getSettings();
    let aiProvider = 'heuristic';
    try { aiProvider = providerStatus().provider; } catch { /* ignore */ }
    let crosscheckPending = 0;
    try {
      const { crosscheckPendingCount } = await import('./tracker/enrich.js');
      crosscheckPending = await crosscheckPendingCount();
    } catch { /* ignore */ }
    return { settings, aiProvider, aiAvailable: aiProvider !== 'heuristic', crosscheckPending };
  });

  // Update one or more toggles. Only known keys are accepted.
  app.put('/api/settings', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<Record<keyof AppSettings, unknown>>;
    const changed: (keyof AppSettings)[] = [];
    for (const k of Object.keys(DEFAULTS) as (keyof AppSettings)[]) {
      if (k in body) { await setSetting(k, Boolean(body[k]) as AppSettings[typeof k]); changed.push(k); }
    }
    // Turning cross-check on: kick a first batch in the background so the effect is visible soon.
    if (changed.includes('llmTagCrosscheck') && Boolean(body.llmTagCrosscheck)) {
      import('./tracker/enrich.js')
        .then(({ llmCrosscheckTags }) => llmCrosscheckTags(30))
        .catch(() => {});
    }
    const settings = await getSettings();
    return reply.send({ ok: true, settings });
  });
}
