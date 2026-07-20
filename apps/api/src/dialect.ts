import { config } from './config.js';

/** Which SQL dialect the DATABASE_URL points at. Switchable: mysql:// or postgres://. */
export const dialect: 'mysql' | 'pg' =
  /^postgres(ql)?:\/\//i.test(config.databaseUrl) ? 'pg' : 'mysql';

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
   *  Postgres (silently truncates to 1 char) — use this instead of a bare char cast. */
  asText(col: string): string {
    return dialect === 'pg' ? `(${col})::text` : `cast(${col} as char)`;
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
