import { query } from '../db.js';
import { config } from '../config.js';
import { getProvider, providerStatus, MODELS, EmptyResponseError, type ChatMessage } from './provider.js';

/**
 * General-purpose chat: the plain "talk to the model" surface, with saved history.
 *
 * Deliberately does NOT use chatWithFallback(). That helper degrades a provider failure into a
 * canned HeuristicProvider sentence, which is right for a mentor hint (better a generic nudge than
 * a dead page) and wrong here in a way that is hard to undo: this transcript is PERSISTED. A
 * canned apology written into chat_messages as role='assistant' becomes indistinguishable from a
 * real answer the moment the page is reloaded — the exact "error path that renders as success"
 * shape, except now it is durable. So a failed turn is reported as a failure, the assistant row is
 * never written, and the user's own message is kept so a retry costs nothing.
 */

/** Turns kept as model context. Bounded twice — by count and by characters — because either one
 *  alone lets a long conversation grow past the model's window and get silently truncated by the
 *  backend, which reads to the user as the assistant "forgetting" the start of the chat. */
const CONTEXT_TURNS = 20;
const CONTEXT_CHARS = 24000;

const SYSTEM = `You are the assistant built into Praxis, a personal learning and competitive-programming dashboard. Answer whatever the user asks — this is a general-purpose conversation, not a support channel for the app. Be direct and concrete. Use markdown, and fenced code blocks with a language tag for code. If you are unsure of a fact, say so rather than inventing it.`;

export interface Conversation {
  id: number; title: string; createdAt: string; updatedAt: string; messageCount?: number;
}
export interface StoredMessage {
  id: number; role: 'user' | 'assistant'; content: string;
  provider: string | null; model: string | null; createdAt: string;
}

/** A conversation title from the first user turn: markdown punctuation stripped and all
 *  whitespace collapsed to a single line, then capped. Exported for tests only. */
export function deriveTitle(firstMessage: string): string {
  const line = String(firstMessage || '').replace(/[`*_#>]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!line) return 'New chat';
  return line.length > 60 ? line.slice(0, 57).trimEnd() + '…' : line;
}

/** Ownership check. Every read and write goes through this: without it, a conversation id is a
 *  guessable handle to another user's private transcript. Returns null when the caller does not
 *  own the row, which callers turn into a 404 (not a 403 — existence is itself information). */
async function ownedConversation(userId: number, id: number): Promise<Conversation | null> {
  if (!Number.isFinite(id)) return null;
  const r = await query<{ id: number; title: string; created_at: string; updated_at: string }>(
    'select id, title, created_at, updated_at from chat_conversations where id=$1 and user_id=$2', [id, userId]);
  const row = r.rows[0];
  return row ? { id: Number(row.id), title: row.title, createdAt: String(row.created_at), updatedAt: String(row.updated_at) } : null;
}

export async function listConversations(userId: number, limit = 100): Promise<Conversation[]> {
  const r = await query<{ id: number; title: string; created_at: string; updated_at: string; n: number }>(
    `select c.id, c.title, c.created_at, c.updated_at,
            (select count(*) from chat_messages m where m.conversation_id = c.id) as n
       from chat_conversations c
      where c.user_id = $1
      order by c.updated_at desc, c.id desc
      limit $2`, [userId, Math.max(1, Math.min(500, limit))]);
  return r.rows.map((x) => ({
    id: Number(x.id), title: x.title, createdAt: String(x.created_at), updatedAt: String(x.updated_at),
    messageCount: Number(x.n) || 0,
  }));
}

export async function createConversation(userId: number, title?: string): Promise<Conversation> {
  const t = deriveTitle(title || 'New chat');
  const r = await query<{ id: number }>(
    'insert into chat_conversations (user_id, title) values ($1,$2) returning id', [userId, t]);
  const id = Number(r.rows[0]?.id);
  const conv = await ownedConversation(userId, id);
  // The row was just inserted under this user, so a miss here means the insert did not take —
  // report that rather than handing back an id the next request will 404 on.
  if (!conv) throw new Error('the conversation could not be created (the insert reported no row)');
  return conv;
}

export async function renameConversation(userId: number, id: number, title: string): Promise<Conversation | null> {
  if (!(await ownedConversation(userId, id))) return null;
  const t = deriveTitle(title);
  await query('update chat_conversations set title=$1, updated_at=now() where id=$2 and user_id=$3', [t, id, userId]);
  return ownedConversation(userId, id);
}

export async function deleteConversation(userId: number, id: number): Promise<boolean> {
  if (!(await ownedConversation(userId, id))) return false;
  // Messages are deleted explicitly (no FK cascade in either dialect's schema) and FIRST, so a
  // failure here cannot leave orphaned rows behind a conversation that has already vanished.
  await query('delete from chat_messages where conversation_id=$1', [id]);
  await query('delete from chat_conversations where id=$1 and user_id=$2', [id, userId]);
  return true;
}

export async function getMessages(userId: number, id: number): Promise<{ conversation: Conversation; messages: StoredMessage[] } | null> {
  const conv = await ownedConversation(userId, id);
  if (!conv) return null;
  const r = await query<{ id: number; role: string; content: string; provider: string | null; model: string | null; created_at: string }>(
    'select id, role, content, provider, model, created_at from chat_messages where conversation_id=$1 order by id asc', [id]);
  return {
    conversation: conv,
    messages: r.rows.map((m) => ({
      id: Number(m.id), role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content,
      provider: m.provider, model: m.model, createdAt: String(m.created_at),
    })),
  };
}

async function insertMessage(conversationId: number, role: 'user' | 'assistant', content: string, provider?: string, model?: string): Promise<StoredMessage> {
  const r = await query<{ id: number }>(
    'insert into chat_messages (conversation_id, role, content, provider, model) values ($1,$2,$3,$4,$5) returning id',
    [conversationId, role, content, provider ?? null, model ?? null]);
  await query('update chat_conversations set updated_at=now() where id=$1', [conversationId]);
  return {
    id: Number(r.rows[0]?.id), role, content, provider: provider ?? null, model: model ?? null,
    createdAt: new Date().toISOString(),
  };
}

/** Trim history to the context budget, oldest-first dropped, keeping whole turns.
 *  Exported for tests only. */
export function withinBudget(history: StoredMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = [];
  let chars = 0;
  for (let i = history.length - 1; i >= 0 && kept.length < CONTEXT_TURNS; i--) {
    const m = history[i];
    if (chars + m.content.length > CONTEXT_CHARS && kept.length) break;
    kept.unshift({ role: m.role, content: m.content });
    chars += m.content.length;
  }
  return kept;
}

export type SendStatus = 'ok' | 'no-provider' | 'budget' | 'empty' | 'failed' | 'nothing-to-retry';

export interface TurnResult {
  conversation: Conversation;
  /** The question this turn answers. Null only for 'nothing-to-retry', where there wasn't one. */
  userMessage: StoredMessage | null;
  reply: StoredMessage | null;
  status: SendStatus;
  error?: string;
}

/**
 * Ask the model for the assistant turn that answers `userMessage`, with `prior` as context.
 *
 * Shared by a first attempt and by a retry so the two cannot drift. A retry that took its own code
 * path is a retry that can succeed where the original never could have, which turns a reproducible
 * provider fault into an "intermittent" one nobody can pin down.
 */
async function answerTurn(userId: number, conversationId: number, prior: StoredMessage[], userMessage: StoredMessage): Promise<TurnResult> {
  const fresh = (await ownedConversation(userId, conversationId))!;
  const fail = (status: SendStatus, error: string): TurnResult => ({ conversation: fresh, userMessage, reply: null, status, error });

  const st = providerStatus();
  if (st.provider === 'heuristic') {
    return fail('no-provider',
      `No chat model is configured — the effective provider is the offline "heuristic" stub, so nothing was asked.`
      + (st.configuredProvider === 'anthropic' && !st.keyConfigured
        ? ' The "anthropic" provider is selected but no API key is set.' : '')
      + ' Pick a provider and model in Settings, or set AI_PROVIDER in .env.');
  }
  if (st.dailyTokenBudget && st.cloudTokensUsedToday >= st.dailyTokenBudget) {
    return fail('budget',
      `The daily cloud AI budget is used up (${st.cloudTokensUsedToday} of ${st.dailyTokenBudget} tokens), so the message was not sent.`
      + ' Raise AI_DAILY_TOKEN_BUDGET or switch to a local model in Settings.');
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    ...withinBudget([...prior, userMessage]),
  ];

  try {
    const answer = (await getProvider().chat(messages, {
      // A chat turn is interactive: the chat model and the chat deadline, never the long
      // background-generation budget that makes a stalled turn look like a hang.
      model: MODELS.chat, maxTokens: 1600, temperature: 0.6, timeoutMs: config.ai.chatTimeoutMs,
    })).trim();
    if (!answer) throw new EmptyResponseError(st.provider, 'chat turn produced no text');
    const reply = await insertMessage(conversationId, 'assistant', answer, st.provider, st.model);
    return { conversation: (await ownedConversation(userId, conversationId))!, userMessage, reply, status: 'ok' };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.warn(`[chat] "${st.provider}" turn failed:`, detail);
    if (e instanceof EmptyResponseError) {
      return fail('empty',
        `The "${st.provider}" provider answered but returned no text. That is what a reasoning model does when its hidden thinking consumes the whole token budget —`
        + ' try again, or pick a non-reasoning chat model in Settings.');
    }
    return fail('failed', `The "${st.provider}" provider could not be reached (${detail}). Check the provider and endpoint in Settings.`);
  }
}

/**
 * Append a user turn and answer it.
 *
 * The user's message is committed BEFORE the model is called, so a provider failure never loses
 * what they typed — the transcript keeps the question and the UI offers a retry. `status` carries
 * which of the distinguishable outcomes occurred; the client renders an error banner rather than an
 * assistant bubble for any non-'ok', and nothing is persisted as an assistant turn.
 */
export async function sendMessage(userId: number, conversationId: number, content: string): Promise<TurnResult | null> {
  const conv = await ownedConversation(userId, conversationId);
  if (!conv) return null;

  const text = String(content || '').trim().slice(0, 16000);
  const prior = (await getMessages(userId, conversationId))!.messages;
  const userMessage = await insertMessage(conversationId, 'user', text);

  // First real turn names the conversation, the way every chat UI does. Only when the title is
  // still the placeholder — a user who renamed it must not have that overwritten.
  if (!prior.length && (conv.title === 'New chat' || !conv.title.trim())) {
    await query('update chat_conversations set title=$1 where id=$2 and user_id=$3', [deriveTitle(text), conversationId, userId]);
  }

  return answerTurn(userId, conversationId, prior, userMessage);
}

/**
 * Re-answer the trailing user turn after a failure.
 *
 * Deliberately NOT "post the same text again": the question is already saved, so re-posting would
 * append a second identical user message and leave a transcript showing the user asking twice for
 * one failure that was never theirs. Retry reuses the row that is already there.
 */
export async function retryLast(userId: number, conversationId: number): Promise<TurnResult | null> {
  const conv = await ownedConversation(userId, conversationId);
  if (!conv) return null;
  const all = (await getMessages(userId, conversationId))!.messages;
  const last = all[all.length - 1];
  // Nothing unanswered — usually a double-clicked Retry where the first click already succeeded.
  // Say so rather than asking the model the same question twice and storing two replies.
  if (!last || last.role !== 'user') {
    return { conversation: conv, userMessage: null, reply: null, status: 'nothing-to-retry',
      error: 'There is no unanswered message to retry — this conversation is already up to date.' };
  }
  return answerTurn(userId, conversationId, all.slice(0, -1), last);
}
