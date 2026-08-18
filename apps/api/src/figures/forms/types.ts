// ── The form contract ────────────────────────────────────────────────────────
//
// A "form" is one shape of explanatory picture — a timeline, a 2x2 map, a sequence
// exchange, a burn-down bar. Each one owns three things: a sentence telling the
// planner when it is the right choice, the JSON it wants, and a deterministic
// emitter that turns that JSON into TikZ.
//
// The model never writes geometry. It picks a form and fills in the form's JSON;
// `emit` computes every coordinate. That is the whole design: the failure mode we
// are fixing is not "the model writes bad TikZ", it is "the model writes the SAME
// TikZ for every concept", and no amount of extra prompt rules moved it — measured
// 8/8 fresh figures copying one flowchart template, including for a request that
// explicitly asked for a distribution curve.

/** A normalisation the parser applied. Surfaced so the caller can log it, not an error. */
export interface Adjustment { field: string; note: string; }

export interface ParseResult<T> {
  spec: T;
  adjustments: Adjustment[];
}

/**
 * Thrown by `parse` when the data cannot be drawn at all.
 *
 * The message is written FOR THE MODEL — it names the field and says what to send
 * instead, because "invalid input" costs a whole round-trip and teaches nothing.
 * Anything recoverable must be clamped and reported as an Adjustment instead: a
 * figure that draws four of five bars beats a figure that does not exist.
 */
export class SpecError extends Error {
  constructor(message: string) { super(message); this.name = 'SpecError'; }
}

export interface Form<T = unknown> {
  /** Stable id. Goes in the model's JSON and into the emitted figure's comment line. */
  id: string;
  /** Human name, shown in the UI's style picker. */
  title: string;
  /** One line: when is this the RIGHT picture? Read by the planner, so be concrete. */
  when: string;
  /**
   * When NOT to reach for it. Without this the planner collapses onto `flow` for
   * everything, which is the exact defect this whole module exists to fix.
   */
  notFor?: string;
  /** The JSON shape, written as prompt text a 7B model can follow. Keys only, terse. */
  shape: string;
  /**
   * A complete worked example, as RAW model JSON — the shape that goes into `parse`, not
   * the shape that comes out.
   *
   * That distinction is load-bearing and it is why this is `unknown` rather than `T`. The
   * example is the few-shot a 7B model copies, so it must look exactly like what the model
   * is being asked to send; several forms resolve their input on the way through (a state
   * machine's transitions arrive as label strings and come out as indices), and typing this
   * as `T` would force the example to be written in the internal shape nobody sends.
   * It is also the unit-test fixture, for the same reason: the test must exercise `parse`.
   */
  example: unknown;
  /** Strict parse: clamp what you can, throw SpecError only when it is undrawable. */
  parse(raw: unknown): ParseResult<T>;
  /** Deterministic tikzpicture. Must never overlap or exceed the canvas, for any parsed spec. */
  emit(spec: T): string;
}

// ── Parse helpers ────────────────────────────────────────────────────────────
// Every form validates model JSON, so the tedious part lives here once. These
// deliberately coerce rather than reject: a model that sends 3 where 3 was wanted as
// a string is not a failure worth a round-trip.

const asRecord = (v: unknown): Record<string, unknown> =>
  (v && typeof v === 'object' && !Array.isArray(v)) ? v as Record<string, unknown> : {};

export const obj = asRecord;

/**
 * Truncate to `max` characters at a WORD boundary.
 *
 * A plain `.slice()` cut "rollback on error budget breach" to "rollback on error budget
 * bre", which reads as a rendering bug rather than a shortened label. Trimming to the
 * last whole word and marking the cut is honest about what happened.
 */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.55 ? cut.slice(0, sp) : cut).replace(/[\s,;:.]+$/, '')}...`;
}

/** A required non-empty string. */
export function str(raw: unknown, field: string, max = 120): string {
  const s = typeof raw === 'string' ? raw.trim() : (typeof raw === 'number' ? String(raw) : '');
  if (!s) throw new SpecError(`"${field}" is required and must be a non-empty string.`);
  return clip(s, max);
}

/** An optional string; '' when absent. */
export function optStr(raw: unknown, max = 120): string {
  const s = typeof raw === 'string' ? raw.trim() : (typeof raw === 'number' ? String(raw) : '');
  return clip(s, max);
}

/** A finite number, coerced from the string a JSON-mode model often sends. */
export function num(raw: unknown, field: string, fallback?: number): number {
  const v = typeof raw === 'number' ? raw : parseFloat(String(raw ?? '').replace(/[^0-9.eE+-]/g, ''));
  if (!Number.isFinite(v)) {
    if (fallback !== undefined) return fallback;
    throw new SpecError(`"${field}" must be a number.`);
  }
  return v;
}

/**
 * A list of at least `min` items, capped at `max`.
 *
 * Over-long lists are truncated rather than rejected — a model asked for "up to 6
 * stages" that sends 9 has understood the concept and miscounted, and drawing 6 of
 * them is the right answer. Under-long is a real error: a comparison with one panel
 * is not a comparison.
 */
export function list(raw: unknown, field: string, min: number, max: number, adj: Adjustment[]): unknown[] {
  const arr = Array.isArray(raw) ? raw.filter((x) => x !== null && x !== undefined && x !== '') : [];
  if (arr.length < min) {
    throw new SpecError(`"${field}" needs at least ${min} item${min === 1 ? '' : 's'}; got ${arr.length}.`);
  }
  if (arr.length > max) {
    adj.push({ field, note: `kept the first ${max} of ${arr.length} — more than that will not fit the canvas` });
    return arr.slice(0, max);
  }
  return arr;
}

/**
 * One of a fixed set of tokens, case- and space-insensitive.
 * Falls back rather than throwing: an enum typo should not cost a figure.
 */
export function oneOf<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  return allowed.find((a) => a.toLowerCase().replace(/[\s_-]+/g, '') === s) ?? fallback;
}

export const bool = (raw: unknown, fallback = false): boolean => {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (['true', 'yes', '1'].includes(s)) return true;
  if (['false', 'no', '0'].includes(s)) return false;
  return fallback;
};

/**
 * Accept both shapes a model sends for a labelled thing: `"Client"` and
 * `{label:"Client", note:"..."}`. Normalising here means no form has to.
 */
export function labelled(raw: unknown, field: string, labelKeys = ['label', 'name', 'title', 'text']): { label: string; rec: Record<string, unknown> } {
  if (typeof raw === 'string' || typeof raw === 'number') return { label: str(raw, field), rec: {} };
  const rec = asRecord(raw);
  for (const k of labelKeys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) return { label: v.trim().slice(0, 120), rec };
  }
  throw new SpecError(`Each item in "${field}" must be a string, or an object with a "label".`);
}
