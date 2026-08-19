/**
 * The reading-list pipeline.
 *
 * ── The problem, measured ───────────────────────────────────────────────────
 * `genResources` asks a model to name six learning resources and stores whatever comes back,
 * checking only that the URL begins with `http`. Run live against the configured model on three
 * topics, that produced 18 links of which 10 did not exist — five hard 404s on real hosts, three
 * YouTube ids that never existed, one unreachable host, one dead Amazon ASIN. Every one of them
 * was written to `resources`, shown to the reader as curated material, and — this is the part that
 * spreads — embedded into the index that Ask the Library draws citations from. A fabricated link
 * was therefore not merely a bad row; it was a potential SOURCE for a grounded answer.
 *
 * ── What this pipeline does differently ─────────────────────────────────────
 * Three changes, in the order they matter.
 *
 * 1. It VERIFIES. Every candidate URL is probed before it is stored (ai/verify/links.ts), and a
 *    dead one is dropped rather than saved. This is the whole ballgame: it converts "the model
 *    says this is a good source" into "this document exists", which is a claim a machine can
 *    settle.
 *
 * 2. It GROUNDS the request in the library we already have. The app ships 265 hand-curated
 *    resources; asking a model to suggest six more without showing it those is how you get the
 *    same Big-O cheat sheet suggested for the fourth time. The existing rows go into the prompt as
 *    an explicit do-not-repeat list, which also means the "all six were duplicates" failure — a
 *    real outcome the old code could only report after the fact — largely stops happening.
 *
 * 3. It DEGRADES INTO CONTENT, and stores nothing when it does. When no suggestion survives
 *    verification the caller still gets a real reading list — the library's own rows for that
 *    topic — clearly labelled as existing material rather than as a result of this run. Nothing
 *    is written: the first degraded run reported `inserted: 6` next to the note "nothing new
 *    survived link verification", because the fallback rows were being saved back under a new
 *    topic label, duplicating URLs the library already held. A quality pipeline whose failure
 *    mode is polluting the table it guards is worse than no pipeline.
 *
 * ── Why the repair round earns its place here ───────────────────────────────
 * A repair round is usually a way to spend a second model call on a problem the first call already
 * showed it cannot solve. This is the exception, because the feedback is CONCRETE: the model is
 * handed the exact URLs that 404'd and told they do not exist. That is information it did not have
 * and cannot derive, and in testing it reliably switches to different sources rather than
 * re-emitting the same ones. Contrast a repair round for "your lesson was too short", which just
 * asks the same model the same question again in a louder voice.
 */
import { query } from '../../db.js';
import { upsertNothing } from '../../dialect.js';
import { runPipeline, sha, fixed, repair, reject, recordProvenance, type Verifier } from '../pipeline.js';
import { verifyLinks, canonicalizeUrl, summariseLinks, type LinkResult } from '../verify/links.js';
import { upsertEmbedding } from '../embeddings.js';
import { MODELS } from '../provider.js';
import { contentTerms } from '../lexical.js';

export interface ResourceItem {
  title: string;
  url: string;
  kind: string;
  level: string;
  note: string;
  /** Set by the verifier — how the link was proven. Never trusted from the model. */
  verified?: 'ok' | 'unknown';
}

interface Ground {
  domain: string;
  topic: string;
  level: string;
  want: number;
  /** What the library already has near this topic — the do-not-repeat list. */
  existing: { title: string; url: string | null; kind: string; note: string | null }[];
  /** URLs already stored, for the duplicate check. Canonicalised, so a tracking variant collides. */
  known: Set<string>;
}

const KINDS = new Set(['article', 'video', 'book', 'docs', 'tool', 'course', 'paper']);
const LEVELS = new Set(['beginner', 'intermediate', 'advanced', 'all']);

/**
 * How many verified links a run must produce to count as a success.
 *
 * Two, not six. The old code asked for six and stored six; this one asks for eight and keeps
 * whatever is real, because the honest yield from a 7B model after verification is around half.
 * Setting the bar at six would fail almost every run and degrade to the library fallback, which
 * would be a quality gate that quietly turns the feature off. Two genuinely-reachable sources the
 * reader did not already have is a better afternoon than six links of which three are fiction.
 */
const MIN_VERIFIED = 2;
/** Ask for more than we need, because verification will take a bite out of it. */
const OVER_ASK = 8;

// ── Grounding ───────────────────────────────────────────────────────────────

async function ground(domain: string, topic: string, level: string, want: number): Promise<Ground> {
  // Near-topic rather than exact-topic: the model is being told what NOT to suggest, and a
  // resource filed under "B-Trees" is just as much a duplicate of a "B-tree indexes" suggestion as
  // one filed under the exact string. LIKE on the topic plus the whole domain is a wide net on
  // purpose — 265 rows total means "the whole domain" is a few dozen at worst.
  const r = await query<{ title: string; url: string | null; kind: string; note: string | null }>(
    `select title, url, kind, note from resources
      where domain=$1 or topic like $2
      order by (case when topic like $2 then 0 else 1 end), id limit 40`,
    [domain, `%${topic.slice(0, 40)}%`],
  ).catch(() => ({ rows: [] as any[] }));

  const known = new Set<string>();
  for (const x of r.rows) { const c = x.url ? canonicalizeUrl(x.url) : null; if (c) known.add(c); }
  return { domain, topic, level, want, existing: r.rows, known };
}

// ── Verifiers ───────────────────────────────────────────────────────────────

/** Shape: a row we could actually store. Repairs what it can, drops what it cannot. */
const shapeCheck: Verifier<ResourceItem[], Ground> = {
  name: 'shape',
  check: (items) => {
    if (!Array.isArray(items)) return reject('the model did not return a list of resources');
    const clean = items
      .filter((x) => x && typeof x.title === 'string' && x.title.trim().length > 2)
      .map((x) => ({
        title: String(x.title).trim().slice(0, 180),
        url: String(x.url ?? '').trim(),
        kind: KINDS.has(String(x.kind)) ? String(x.kind) : 'article',
        level: LEVELS.has(String(x.level)) ? String(x.level) : 'all',
        note: String(x.note ?? '').trim().slice(0, 400),
      }));
    if (!clean.length) return repair('None of your entries had a usable title. Return a JSON array of objects each with title, url, kind, level and note.');
    return fixed(clean, `${clean.length} of ${items.length} well-formed`);
  },
};

/**
 * Duplicates against the library. Runs BEFORE the network check, because verifying a link we
 * already have is a round trip spent to learn something we knew.
 */
const dedupeCheck: Verifier<ResourceItem[], Ground> = {
  name: 'dedupe',
  check: (items, g) => {
    const seen = new Set<string>();
    const fresh = items.filter((x) => {
      const c = canonicalizeUrl(x.url);
      if (!c) return true;                       // no usable URL — the link check will judge it
      if (g.known.has(c) || seen.has(c)) return false;
      seen.add(c);
      return true;
    });
    if (!fresh.length) {
      return repair(
        `Every source you listed is already in the library. Suggest genuinely different ones — `
        + `avoid these hosts entirely: ${[...g.known].slice(0, 12).map((u) => new URL(u).hostname).join(', ')}.`,
        'all duplicates');
    }
    return fixed(fresh, `${fresh.length} new of ${items.length}`);
  },
};

/**
 * The check that matters: does each document exist?
 *
 * Dead links are dropped rather than failing the batch, because a reading list of four real
 * sources is a good reading list. The batch only fails when too few survive — and then the repair
 * instruction names the dead URLs, which is the one piece of feedback that reliably changes what
 * the model produces next.
 */
const linkCheck: Verifier<ResourceItem[], Ground> = {
  name: 'links',
  check: async (items, g) => {
    const results = await verifyLinks(items.map((x) => x.url));
    const kept: ResourceItem[] = [];
    const dead: string[] = [];
    const offTopic: string[] = [];

    // What the TOPIC is about, as content words. `contentTerms` is the same tokeniser the library
    // search uses, so "B-tree indexes in databases" reduces to {b-tree, indexes, databases}.
    const wanted = new Set(contentTerms(g.topic));

    results.forEach((r: LinkResult, i) => {
      if (r.status === 'dead') { dead.push(r.original); return; }

      // ── Existence is not relevance ──
      // Judged ONLY on facts we fetched — the document's own <title> and its URL. The model's
      // title and note are deliberately excluded: they are the claim under test, and a model that
      // invents a source also invents a description of it that matches the topic perfectly. That
      // is exactly how `rfc-editor.org/rfc/rfc8686` passed as a TCP congestion-control source: the
      // link is real, the note said "congestion control", and the document is titled
      // "Application-Layer Traffic Optimization (ALTO) Cross-Domain Server Discovery".
      //
      // A single shared content word is enough. The bar is deliberately at the floor because good
      // sources are often titled obliquely — "The Rustonomicon" for Rust ownership shares only
      // "rust", and via its URL at that — and dropping those would cost far more than the
      // occasional off-topic link it lets through.
      const evidence = `${r.title ?? ''} ${r.finalUrl ?? r.url}`;
      const got = new Set(contentTerms(evidence));
      const overlaps = wanted.size === 0 || [...wanted].some((w) => got.has(w));
      if (!overlaps && r.title) { offTopic.push(`${r.original} is titled "${r.title}"`); return; }

      // Store the canonical URL, and record HOW it was proven so nothing downstream can present an
      // unverifiable link as a checked one. The document's real title replaces the model's claimed
      // one when we have it: the page knows what it is called and the model was guessing.
      kept.push({ ...items[i], title: r.title?.trim() || items[i].title, url: r.url, verified: r.status });
    });

    const note = `${summariseLinks(results)}${offTopic.length ? `, ${offTopic.length} off-topic` : ''}`;
    if (kept.length >= MIN_VERIFIED) return fixed(kept, note);
    if (offTopic.length && !dead.length) {
      return repair(
        `These links exist but are about something else:\n${offTopic.slice(0, 6).map((s) => `  ${s}`).join('\n')}\n`
        + `Give me sources that are actually about "${g.topic}". Do not guess a document id — if you `
        + `cannot name a specific page you are sure covers this, link the site's index for the subject.`,
        note);
    }
    return repair(
      `These URLs do not exist — I checked every one:\n${dead.slice(0, 8).map((u) => `  ${u}`).join('\n')}\n`
      + `Do not suggest them or any variation of them again. Give me real pages you are confident exist: `
      + `prefer the official documentation site, a well-known book's own page, or a university course page. `
      + `If you are not certain a specific deep URL exists, link the SECTION INDEX or the site root instead of guessing a path.`,
      note);
  },
};

// ── Prompting ───────────────────────────────────────────────────────────────

const SYSTEM =
  'You curate learning resources. You are being checked: every URL you give is fetched and a dead '
  + 'one is thrown away, so a confident guess costs you the slot. Prefer canonical, long-lived pages '
  + '— official documentation, a standards document, a university course page, a well-known book\'s '
  + 'own site, a maintained wiki. When you are not certain a deep path exists, give the section index '
  + 'or the site root, which you can be certain of. Never invent a path to make a link look specific.';

function buildPrompt(g: Ground, feedback?: string) {
  const already = g.existing.length
    ? `\n\nThe library ALREADY has these — do not suggest them again:\n`
      + g.existing.slice(0, 20).map((e) => `  • ${e.title}${e.url ? ` (${e.url})` : ''}`).join('\n')
    : '';
  const user =
    `List ${OVER_ASK} learning resources for "${g.topic}" (domain: ${g.domain}, level: ${g.level}).`
    + already
    + `\n\nJSON only: {"resources":[{"title":"...","url":"https://...","kind":"article|video|book|docs|tool|course|paper","level":"beginner|intermediate|advanced|all","note":"one line on why it is worth the reader's time"}]}`
    + (feedback ? `\n\nYour previous attempt failed verification. ${feedback}` : '');
  return { system: SYSTEM, user, opts: { json: true as const, maxTokens: 2500, model: MODELS.gen } };
}

// ── The pipeline ────────────────────────────────────────────────────────────

export interface ResourceRunResult {
  inserted: number;
  duplicate: number;
  dropped: number;
  items: ResourceItem[];
  degraded: boolean;
  note: string;
  checks: { name: string; ok: boolean; note?: string }[];
  ms: number;
}

/**
 * Generate, verify and store a reading list.
 *
 * Returns what actually happened rather than a success/failure boolean, because "four of eight
 * links were real and two of those were already saved" is the truth, and the Jobs list can only
 * be honest about a run it is told the shape of.
 */
export async function runResourcePipeline(opts: {
  domain: string; topic: string; level?: string; count?: number;
}): Promise<ResourceRunResult> {
  const domain = opts.domain || 'dsa';
  const topic = opts.topic || 'the topic';
  const level = opts.level || 'all';
  const want = Math.min(10, Math.max(3, opts.count ?? 6));

  const r = await runPipeline<Ground, ResourceItem[]>({
    id: 'resources',
    rev: 2,
    ground: () => ground(domain, topic, level, want),
    // Keyed on the REQUEST, not on the library snapshot: two people asking for the same topic
    // should share the model call. The library contents change slowly and the dedupe verifier
    // re-runs against live rows on the way to storage, so a cached candidate list that has since
    // been saved by someone else is caught there rather than stored twice.
    cacheKey: (g) => sha(`${g.domain}|${g.topic}|${g.level}`),
    // A month. Long enough to make repeat topics instant, short enough that the reading list for a
    // fast-moving subject is not frozen for a year.
    cacheTtlMs: 30 * 86_400_000,
    prompt: buildPrompt,
    parse: (raw) => {
      const j = JSON.parse(raw.trim().replace(/^```(?:json)?|```$/g, '').trim());
      return (Array.isArray(j) ? j : j.resources ?? j.items ?? []) as ResourceItem[];
    },
    verify: [shapeCheck, dedupeCheck, linkCheck],
    repairRounds: 1,
    // Not an apology — the library's own verified rows for this topic. `null` when there are none,
    // which is the one case where there is genuinely nothing honest to return.
    degrade: (g) => {
      const usable = g.existing.filter((e) => e.url).slice(0, g.want);
      if (!usable.length) return null;
      return usable.map((e) => ({
        title: e.title, url: e.url!, kind: e.kind || 'article', level: g.level,
        note: e.note ?? '', verified: 'ok' as const,
      }));
    },
  });

  // ── Storage ──
  //
  // A DEGRADED run stores nothing. The fallback is the library's own existing rows for this
  // topic, and writing those back under a new topic label would duplicate every URL the library
  // already holds — a "quality" pipeline whose failure mode is polluting the table it protects.
  // Caught by running it: the first degraded run reported `inserted: 6` beside the note "nothing
  // new survived link verification", which is two contradictory sentences about one event.
  // The list is still returned, because "here is what the library already has on this" is a
  // useful answer; it is just not a new one.
  if (r.degraded) {
    return {
      inserted: 0, duplicate: 0, dropped: 0, items: r.value, degraded: true,
      note: `Nothing the model suggested for "${topic}" survived link verification. `
        + `Showing the ${r.value.length} resource(s) the library already has — nothing was saved.`,
      checks: r.checks, ms: r.totalMs,
    };
  }

  // Only VERIFIED-reachable links are embedded. An `unknown` link is stored and shown (it may well
  // be fine, it is just behind a bot wall) but it must never become a citable source for Ask the
  // Library, because a citation is a claim we are standing behind.
  let inserted = 0, duplicate = 0;
  const stored: { id: number; item: ResourceItem }[] = [];
  for (const it of r.value.slice(0, want)) {
    const res = await query<{ id: number }>(
      `insert into resources (domain, topic, title, url, kind, level, note, source)
       values ($1,$2,$3,$4,$5,$6,$7,'generated') ${upsertNothing('topic, title', 'id')} returning id`,
      [domain, topic, it.title, it.url, it.kind, it.level, it.note || null],
    ).catch(() => ({ rows: [] as { id: number }[] }));
    if (res.rows[0]) {
      inserted++;
      stored.push({ id: Number(res.rows[0].id), item: it });
      if (it.verified === 'ok') {
        await upsertEmbedding('resource', String(res.rows[0].id), `${it.title} ${it.note ?? ''} ${topic}`).catch(() => {});
      }
    } else duplicate++;
  }

  for (const s of stored) {
    await recordProvenance('resource', s.id, {
      pipeline: 'resources', rev: 2, model: r.model, checks: r.checks,
      attempts: r.attempts, degraded: r.degraded,
    });
  }

  // The LAST links check, not the first: on a repaired run there are two, and the first one is
  // the failure that triggered the repair. Reporting that as the outcome would tell the user
  // their reading list is worse than it is.
  const linkNote = r.checks.filter((c) => c.name === 'links').pop()?.note ?? '';
  return {
    inserted, duplicate,
    dropped: Math.max(0, r.value.length - inserted - duplicate),
    items: r.value,
    degraded: false,
    note: `${linkNote}${r.cached ? ' (from cache)' : ''}`,
    checks: r.checks,
    ms: r.totalMs,
  };
}

/** Exported for the unit tests — the verifiers are the part worth testing in isolation. */
export const _internals = { shapeCheck, dedupeCheck, linkCheck, MIN_VERIFIED, OVER_ASK };
