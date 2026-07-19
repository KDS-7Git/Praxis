import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config } from './config.js';
import { dialect } from './dialect.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ISO_DT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/;

/** Coerce a JS value into something the driver can bind safely (JSON cols, dates, buffers). */
function coerce(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (Buffer.isBuffer(v) || v instanceof Date) return v;
  if (typeof v === 'string') return ISO_DT.test(v) ? new Date(v) : v;
  if (Array.isArray(v) || typeof v === 'object') return JSON.stringify(v);
  return v;
}

export interface QueryResult<T = any> { rows: T[]; rowCount: number; }

// ── MySQL driver ─────────────────────────────────────────────────────────────
let mysqlPool: import('mysql2/promise').Pool | null = null;
async function mysqlQuery<T>(text: string, params: unknown[]): Promise<QueryResult<T>> {
  const mysql = await import('mysql2/promise');
  if (!mysqlPool) {
    mysqlPool = mysql.createPool({ uri: config.databaseUrl, timezone: 'Z', connectionLimit: 10, charset: 'utf8mb4', supportBigNumbers: true });
    // Make MySQL now()/current_timestamp return UTC so they line up with JS-stored UTC dates.
    mysqlPool.on('connection', (c: any) => c.query("SET time_zone='+00:00'"));
  }
  const bound: unknown[] = [];
  let sql = text.replace(/\$(\d+)/g, (_m, d) => { bound.push(coerce(params[Number(d) - 1])); return '?'; });
  let returningCol: string | null = null;
  const rm = sql.match(/\breturning\s+([a-zA-Z_][\w]*)\s*;?\s*$/i);
  if (rm) { returningCol = rm[1]; sql = sql.slice(0, rm.index); }
  const [result] = await mysqlPool.query(sql, bound);
  if (Array.isArray(result)) return { rows: result as T[], rowCount: (result as unknown[]).length };
  const ok = result as import('mysql2').ResultSetHeader;
  if (returningCol) return { rows: ok.insertId ? ([{ [returningCol]: ok.insertId }] as unknown as T[]) : [], rowCount: ok.affectedRows };
  return { rows: [], rowCount: ok.affectedRows };
}

// ── Postgres driver ──────────────────────────────────────────────────────────
let pgPool: any = null;
async function pgQuery<T>(text: string, params: unknown[]): Promise<QueryResult<T>> {
  const pg = (await import('pg')).default;
  pgPool ??= new pg.Pool({ connectionString: config.databaseUrl });
  const res = await pgPool.query(text, params.map(coerce));
  // A simple-protocol query whose text holds MULTIPLE statements (e.g. a whole migration
  // file) resolves to an ARRAY of per-statement results — where `res.rows` is undefined.
  // Surface the last result that carries rows so migrate() doesn't crash on it.
  if (Array.isArray(res)) {
    const withRows = [...res].reverse().find((r) => r && r.rows !== undefined);
    return { rows: (withRows?.rows ?? []) as T[], rowCount: withRows?.rowCount ?? (withRows?.rows?.length ?? 0) };
  }
  return { rows: res.rows as T[], rowCount: res.rowCount ?? (res.rows?.length ?? 0) };
}

/** Postgres-style query API (`$1,$2,…`, `returning col`), routed to the active driver. */
export async function query<T = any>(text: string, params: unknown[] = []): Promise<QueryResult<T>> {
  return dialect === 'pg' ? pgQuery<T>(text, params) : mysqlQuery<T>(text, params);
}

/** Apply every migration in migrations/<dialect>/ in filename order. */
export async function migrate(): Promise<void> {
  const dir = join(__dirname, '../migrations', dialect);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  // Errors that mean "already applied" — safe to ignore so migrations are idempotent.
  const IDEMPOTENT = new Set([1050 /*table exists*/, 1060 /*dup column*/, 1061 /*dup key*/, 1091 /*missing*/, 1826 /*dup fk*/, '42701', '42P07', '42P16']);
  for (const f of files) {
    const sqlText = await readFile(join(dir, f), 'utf8');
    const stmts = dialect === 'pg' ? [sqlText] : splitStatements(sqlText);
    for (const stmt of stmts) {
      try { await query(stmt); }
      catch (e: any) {
        if (IDEMPOTENT.has(e?.errno) || IDEMPOTENT.has(e?.code)) continue;
        throw e;
      }
    }
  }
}

function splitStatements(sqlText: string): string[] {
  const noComments = sqlText.replace(/^\s*--.*$/gm, '');
  const out: string[] = [];
  let cur = '', inS = false, inD = false, inB = false;
  for (let i = 0; i < noComments.length; i++) {
    const c = noComments[i];
    if (c === "'" && !inD && !inB) inS = !inS;
    else if (c === '"' && !inS && !inB) inD = !inD;
    else if (c === '`' && !inS && !inD) inB = !inB;
    if (c === ';' && !inS && !inD && !inB) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export async function waitForDb(retries = 30, delayMs = 1000): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try { await query('select 1'); return; }
    catch (err) { if (i === retries - 1) throw err; await new Promise((r) => setTimeout(r, delayMs)); }
  }
}
