import { config } from '../config.js';

// ── Runtime (settings-driven) AI overrides ──────────────────────────────────
// The provider/model/endpoint are resolved override-then-env: a value set in Settings (persisted
// in app_settings) wins over the boot-time AI_* env, so an operator can switch heuristic ↔ ollama
// ↔ anthropic and change the model WITHOUT editing .env and restarting. Empty/unset overrides
// inherit the env value. The overrides are cached synchronously here (getProvider/providerStatus
// are sync and must never hit the DB); `refreshRuntimeAi()` reloads the cache from getSettings()
// — it runs once at boot and again whenever the AI settings are written.
const RUNTIME_PROVIDERS = new Set(['heuristic', 'ollama', 'anthropic', 'openai-compatible']);
let runtimeAi: { provider?: string; model?: string; genModel?: string; endpoint?: string } = {};

/** Reload the settings-driven AI overrides into the sync cache. Non-empty values only; a cleared
 *  override reverts that field to the env value. Safe to call before migrate (getSettings swallows
 *  a missing table and returns defaults, so nothing is overridden). */
export async function refreshRuntimeAi(): Promise<void> {
  try {
    // Dynamic import: settings.ts statically imports this module, so importing it statically here
    // would create a load-time cycle. The reference is only needed at call time.
    const { getSettings } = await import('../settings.js');
    const s = await getSettings();
    const next: typeof runtimeAi = {};
    const p = String(s.aiProvider ?? '').trim();
    if (p && RUNTIME_PROVIDERS.has(p)) next.provider = p;
    const m = String(s.aiModel ?? '').trim();
    if (m) { next.model = m; next.genModel = m; } // one model override drives chat + generation
    const e = String(s.aiEndpoint ?? '').trim();
    if (e) next.endpoint = e;
    runtimeAi = next;
  } catch { /* settings unreachable → keep whatever the cache/env already resolves to */ }
}

// Effective (override-then-env) reads. Provider classes, getProvider() and providerStatus() all go
// through these so a settings change takes effect on the very next call.
const effProvider = (): string => runtimeAi.provider ?? config.ai.provider;
const effModel = (): string => runtimeAi.model ?? config.ai.model;
const effGenModel = (): string => runtimeAi.genModel ?? config.ai.genModel;
const effEndpoint = (): string => runtimeAi.endpoint ?? config.ai.endpoint;
/**
 * The fast/tiny-task model. Unlike chat and gen it has no dedicated Settings field, but it must
 * still follow a model override — otherwise switching the model in Settings silently left every
 * "fast" call pointed at the boot-time AI_MODEL, which on a fresh install is the CLOUD default
 * `claude-fable-5`. Asking a local Ollama server for a model it has never heard of fails the call
 * outright, which is one of the ways `AI_PROVIDER=ollama` looked like it "wasn't captured".
 * AI_FAST_MODEL still wins when it is set explicitly, since that is a deliberate per-role choice.
 */
const effFastModel = (): string =>
  (process.env.AI_FAST_MODEL?.trim() ? config.ai.fastModel : (runtimeAi.model ?? config.ai.fastModel));

// ── Per-role model registry ─────────────────────────────────────────────────
// A single place mapping a *task* to a model id. Every call site picks a role, never a raw
// model string, so switching models (7–9B local → a large cloud model, or vice-versa) is a
// settings/env-only change with zero code edits. Combined with the provider abstraction below
// (AI_PROVIDER / the aiProvider override swaps the whole backend), the AI layer scales from a
// laptop model to a frontier model without touching feature code.
export const MODELS = {
  get chat() { return effModel(); },            // conversational: mentor, interview, ask
  get gen() { return effGenModel(); },          // heavy: lessons/labs/quizzes generation
  get fast() { return effFastModel(); },        // tiny: classification, one-line notes
};

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string; }
export interface ChatOpts { maxTokens?: number; temperature?: number; json?: boolean; model?: string; timeoutMs?: number; }
export interface AIProvider {
  readonly id: string;
  chat(messages: ChatMessage[], opts?: ChatOpts): Promise<string>;
}

/**
 * Raised when a provider connects, answers, and yet produces no usable text.
 *
 * This is NOT a hypothetical. A reasoning model (Qwen3, DeepSeek-R1, gpt-oss…) served by Ollama
 * splits its output into `message.thinking` and `message.content`, and `num_predict` caps the two
 * together. A conversational call like the mentor's (`maxTokens: 400`) therefore spends its whole
 * budget on the hidden chain-of-thought, stops with `done_reason:"length"`, and returns
 * `content: ""` — a 200 OK carrying nothing. Because that is not an exception, every caller
 * treated it as a successful answer and rendered an empty bubble: the "AI is frozen" report.
 *
 * Making it an error is the point: `chatWithFallback` degrades to a real heuristic answer and
 * `generate()` lets the generation job record a failure, instead of both silently succeeding
 * with "". `think: false` (set below) prevents it for models that honour the flag; this guards
 * the rest — a truncated answer, a filtered response, or a server that ignores the flag.
 */
export class EmptyResponseError extends Error {
  constructor(providerId: string, detail = '') {
    super(`AI provider "${providerId}" returned an empty response${detail ? ` (${detail})` : ''}`);
    this.name = 'EmptyResponseError';
  }
}

function withTimeout(ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TRANSIENT = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

/** POST JSON with 1 retry on transient errors (429/5xx/overloaded) — small local models and
 *  cloud APIs both hiccup transiently; one cheap retry turns most of those into successes.
 *
 *  A TIMEOUT is deliberately NOT retried. Retrying an abort doubles the worst-case latency
 *  (a 300 s generation timeout became a 600 s request with the browser still spinning), and a
 *  model that just failed to answer within its budget will not answer faster the second time.
 *  Genuine network blips — connection refused/reset, DNS — are still worth one retry. */
async function postJSON(url: string, headers: Record<string, string>, payload: unknown, timeoutMs: number): Promise<any> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { signal, done } = withTimeout(timeoutMs);
    try {
      const res = await fetch(url, { method: 'POST', signal, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        if (TRANSIENT.has(res.status) && attempt === 0) { lastErr = new Error(`${res.status}: ${bodyText.slice(0, 300)}`); done(); await sleep(600); continue; }
        throw new Error(`${res.status}: ${bodyText.slice(0, 500)}`);
      }
      return await res.json();
    } catch (e) {
      lastErr = e;
      // The deadline already expired — surface it now instead of spending it twice.
      if (signal.aborted) {
        throw new Error(`AI request timed out after ${timeoutMs} ms`);
      }
      if (attempt === 0) { done(); await sleep(400); continue; }
      throw e;
    } finally { done(); }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ── Daily cloud-spend guard (approximate; local providers are free so are never counted) ────
let usage = { day: '', tokens: 0 };
const today = () => new Date().toISOString().slice(0, 10);
function rollDay() { if (usage.day !== today()) usage = { day: today(), tokens: 0 }; }
export function addCloudUsage(tokens: number) { rollDay(); usage.tokens += Math.max(0, tokens); }
export function cloudBudgetExceeded(): boolean {
  const budget = config.ai.dailyTokenBudget;
  if (!budget || budget <= 0) return false; // 0 = unlimited
  rollDay();
  return usage.tokens >= budget;
}
export function cloudUsageToday() { rollDay(); return usage.tokens; }
const estTokens = (s: string) => Math.ceil((s || '').length / 4);
const isCloud = (id: string) => id === 'anthropic' || id === 'openai-compatible';

// ── Cloud: Anthropic (Claude) ────────────────────────────────────────────────
class AnthropicProvider implements AIProvider {
  id = 'anthropic';
  async chat(messages: ChatMessage[], opts: ChatOpts = {}): Promise<string> {
    let system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const rest = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content }));
    // JSON enforcement: instruct + prefill the assistant turn with '{' so even a terse model
    // returns bare JSON (no markdown fences → no wasted repair generation).
    if (opts.json) {
      system += '\n\nRespond with ONLY a single valid JSON value. No prose, no markdown code fences.';
      rest.push({ role: 'assistant', content: '{' });
    }
    const data = await postJSON('https://api.anthropic.com/v1/messages',
      { 'x-api-key': config.ai.anthropicKey, 'anthropic-version': '2023-06-01' },
      { model: opts.model ?? effModel(), max_tokens: opts.maxTokens ?? 1024, temperature: opts.temperature ?? 0.4, system, messages: rest },
      opts.timeoutMs ?? 120000) as { content?: { type?: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string };
    if (data.usage) addCloudUsage((data.usage.input_tokens ?? 0) + (data.usage.output_tokens ?? 0));
    if (data.stop_reason === 'max_tokens') console.warn('[ai] Anthropic response hit max_tokens — output may be truncated');
    let text = (data.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
    if (!text.trim()) throw new EmptyResponseError('anthropic', `stop_reason=${data.stop_reason ?? 'unknown'}`);
    if (opts.json) text = '{' + text; // re-attach the prefilled brace
    return text;
  }
}

// ── Local: Ollama (Qwen etc. on the LAN) — the small-model-first default ─────
class OllamaProvider implements AIProvider {
  id = 'ollama';
  async chat(messages: ChatMessage[], opts: ChatOpts = {}): Promise<string> {
    const msgs = messages.map((m) => ({ role: m.role, content: m.content }));
    // Small local models follow JSON far more reliably when the instruction is explicit AND
    // the runtime is constrained to JSON output — do both.
    if (opts.json && msgs.length && msgs[0].role === 'system') {
      msgs[0] = { ...msgs[0], content: msgs[0].content + '\n\nOutput ONLY valid JSON, nothing else.' };
    }
    const data = await postJSON(`${effEndpoint()}/api/chat`, {}, {
      model: opts.model ?? effModel(), messages: msgs, stream: false,
      ...(opts.json ? { format: 'json' } : {}),
      // Reasoning models (Qwen3.x, DeepSeek-R1, gpt-oss…) emit a hidden chain-of-thought into
      // `message.thinking`, and num_predict budgets thinking + content TOGETHER. At the token
      // caps these features use (mentor 400, interviewer 220) the think block consumed the whole
      // budget and `content` came back EMPTY — the reported "mentor freezes / says nothing".
      // Ollama accepts `think:false` on non-reasoning models too (verified against qwen2.5-coder),
      // so it is safe to send unconditionally. AI_THINKING=true re-enables reasoning for operators
      // running a big model with generous caps who want the extra quality.
      ...(config.ai.thinking ? {} : { think: false }),
      options: { temperature: opts.temperature ?? 0.4, ...(opts.maxTokens ? { num_predict: opts.maxTokens } : {}) },
    }, opts.timeoutMs ?? config.ai.genTimeoutMs) as {
      message?: { content?: string; thinking?: string }; done_reason?: string;
    };
    const content = (data.message?.content ?? '').trim();
    if (content) return content;
    // Empty content with a think block present = the budget went to reasoning. Salvage the
    // thinking text rather than showing the user nothing: a reasoning trace is imperfect prose
    // but it is on-topic and vastly better than a blank bubble. Truncation is the other case.
    const thinking = (data.message?.thinking ?? '').trim();
    if (thinking) {
      console.warn(`[ai] ollama returned only a reasoning trace (done_reason=${data.done_reason ?? '?'}); using it as the answer. Raise maxTokens or keep AI_THINKING off.`);
      return thinking;
    }
    throw new EmptyResponseError('ollama', `done_reason=${data.done_reason ?? 'unknown'}`);
  }
}

// ── Any OpenAI-compatible server (vLLM / LM Studio / llama.cpp / OpenRouter…) ─
class OpenAICompatProvider implements AIProvider {
  id = 'openai-compatible';
  async chat(messages: ChatMessage[], opts: ChatOpts = {}): Promise<string> {
    const msgs = messages.map((m) => ({ role: m.role, content: m.content }));
    if (opts.json && msgs.length && msgs[0].role === 'system') {
      msgs[0] = { ...msgs[0], content: msgs[0].content + '\n\nOutput ONLY valid JSON, nothing else.' };
    }
    const data = await postJSON(`${effEndpoint()}/v1/chat/completions`,
      config.ai.apiKey ? { authorization: `Bearer ${config.ai.apiKey}` } : {},
      { model: opts.model ?? effModel(), messages: msgs, max_tokens: opts.maxTokens ?? 1024, temperature: opts.temperature ?? 0.4,
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}) },
      opts.timeoutMs ?? config.ai.genTimeoutMs) as {
        choices?: { message?: { content?: string; reasoning_content?: string }; finish_reason?: string }[];
        usage?: { total_tokens?: number };
      };
    if (data.usage?.total_tokens) addCloudUsage(data.usage.total_tokens);
    const content = data.choices?.[0]?.message?.content;
    if (content == null) throw new Error('OpenAI-compat server returned no message content (empty choices or filtered response)');
    // Same reasoning-model trap as Ollama: some OpenAI-compatible servers (vLLM with a reasoning
    // parser, LM Studio) split thinking out into reasoning_content and can return content:"".
    const text = content.trim();
    if (text) return text;
    const reasoning = (data.choices?.[0]?.message?.reasoning_content ?? '').trim();
    if (reasoning) return reasoning;
    throw new EmptyResponseError('openai-compatible', `finish_reason=${data.choices?.[0]?.finish_reason ?? 'unknown'}`);
  }
}

// ── Offline heuristic — no key, no network. Always-available last resort. ────
// IMPORTANT: never echo the prompt back — prompts may embed the private solution brief.
class HeuristicProvider implements AIProvider {
  id = 'heuristic';
  async chat(): Promise<string> {
    return '⚠️ The AI provider is unavailable right now. Configure a local model (AI_PROVIDER=ollama with a small 7–9B model) or a cloud key, then try again.';
  }
}

let active: AIProvider | null = null;
let activeSig = '';
let effectiveId = '';
/** Resolve the effective (override-then-env) provider, HONORING the local-only privacy policy: a
 *  self-hoster who declared local-only must never have private code/transcripts shipped to a cloud
 *  API. The resolved instance is cached against a signature of provider+model+endpoint, so a
 *  Settings change to ANY of them invalidates the cache and takes effect on the next call — no
 *  restart. Stays synchronous (never hits the DB); overrides are read from the runtimeAi cache. */
export function getProvider(): AIProvider {
  let want = effProvider();
  if (config.ai.privacy === 'local-only' && want === 'anthropic') {
    // Contradictory config (cloud provider + local-only privacy): privacy wins.
    console.warn('[ai] AI_PRIVACY=local-only overrides the anthropic provider — refusing cloud; using local/heuristic.');
    want = 'heuristic';
  }
  const sig = `${want}|${effModel()}|${effEndpoint()}`;
  if (active && activeSig === sig) return active;
  activeSig = sig;
  if (want === 'anthropic' && config.ai.anthropicKey) active = new AnthropicProvider();
  else if (want === 'ollama') active = new OllamaProvider();
  else if (want === 'openai-compatible') active = new OpenAICompatProvider();
  else active = new HeuristicProvider();
  effectiveId = active.id;
  return active;
}

export async function chatWithFallback(messages: ChatMessage[], opts?: ChatOpts): Promise<{ text: string; provider: string; fellBack: boolean }> {
  const primary = getProvider();
  // Cost guard: once the daily cloud budget is hit, do not make paid calls.
  if (isCloud(primary.id) && cloudBudgetExceeded()) {
    return { text: '⚠️ The daily AI budget has been reached. Cloud AI is paused until tomorrow (raise AI_DAILY_TOKEN_BUDGET or switch to a local model to continue).', provider: 'budget', fellBack: true };
  }
  try {
    const text = await primary.chat(messages, { timeoutMs: config.ai.chatTimeoutMs, ...opts });
    // A blank answer is a FAILURE, not a success. Providers already throw EmptyResponseError, but
    // a whitespace-only reply from any future backend must degrade the same way rather than
    // reaching the UI as an empty chat bubble.
    if (!text.trim()) throw new EmptyResponseError(primary.id, 'blank text');
    if (isCloud(primary.id) && !opts?.json) addCloudUsage(estTokens(messages.map((m) => m.content).join(' ')) + estTokens(text));
    return { text, provider: primary.id, fellBack: false };
  } catch (err) {
    console.warn(`[ai] provider "${primary.id}" failed, degrading: ${(err as Error)?.message ?? err}`);
    // Do NOT echo the prompt (it may contain the private solution brief). Return a safe message.
    const fb = new HeuristicProvider();
    return { text: await fb.chat(), provider: fb.id, fellBack: primary.id !== fb.id };
  }
}

/** Multi-turn chat that THROWS on failure, so an interactive caller's own fallback runs.
 *
 *  `generate()` collapses everything into one system + one user message, which is right for
 *  one-shot generation but wrong for a conversation: a model handed its own prior questions as
 *  flattened text has no structural record of having asked them, and small local models then
 *  repeat themselves. This preserves real alternating roles. Unlike `chatWithFallback` it does
 *  not silently substitute the heuristic provider — the caller decides what a failure means. */
export async function chat(messages: ChatMessage[], opts: ChatOpts = {}): Promise<string> {
  const provider = getProvider();
  if (provider.id === 'heuristic') throw new Error('Chat requires a real AI provider (set AI_PROVIDER=ollama or anthropic).');
  if (isCloud(provider.id) && cloudBudgetExceeded()) throw new Error('Daily AI token budget reached — cloud chat paused.');
  const text = await provider.chat(messages, {
    maxTokens: opts.maxTokens ?? 1024,
    temperature: opts.temperature ?? 0.5,
    model: opts.model ?? effModel(),
    timeoutMs: opts.timeoutMs,
    json: opts.json,
  });
  if (!text.trim()) throw new EmptyResponseError(provider.id, 'chat() produced no text');
  if (isCloud(provider.id) && !opts.json) {
    addCloudUsage(estTokens(messages.map((m) => m.content).join(' ')) + estTokens(text));
  }
  return text;
}

/** Generation helper: uses the heavier genModel and (optionally) JSON mode. Throws on failure
 *  so callers (generation jobs) can record the error — no silent heuristic fallback. */
export async function generate(
  system: string,
  user: string,
  opts: { json?: boolean; maxTokens?: number; temperature?: number; model?: string; timeoutMs?: number } = {},
): Promise<string> {
  const provider = getProvider();
  if (provider.id === 'heuristic') throw new Error('Generation requires a real AI provider (set AI_PROVIDER=ollama or anthropic).');
  if (isCloud(provider.id) && cloudBudgetExceeded()) throw new Error('Daily AI token budget reached — cloud generation paused (raise AI_DAILY_TOKEN_BUDGET or use a local model).');
  const text = await provider.chat(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    {
      json: opts.json, maxTokens: opts.maxTokens ?? 4096, temperature: opts.temperature ?? 0.5,
      model: opts.model ?? effGenModel(),
      // Interactive callers (the interviewer, Explain-Back) pass the chat deadline; background
      // generation jobs omit it and keep the long one.
      timeoutMs: opts.timeoutMs,
    },
  );
  // A blank string is a FAILURE, not an answer — see EmptyResponseError. Throwing here means a
  // generation job records an error and an interactive caller's catch-block fallback actually runs,
  // instead of both quietly shipping "" to the user.
  if (!text.trim()) throw new EmptyResponseError(provider.id, 'generate() produced no text');
  return text;
}

/** Local embeddings via Ollama nomic-embed-text (independent of the chat provider). */
export async function embed(texts: string[]): Promise<number[][] | null> {
  if (!config.ai.embedEnabled) return null;
  const out: number[][] = [];
  for (const t of texts) {
    // One retry, because a lone flake here is not a lone flake to the user: Ask the Library turns
    // a null into "the embedding backend did not answer — check your endpoint", which is alarming
    // and wrong when the real cause was Ollama swapping the chat model off the GPU for a few
    // seconds. Observed live: three questions in a row succeeded, the middle one did not.
    let vec: number[] | null = null, lastErr = '';
    for (let attempt = 0; attempt < 2 && !vec; attempt++) {
      const { signal, done } = withTimeout(30000);
      try {
        const res = await fetch(`${config.ai.embedEndpoint}/api/embeddings`, {
          method: 'POST', signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: config.ai.embedModel, prompt: t.slice(0, 8000) }),
        });
        if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
        const body = (await res.json()) as { embedding: number[] };
        // A 200 carrying no usable vector is a failure too, not an empty embedding to store.
        if (Array.isArray(body.embedding) && body.embedding.length) vec = body.embedding;
        else lastErr = 'response contained no embedding';
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      } finally { done(); }
    }
    if (!vec) { console.warn(`[embed] ${config.ai.embedModel} failed after 2 attempts: ${lastErr}`); return null; }
    out.push(vec);
  }
  return out;
}

export async function embedOne(text: string): Promise<number[] | null> {
  const r = await embed([text]);
  return r ? r[0] : null;
}

export function providerStatus() {
  getProvider(); // resolve effectiveId (honors privacy + key availability)
  const configuredProvider = config.ai.provider;     // raw boot-time env
  const want = effProvider();                         // override-then-env, before privacy/key gating
  const effective = effectiveId || want;              // what will ACTUALLY be used
  const source: 'settings' | 'env' = runtimeAi.provider ? 'settings' : 'env';
  const endpoint = effEndpoint();
  return {
    // `provider` is the EFFECTIVE resolved id (e.g. anthropic selected but keyless → heuristic).
    provider: effective,
    effectiveProvider: effective,        // kept for backward compat (was already returned)
    configuredProvider,                  // the raw AI_PROVIDER env value
    source,                              // 'settings' when the aiProvider override is active
    model: effModel(),
    genModel: effGenModel(),
    endpoint: effective === 'ollama' || effective === 'openai-compatible' ? endpoint : undefined,
    keyConfigured: want === 'anthropic' ? Boolean(config.ai.anthropicKey) : true,
    embeddings: config.ai.embedEnabled ? config.ai.embedModel : 'disabled',
    privacy: config.ai.privacy,
    dailyTokenBudget: config.ai.dailyTokenBudget || 0,
    cloudTokensUsedToday: cloudUsageToday(),
  };
}
