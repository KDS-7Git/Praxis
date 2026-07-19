import jwt from 'jsonwebtoken';
import { query } from '../db.js';
import { config } from '../config.js';
import { hashPassword, verifyPassword } from '../crypto.js';

export interface AuthResult { token: string; user: { id: number; email: string | null; displayName: string | null }; }

let demoUserId: number | null = null;
export function setDemoUserId(id: number) { demoUserId = id; }
export function getDemoUserId(): number | null { return demoUserId; }

export function signToken(userId: number): string {
  return jwt.sign({ uid: userId }, config.jwtSecret, { expiresIn: '30d' });
}

export function verifyToken(token: string): number | null {
  try {
    const payload = jwt.verify(token, config.jwtSecret) as { uid: number };
    return payload.uid;
  } catch {
    return null;
  }
}

export async function register(email: string, password: string, displayName?: string): Promise<AuthResult> {
  if (!email || !password || password.length < 8) {
    throw Object.assign(new Error('Email and a password of at least 8 characters are required.'), { statusCode: 400 });
  }
  const exists = await query('select 1 from users where email=$1', [email]);
  if (exists.rows.length) throw Object.assign(new Error('That email is already registered.'), { statusCode: 409 });
  const res = await query<{ id: number }>(
    `insert into users (email, password_hash, display_name) values ($1,$2,$3) returning id`,
    [email, hashPassword(password), displayName ?? null],
  );
  const id = res.rows[0].id;
  return { token: signToken(id), user: { id, email, displayName: displayName ?? null } };
}

export async function login(email: string, password: string): Promise<AuthResult> {
  const res = await query<{ id: number; password_hash: string; display_name: string | null }>(
    'select id, password_hash, display_name from users where email=$1', [email],
  );
  const row = res.rows[0];
  if (!row || !row.password_hash || !verifyPassword(password, row.password_hash)) {
    throw Object.assign(new Error('Invalid email or password.'), { statusCode: 401 });
  }
  return { token: signToken(row.id), user: { id: row.id, email, displayName: row.display_name } };
}

/**
 * Resolve the acting user for a request.
 * - demo mode: always the single demo user (no login needed).
 * - multi mode: require a valid Bearer token.
 */
export function resolveUserId(authHeader: string | undefined, selectedUser?: string | string[]): number | null {
  if (config.authMode === 'demo') {
    // Allow switching the active profile via a client-chosen id (no login in demo mode).
    const sel = Array.isArray(selectedUser) ? selectedUser[0] : selectedUser;
    const id = sel ? Number(sel) : NaN;
    return Number.isInteger(id) && id > 0 ? id : demoUserId;
  }
  if (!authHeader?.startsWith('Bearer ')) return null;
  return verifyToken(authHeader.slice(7));
}
