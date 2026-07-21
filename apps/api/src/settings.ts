import type { FastifyInstance } from 'fastify';
import { query } from './db.js';
import { upsert } from './dialect.js';
import { providerStatus, refreshRuntimeAi } from './ai/provider.js';
import { SUGGESTABLE_PLATFORMS, isSuggestable } from './ai/problemsets.js';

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
  /**
   * How suggestion slots are shared between the platforms the user has connected.
   *
   *   'equal'    — DEFAULT. Every connected platform gets an equal share of the slots. Not
   *                "the one you use most, first"; not "Codeforces, then the rest". Equal.
   *   'weighted' — the user assigns a priority per platform in `suggestWeights`.
   *
   * The default matters more than the feature: the product used to behave as though the user
   * had asked for a Codeforces-heavy diet when they had said nothing of the kind, so the
   * no-opinion case must be the even one.
   */
  suggestMode: 'equal' | 'weighted';
  /**
   * platform slug → relative priority, consulted ONLY when suggestMode is 'weighted'.
   *
   * A platform missing from the map weighs 1 (i.e. a normal share), so a user who only wants to
   * boost one site does not have to enumerate the others. Weight 0 excludes a platform outright.
   * Weights for platforms that are not connected are ignored rather than rejected — a stale
   * preference must never be able to empty someone's plan.
   */
  suggestWeights: Record<string, number>;
  /**
   * How many recent rated contests the contest analysis and the roadmap post-mortem cover
   * by default. Clamped 3..50 — below 3 there is no trend to read, above 50 the "recent"
   * framing stops being true. `GET /api/contests/analysis?limit=` overrides it per call.
   */
  analysisContestCount: number;
  /**
   * Runtime AI overrides — switch provider/model/endpoint from Settings WITHOUT editing .env and
   * restarting. Each resolves override-then-env: a non-empty value here wins over the boot-time
   * AI_* env; '' means "inherit the env value". `provider.ts#refreshRuntimeAi` loads these into a
   * sync cache that getProvider()/providerStatus() read.
   */
  /** '' (inherit AI_PROVIDER) or one of the known providers. Unknown non-empty values are rejected. */
  aiProvider: '' | 'heuristic' | 'ollama' | 'anthropic' | 'openai-compatible';
  /** Chat + generation model override. '' inherits AI_MODEL / AI_GEN_MODEL. */
  aiModel: string;
  /** Ollama / OpenAI-compatible base URL override. '' inherits AI_ENDPOINT. */
  aiEndpoint: string;
}

/** Providers accepted for the aiProvider override ('' additionally means "inherit env"). */
const AI_PROVIDERS = new Set(['heuristic', 'ollama', 'anthropic', 'openai-compatible']);

const DEFAULTS: AppSettings = {
  llmTagCrosscheck: false, aiAskLibrary: true, aiExplainBack: true,
  suggestMode: 'equal', suggestWeights: {}, analysisContestCount: 8,
  aiProvider: '', aiModel: '', aiEndpoint: '',
};

/** Bounds for analysisContestCount, shared with the write path and exposed to the UI. */
export const ANALYSIS_COUNT_MIN = 3;
export const ANALYSIS_COUNT_MAX = 50;

/** Coerce an incoming settings value to the type its default declares. */
function coerce<K extends keyof AppSettings>(k: K, raw: unknown): AppSettings[K] {
  if (k === 'analysisContestCount') {
    const n = Math.round(Number(raw));
    // A junk value must not silently become 0 contests — fall back to the default instead.
    if (!Number.isFinite(n)) return DEFAULTS.analysisContestCount as AppSettings[K];
    return Math.min(ANALYSIS_COUNT_MAX, Math.max(ANALYSIS_COUNT_MIN, n)) as AppSettings[K];
  }
  if (k === 'suggestMode') {
    return (String(raw ?? '').toLowerCase() === 'weighted' ? 'weighted' : 'equal') as AppSettings[K];
  }
  if (k === 'aiProvider') {
    // '' = inherit the AI_PROVIDER env. An unknown non-empty provider is rejected by coercing it
    // back to '' (inherit) rather than storing garbage that would resolve to nothing usable.
    const p = String(raw ?? '').trim().toLowerCase();
    return (p && AI_PROVIDERS.has(p) ? p : '') as AppSettings[K];
  }
  if (k === 'aiModel' || k === 'aiEndpoint') {
    // Free-form string overrides; '' inherits the env. Cap length so a hand-crafted PUT can't
    // stash an unbounded blob in the KV row.
    return String(raw ?? '').trim().slice(0, 256) as AppSettings[K];
  }
  if (k === 'suggestWeights') {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const out: Record<string, number> = {};
    for (const [slug, v] of Object.entries(src)) {
      const p = String(slug).trim().toLowerCase();
      if (!isSuggestable(p)) continue; // unknown slug → drop, never a write error
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) continue; // NaN/negative are not priorities
      out[p] = Math.min(n, 100); // capped: this is a priority dial, not a slot count
    }
    return out as AppSettings[K];
  }
  return Boolean(raw) as AppSettings[K];
}

/**
 * A stored value that no longer matches its default's shape (hand-edited row, older schema)
 * must not poison the rest of settings — re-coerce anything non-boolean through the same
 * validator the write path uses.
 */
function readTyped<K extends keyof AppSettings>(k: K, raw: unknown): AppSettings[K] {
  return typeof DEFAULTS[k] === 'boolean' ? (raw as AppSettings[K]) : coerce(k, raw);
}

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
      if (r.k in DEFAULTS) {
        const k = r.k as keyof AppSettings;
        (out as unknown as Record<string, unknown>)[k] = readTyped(k, readVal(r.v));
      }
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
    // Background-job health. The deep backfill spent its whole life failing on its first
    // query with every call site swallowing the rejection; surfacing the last outcome is
    // what makes a dead job noticeable instead of indistinguishable from an idle one.
    let backfill = null;
    try {
      const { getBackfillStatus } = await import('./tracker/backfill.js');
      backfill = await getBackfillStatus();
    } catch { /* ignore */ }
    return {
      settings, aiProvider, aiAvailable: aiProvider !== 'heuristic', crosscheckPending,
      jobs: { backfill },
      // The platform slugs suggestWeights may key on, so the UI never hardcodes the list.
      suggestablePlatforms: [...SUGGESTABLE_PLATFORMS],
      // Bounds for analysisContestCount, so the UI can render the right slider range.
      analysisContestBounds: { min: ANALYSIS_COUNT_MIN, max: ANALYSIS_COUNT_MAX },
    };
  });

  // Update one or more toggles. Only known keys are accepted.
  app.put('/api/settings', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<Record<keyof AppSettings, unknown>>;
    const changed: (keyof AppSettings)[] = [];
    for (const k of Object.keys(DEFAULTS) as (keyof AppSettings)[]) {
      // Coerce per key: settings are no longer all booleans, and a blanket Boolean() would
      // have turned a pinned-platform array into `true`.
      if (k in body) { await setSetting(k, coerce(k, body[k])); changed.push(k); }
    }
    // Turning cross-check on: kick a first batch in the background so the effect is visible soon.
    if (changed.includes('llmTagCrosscheck') && Boolean(body.llmTagCrosscheck)) {
      import('./tracker/enrich.js')
        .then(({ llmCrosscheckTags }) => llmCrosscheckTags(30))
        .catch(() => {});
    }
    // AI override changed: reload the sync cache so getProvider()/providerStatus() reflect the new
    // provider/model/endpoint on the very next call — no restart. Await so the response (which
    // echoes providerStatus via aiProvider on the next GET) is already consistent.
    if (changed.some((k) => k === 'aiProvider' || k === 'aiModel' || k === 'aiEndpoint')) {
      await refreshRuntimeAi();
    }
    const settings = await getSettings();
    return reply.send({ ok: true, settings });
  });
}
