import { config } from '../config.js';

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

// ── Cloud: Anthropic (Claude) ────────────────────────────────────────────────
class AnthropicProvider implements AIProvider {
  id = 'anthropic';
  async chat(messages: ChatMessage[], opts: ChatOpts = {}): Promise<string> {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const rest = messages.filter((m) => m.role !== 'system');
    const { signal, done } = withTimeout(opts.timeoutMs ?? 120000);
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', 'x-api-key': config.ai.anthropicKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: opts.model ?? config.ai.model, max_tokens: opts.maxTokens ?? 1024,
          temperature: opts.temperature ?? 0.4, system,
          messages: rest.map((m) => ({ role: m.role, content: m.content })),
        }),
      });
      if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
      const body = (await res.json()) as { content: { text: string }[] };
      return body.content.map((c) => c.text).join('');
    } finally { done(); }
  }
}

// ── Local: Ollama (Qwen etc. on the LAN) ─────────────────────────────────────
class OllamaProvider implements AIProvider {
  id = 'ollama';
  async chat(messages: ChatMessage[], opts: ChatOpts = {}): Promise<string> {
    const { signal, done } = withTimeout(opts.timeoutMs ?? config.ai.genTimeoutMs);
    try {
      const res = await fetch(`${config.ai.endpoint}/api/chat`, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: opts.model ?? config.ai.model, messages, stream: false,
          ...(opts.json ? { format: 'json' } : {}),
          options: { temperature: opts.temperature ?? 0.4, ...(opts.maxTokens ? { num_predict: opts.maxTokens } : {}) },
        }),
      });
      if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
      const body = (await res.json()) as { message: { content: string } };
      return body.message.content;
    } finally { done(); }
  }
}

// ── Any OpenAI-compatible server ─────────────────────────────────────────────
class OpenAICompatProvider implements AIProvider {
  id = 'openai-compatible';
  async chat(messages: ChatMessage[], opts: ChatOpts = {}): Promise<string> {
    const { signal, done } = withTimeout(opts.timeoutMs ?? config.ai.genTimeoutMs);
    try {
      const res = await fetch(`${config.ai.endpoint}/v1/chat/completions`, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.ai.apiKey}` },
        body: JSON.stringify({
          model: opts.model ?? config.ai.model, messages, max_tokens: opts.maxTokens ?? 1024,
          temperature: opts.temperature ?? 0.4, ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
        }),
      });
      if (!res.ok) throw new Error(`OpenAI-compat ${res.status}`);
      const body = (await res.json()) as { choices: { message: { content: string } }[] };
      return body.choices[0].message.content;
    } finally { done(); }
  }
}

// ── Offline heuristic — no key, no network. Always-available fallback. ───────
class HeuristicProvider implements AIProvider {
  id = 'heuristic';
  async chat(messages: ChatMessage[]): Promise<string> {
    const last = messages[messages.length - 1];
    return last?.content ?? 'No hint available.';
  }
}

let active: AIProvider | null = null;
let activeId = '';
export function getProvider(): AIProvider {
  const want = config.ai.provider;
  if (active && activeId === want) return active;
  activeId = want;
  if (want === 'anthropic' && config.ai.anthropicKey) active = new AnthropicProvider();
  else if (want === 'ollama') active = new OllamaProvider();
  else if (want === 'openai-compatible') active = new OpenAICompatProvider();
  else active = new HeuristicProvider();
  return active;
}

export async function chatWithFallback(messages: ChatMessage[], opts?: ChatOpts): Promise<{ text: string; provider: string; fellBack: boolean }> {
  const primary = getProvider();
  try {
    const text = await primary.chat(messages, opts);
    return { text, provider: primary.id, fellBack: false };
  } catch {
    const fb = new HeuristicProvider();
    return { text: await fb.chat(messages), provider: fb.id, fellBack: primary.id !== fb.id };
  }
}

/** Generation helper: uses the heavier genModel and (optionally) JSON mode. Throws on failure
 *  so callers (generation jobs) can record the error — no silent heuristic fallback. */
export async function generate(system: string, user: string, opts: { json?: boolean; maxTokens?: number; temperature?: number } = {}): Promise<string> {
  const provider = getProvider();
  if (provider.id === 'heuristic') throw new Error('Generation requires a real AI provider (set AI_PROVIDER=ollama or anthropic).');
  return provider.chat(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    { json: opts.json, maxTokens: opts.maxTokens ?? 4096, temperature: opts.temperature ?? 0.5, model: config.ai.genModel },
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
  return {
    provider: config.ai.provider,
    model: config.ai.model,
    genModel: config.ai.genModel,
    endpoint: config.ai.provider === 'ollama' || config.ai.provider === 'openai-compatible' ? config.ai.endpoint : undefined,
    keyConfigured: config.ai.provider === 'anthropic' ? Boolean(config.ai.anthropicKey) : true,
    embeddings: config.ai.embedEnabled ? config.ai.embedModel : 'disabled',
    privacy: config.ai.privacy,
  };
}
