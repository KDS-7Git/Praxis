import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config } from './config.js';
import { dialect, setTextCollation } from './dialect.js';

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

/**
 * Ask MySQL what charset/collation its own text columns use, and hand it to dialect.ts so
 * D.asText() can pin the cast to it (see the long note on asText). We probe rather than
 * hardcode because NO migration declares a charset — five tables declare none at all — so
 * any literal would be a guess about the deployment, and a wrong guess throws:
 * ER_CANT_AGGREGATE_2COLLATIONS when it disagrees with the column, ER_UNKNOWN_COLLATION on
 * MySQL 5.7 / MariaDB where utf8mb4_0900_ai_ci does not exist.
 *
 * Preference order: the collation of the column casts are actually compared against
 * (embeddings.source_id), then the database default, which is what that column will be
 * created with anyway on a database whose migrations have not run yet.
 *
 * Never throws. Returns `ok:false` plus the reason when nothing could be resolved: the
 * fallback is the BARE CAST, and that is NOT harmless — on a server whose connection
 * collation differs from its column collation (utf8mb4_general_ci vs utf8mb4_0900_ai_ci
 * here) the uncollated cast is exactly what raised ER_CANT_AGGREGATE_2COLLATIONS and killed
 * the embedding backfill. It fails loudly rather than silently wrong, but an unresolved probe
 * is a real degradation, so the caller must surface it as a WARNING, not as routine info.
 */
export async function probeTextCollation(): Promise<{ ok: boolean; detail: string }> {
  if (dialect !== 'mysql') return { ok: true, detail: 'pg: not applicable' };
  const reasons: string[] = [];
  const attempts: Array<[string, string]> = [
    ['embeddings.source_id',
     `select character_set_name cs, collation_name co from information_schema.columns
        where table_schema = database() and table_name = 'embeddings' and column_name = 'source_id'`],
    ['database default',
     `select default_character_set_name cs, default_collation_name co from information_schema.schemata
        where schema_name = database()`],
  ];
  for (const [source, sql] of attempts) {
    try {
      const { rows } = await query<{ cs: string | null; co: string | null }>(sql);
      const r = rows[0];
      if (r && setTextCollation(r.cs, r.co)) return { ok: true, detail: `${r.cs}/${r.co} (from ${source})` };
      // Query worked but told us nothing usable (missing table on a virgin DB, a non-text
      // column, a NULL collation). Record it — a probe that resolves nothing must not look
      // the same as one that was never needed.
      reasons.push(`${source}: no usable charset/collation`);
    } catch (e) {
      // Keep the driver's reason. Swallowing it here is how "asText silently stopped pinning
      // a collation" would become invisible again.
      reasons.push(`${source}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return {
    ok: false,
    detail: `unresolved (${reasons.join('; ')}) — asText() falls back to an uncollated cast, `
      + 'which will throw ER_CANT_AGGREGATE_2COLLATIONS on any cross-collation comparison',
  };
}

/**
 * Release the connection pool. The server never needs this — it holds the pool for its
 * whole life — but a one-shot script or a test run exits only when every socket is closed,
 * and an idle pooled connection is enough to hang the process indefinitely.
 */
export async function closePool(): Promise<void> {
  const my = mysqlPool, pg = pgPool;
  mysqlPool = null; pgPool = null;
  if (my) await my.end();
  if (pg) await pg.end();
}

export async function waitForDb(retries = 30, delayMs = 1000): Promise<void> {
  for (let i = 0; i < retries; i++) {
    // Probe here as well as in server boot so one-shot scripts and tests — which call
    // waitForDb() and never migrate() — also get a collation-pinned asText().
    try { await query('select 1'); await probeTextCollation(); return; }
    catch (err) { if (i === retries - 1) throw err; await new Promise((r) => setTimeout(r, delayMs)); }
  }
}
