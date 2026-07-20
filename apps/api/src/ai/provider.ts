import { config } from '../config.js';

// ── Per-role model registry ─────────────────────────────────────────────────
// A single place mapping a *task* to a model id. Every call site picks a role, never a raw
// model string, so switching models (7–9B local → a large cloud model, or vice-versa) is an
// env-only change (AI_MODEL / AI_GEN_MODEL / AI_FAST_MODEL) with zero code edits. Combined with
// the provider abstraction below (AI_PROVIDER swaps the whole backend), the AI layer scales
// from a laptop model to a frontier model without touching feature code.
export const MODELS = {
  get chat() { return config.ai.model; },       // conversational: mentor, interview, ask
  get gen() { return config.ai.genModel; },     // heavy: lessons/labs/quizzes generation
  get fast() { return config.ai.fastModel; },   // tiny: classification, one-line notes
};

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string; }
export interface ChatOpts { maxTokens?: number; temperature?: number; json?: boolean; model?: string; timeoutMs?: number; }
export interface AIProvider {
  readonly id: string;
  chat(messages: ChatMessage[], opts?: ChatOpts): Promise<string>;
}

function withTimeout(ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TRANSIENT = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

/** POST JSON with 1 retry on transient errors (429/5xx/overloaded) — small local models and
 *  cloud APIs both hiccup transiently; one cheap retry turns most of those into successes. */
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
      // AbortError / network error: retry once.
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
      { model: opts.model ?? config.ai.model, max_tokens: opts.maxTokens ?? 1024, temperature: opts.temperature ?? 0.4, system, messages: rest },
      opts.timeoutMs ?? 120000) as { content?: { type?: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string };
    if (data.usage) addCloudUsage((data.usage.input_tokens ?? 0) + (data.usage.output_tokens ?? 0));
    if (data.stop_reason === 'max_tokens') console.warn('[ai] Anthropic response hit max_tokens — output may be truncated');
    let text = (data.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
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
    const data = await postJSON(`${config.ai.endpoint}/api/chat`, {}, {
      model: opts.model ?? config.ai.model, messages: msgs, stream: false,
      ...(opts.json ? { format: 'json' } : {}),
      options: { temperature: opts.temperature ?? 0.4, ...(opts.maxTokens ? { num_predict: opts.maxTokens } : {}) },
    }, opts.timeoutMs ?? config.ai.genTimeoutMs) as { message?: { content?: string } };
    return data.message?.content ?? '';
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
    const data = await postJSON(`${config.ai.endpoint}/v1/chat/completions`,
      config.ai.apiKey ? { authorization: `Bearer ${config.ai.apiKey}` } : {},
      { model: opts.model ?? config.ai.model, messages: msgs, max_tokens: opts.maxTokens ?? 1024, temperature: opts.temperature ?? 0.4,
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}) },
      opts.timeoutMs ?? config.ai.genTimeoutMs) as { choices?: { message?: { content?: string } }[]; usage?: { total_tokens?: number } };
    if (data.usage?.total_tokens) addCloudUsage(data.usage.total_tokens);
    const content = data.choices?.[0]?.message?.content;
    if (content == null) throw new Error('OpenAI-compat server returned no message content (empty choices or filtered response)');
    return content;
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
let activeId = '';
let effectiveId = '';
/** Resolve the configured provider, HONORING the local-only privacy policy: a self-hoster who
 *  declared local-only must never have private code/transcripts shipped to a cloud API. */
export function getProvider(): AIProvider {
  let want = config.ai.provider;
  if (config.ai.privacy === 'local-only' && want === 'anthropic') {
    // Contradictory config (cloud provider + local-only privacy): privacy wins.
    console.warn('[ai] AI_PRIVACY=local-only overrides AI_PROVIDER=anthropic — refusing cloud; using local/heuristic.');
    want = 'heuristic';
  }
  if (active && activeId === want) return active;
  activeId = want;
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
    const text = await primary.chat(messages, opts);
    if (isCloud(primary.id) && !opts?.json) addCloudUsage(estTokens(messages.map((m) => m.content).join(' ')) + estTokens(text));
    return { text, provider: primary.id, fellBack: false };
  } catch (err) {
    console.warn(`[ai] provider "${primary.id}" failed, degrading: ${(err as Error)?.message ?? err}`);
    // Do NOT echo the prompt (it may contain the private solution brief). Return a safe message.
    const fb = new HeuristicProvider();
    return { text: await fb.chat(), provider: fb.id, fellBack: primary.id !== fb.id };
  }
}

/** Generation helper: uses the heavier genModel and (optionally) JSON mode. Throws on failure
 *  so callers (generation jobs) can record the error — no silent heuristic fallback. */
export async function generate(system: string, user: string, opts: { json?: boolean; maxTokens?: number; temperature?: number; model?: string } = {}): Promise<string> {
  const provider = getProvider();
  if (provider.id === 'heuristic') throw new Error('Generation requires a real AI provider (set AI_PROVIDER=ollama or anthropic).');
  if (isCloud(provider.id) && cloudBudgetExceeded()) throw new Error('Daily AI token budget reached — cloud generation paused (raise AI_DAILY_TOKEN_BUDGET or use a local model).');
  return provider.chat(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    { json: opts.json, maxTokens: opts.maxTokens ?? 4096, temperature: opts.temperature ?? 0.5, model: opts.model ?? config.ai.genModel },
  );
}

/** Local embeddings via Ollama nomic-embed-text (independent of the chat provider). */
export async function embed(texts: string[]): Promise<number[][] | null> {
  if (!config.ai.embedEnabled) return null;
  const out: number[][] = [];
  for (const t of texts) {
    const { signal, done } = withTimeout(30000);
    try {
      const res = await fetch(`${config.ai.embedEndpoint}/api/embeddings`, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: config.ai.embedModel, prompt: t.slice(0, 8000) }),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { embedding: number[] };
      out.push(body.embedding);
    } catch { return null; } finally { done(); }
  }
  return out;
}

export async function embedOne(text: string): Promise<number[] | null> {
  const r = await embed([text]);
  return r ? r[0] : null;
}

export function providerStatus() {
  getProvider(); // resolve effectiveId (honors privacy)
  return {
    provider: config.ai.provider,
    effectiveProvider: effectiveId || config.ai.provider,
    model: config.ai.model,
    genModel: config.ai.genModel,
    endpoint: config.ai.provider === 'ollama' || config.ai.provider === 'openai-compatible' ? config.ai.endpoint : undefined,
    keyConfigured: config.ai.provider === 'anthropic' ? Boolean(config.ai.anthropicKey) : true,
    embeddings: config.ai.embedEnabled ? config.ai.embedModel : 'disabled',
    privacy: config.ai.privacy,
    dailyTokenBudget: config.ai.dailyTokenBudget || 0,
    cloudTokensUsedToday: cloudUsageToday(),
  };
}
