import nodemailer from 'nodemailer';
import { config } from '../config.js';

export type Channel = 'telegram' | 'email' | 'console';

/** Send a Telegram message via the Bot API. Returns false if not configured. */
export async function sendTelegram(chatId: string, text: string): Promise<boolean> {
  if (!config.telegramBotToken || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

let transport: nodemailer.Transporter | null = null;
export async function sendEmail(to: string, subject: string, text: string): Promise<boolean> {
  if (!config.smtpUrl || !to) return false;
  try {
    transport ??= nodemailer.createTransport(config.smtpUrl);
    await transport.sendMail({ from: config.notifyFrom, to, subject, text });
    return true;
  } catch {
    return false;
  }
}

/** Deliver over the requested channels; console is the always-available fallback. */
export async function deliver(
  channels: Channel[],
  target: { telegramChatId?: string; email?: string },
  subject: string,
  text: string,
): Promise<Channel[]> {
  const delivered: Channel[] = [];
  for (const ch of channels) {
    if (ch === 'telegram' && target.telegramChatId && (await sendTelegram(target.telegramChatId, `<b>${subject}</b>\n${text}`))) delivered.push('telegram');
    else if (ch === 'email' && target.email && (await sendEmail(target.email, subject, text))) delivered.push('email');
  }
  if (delivered.length === 0) {
    // eslint-disable-next-line no-console
    console.log(`[notify:console] ${subject} — ${text}`);
    delivered.push('console');
  }
  return delivered;
}
