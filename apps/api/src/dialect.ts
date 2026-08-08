import { config } from './config.js';

/** Which SQL dialect the DATABASE_URL points at. Switchable: mysql:// or postgres://. */
export const dialect: 'mysql' | 'pg' =
  config.db.provider === 'postgres' ? 'pg' : 'mysql';

/** Build the upsert tail. Provide the Postgres and MySQL SET clauses; the right one is used. */
export function upsert(pgTarget: string, pgSet: string, mySet: string, mysqlReturnId = false): string {
  if (dialect === 'pg') return `on conflict (${pgTarget}) do update set ${pgSet}`;
  return `on duplicate key update ${mySet}${mysqlReturnId ? ', id=last_insert_id(id)' : ''}`;
}

/** Upsert that does nothing on conflict. `noopCol` is any column of the row (MySQL no-op). */
export function upsertNothing(pgTarget: string, noopCol: string): string {
  return dialect === 'pg'
    ? `on conflict (${pgTarget}) do nothing`
    : `on duplicate key update ${noopCol}=${noopCol}`;
}

/**
 * SQL expression that shallow-merges a JSON object patch into ONE key of a JSON column,
 * leaving every sibling key untouched. `param` is the placeholder holding the patch as a
 * JSON string (e.g. `$2`).
 *
 *   jsonMergeKey('settings', 'notify', '$2')
 *     → settings with settings.notify merged (not replaced) by the patch
 *
 * Done in SQL rather than read-modify-write in JS because the read-modify-write version
 * loses a concurrent update to a different key of the same blob — two settings panels
 * saving at once, and one silently reverts the other. Both dialects here are shallow
 * merges in which arrays REPLACE rather than concatenate, which is what a preference like
 * `channels: []` must mean: "none", not "unchanged".
 */
export function jsonMergeKey(col: string, key: string, param: string): string {
  if (dialect === 'pg') {
    return `coalesce(${col}::jsonb, '{}'::jsonb) || jsonb_build_object('${key}', `
      + `coalesce(${col}::jsonb -> '${key}', '{}'::jsonb) || ${param}::jsonb)`;
  }
  return `json_merge_patch(coalesce(${col}, json_object()), json_object('${key}', `
    + `json_merge_patch(coalesce(json_extract(${col}, '$.${key}'), json_object()), cast(${param} as json))))`;
}

/**
 * Charset + collation that MySQL itself reported for the text columns we compare casts
 * against (see probeTextCollation() in db.ts, which sets this once during DB init).
 * Null until probed, and always null on Postgres — asText() then emits a bare cast, which
 * is what every release before the collation fix emitted.
 */
let textCollation: { charset: string; collation: string } | null = null;

/** Only ever fed values read back from information_schema, but this is spliced into SQL
 *  text, so refuse anything that is not a plain identifier rather than trusting the source. */
const IDENT = /^[A-Za-z0-9_]+$/;

/**
 * Record the charset/collation the server reported. Called from db.ts during init.
 * Returns whether the value was accepted, so the caller can log a skipped probe instead
 * of leaving a silently-unpinned cast behind.
 */
export function setTextCollation(charset: string | null, collation: string | null): boolean {
  if (dialect !== 'mysql') return false;
  if (!charset || !collation || !IDENT.test(charset) || !IDENT.test(collation)) return false;
  textCollation = { charset, collation };
  return true;
}

/** What asText() will pin, for logging/diagnostics. Null means "bare cast". */
export function getTextCollation(): { charset: string; collation: string } | null {
  return textCollation;
}

/** Dialect-specific SQL fragments used across the codebase. */
export const D = {
  dialect,
  true: dialect === 'pg' ? 'true' : '1',
  false: dialect === 'pg' ? 'false' : '0',
  /** Format a datetime column as an ISO date string (UTC). */
  dateStr(col: string): string {
    return dialect === 'pg' ? `to_char(${col} at time zone 'UTC','YYYY-MM-DD')` : `date_format(${col},'%Y-%m-%d')`;
  },
  /** now() minus an interval, e.g. intervalAgo(371,'day'). */
  intervalAgo(n: number, unit: string): string {
    return dialect === 'pg' ? `now() - interval '${n} ${unit}'` : `now() - interval ${n} ${unit}`;
  },
  /** now() plus an interval. */
  intervalAhead(n: number, unit: string): string {
    return dialect === 'pg' ? `now() + interval '${n} ${unit}'` : `now() + interval ${n} ${unit}`;
  },
  /** Join that unnests a JSON array column into rows; reference the value as `${alias}.${valCol}`. */
  jsonArrayJoin(col: string, alias: string, valCol: string): string {
    return dialect === 'pg'
      ? `cross join lateral jsonb_array_elements_text(${col}::jsonb) as ${alias}(${valCol})`
      : `join json_table(coalesce(${col}, json_array()), '$[*]' columns (${valCol} varchar(191) path '$')) ${alias}`;
  },
  /**
   * Like jsonArrayJoin, but KEEPS rows whose JSON array is empty/null (the value comes back
   * NULL for those). The inner-join form silently deletes a submission from every tag-based
   * aggregate the moment its problem has no tags — which hid ~73% of history (all of AtCoder,
   * most of LeetCode) from the weakness/decay engine. Callers must coalesce the value into an
   * explicit "untagged" bucket (see UNTAGGED_TAG) so the gap is visible instead of absent.
   */
  jsonArrayLeftJoin(col: string, alias: string, valCol: string): string {
    return dialect === 'pg'
      ? `left join lateral jsonb_array_elements_text(${col}::jsonb) as ${alias}(${valCol}) on true`
      : `left join json_table(coalesce(${col}, json_array()), '$[*]' columns (${valCol} varchar(191) path '$')) ${alias} on true`;
  },
  /** Length of a JSON array column. */
  jsonLen(col: string): string {
    return dialect === 'pg' ? `jsonb_array_length(${col}::jsonb)` : `json_length(${col})`;
  },
  /** Extract the 4-digit year from a datetime column. */
  year(col: string): string {
    return dialect === 'pg' ? `extract(year from ${col})::int` : `year(${col})`;
  },
  /** Cast a column to text WITHOUT truncation. NOTE: `cast(x as char)` means char(1) in
   *  Postgres (silently truncates to 1 char) — use this instead of a bare char cast.
   *
   *  On MySQL the cast also has to pin a collation. A bare `cast(x as char)` inherits the
   *  CONNECTION collation (utf8mb4_general_ci, what mysql2 resolves `charset:'utf8mb4'` to),
   *  and comparing that against a utf8mb4_0900_ai_ci column throws
   *  ER_CANT_AGGREGATE_2COLLATIONS. That is exactly how the embedding backfill silently never
   *  ran: it threw while collecting rows and both callers swallowed the rejection. The mysql
   *  CLI defaults to the 0900 collation, so it never reproduced by hand.
   *
   *  The collation is NOT hardcoded: no migration declares one, so any literal here would be
   *  an assumption about a server we do not control. Hardcoding utf8mb4_0900_ai_ci in
   *  particular breaks MySQL 5.7 and MariaDB, where that name does not exist at all and every
   *  asText() call — including the two projection-only ones that never needed a collation —
   *  would raise ER_UNKNOWN_COLLATION. Instead db.ts asks the server what collation the
   *  compared column actually has; a server can always name its own. Unprobed (script, probe
   *  failure, pg) falls back to the bare cast this shipped with. */
  asText(col: string): string {
    if (dialect === 'pg') return `(${col})::text`;
    if (!textCollation) return `cast(${col} as char)`;
    return `cast(${col} as char character set ${textCollation.charset}) collate ${textCollation.collation}`;
  },
  /** Random ordering. */
  rand: dialect === 'pg' ? 'random()' : 'rand()',
  /** substring before the first delimiter — split_part(x,d,1) equivalent. */
  before(col: string, delim: string): string {
    return dialect === 'pg' ? `split_part(${col},'${delim}',1)` : `substring_index(${col},'${delim}',1)`;
  },
  /**
   * Substring AFTER THE FIRST delimiter — i.e. the remainder, delimiters included.
   * Replaces the former `afterLast`, whose two branches silently disagreed:
   * pg `split_part(x,':',2)` took the segment after the FIRST colon but STOPPED at the
   * next one, while MySQL `substring_index(x,':',-1)` took everything after the LAST
   * colon. For `item_id = 'platform:problemId'` (problem ids may themselves contain
   * ':', e.g. an AtCoder/GfG slug) BOTH were wrong — this matches splitItemId() in
   * mentor.ts: split once on the first delimiter, keep the whole remainder.
   * With no delimiter present both dialects return the column unchanged.
   */
  afterFirst(col: string, delim: string): string {
    return dialect === 'pg'
      ? `substring(${col} from position('${delim}' in ${col}) + 1)`
      : `substring(${col}, instr(${col},'${delim}') + 1)`;
  },
  /** Whole days between two datetime columns/expressions (a - b), as an int. */
  daysBetween(a: string, b: string): string {
    return dialect === 'pg' ? `(extract(epoch from (${a} - ${b})) / 86400)::int` : `timestampdiff(day, ${b}, ${a})`;
  },
};
