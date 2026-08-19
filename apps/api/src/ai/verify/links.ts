/**
 * Proving that a link the model invented actually exists.
 *
 * ── What was measured ───────────────────────────────────────────────────────
 * Three topics, one generation each, through the live `genResources` prompt against the configured
 * model (qwen2.5-coder:7b via Ollama). 18 URLs came back. Ten of them were not real:
 *
 *   404          https://www.sqlite.org/btree.html
 *   404          https://www.w3schools.com/sql/sql_btree.asp
 *   404          https://www.cs.cmu.edu/~ckingsf/class/cs048/
 *   404          https://www.geeksforgeeks.org/b-tree-and-b-plus-tree/
 *   404          https://www.tcpdump.org/papers/tcp_congestion_control.pdf
 *   404          https://www.tcpdump.org/papers/tcp_congestion_control_tutorial.pdf
 *   404          https://www.amazon.com/dp/013269548X/ref=cm_sw_r_cp_dp_9xN7VbE1WUZB4
 *   unreachable  https://www.javatpoint.com/b-tree-indexing-in-databases
 *   403          https://medium.com/@david_schwartz/rust-ownership-and-borrowing-a-visual-guide-…
 *   200 (!)      https://www.youtube.com/watch?v=QaJYdP0RZ1w      ← and two more like it
 *
 * The pattern is worth reading rather than skimming. The model is not inventing domains — every
 * host is real and reputable. It is inventing PATHS on real hosts, which is the failure mode that
 * looks most convincing to a human skimming a reading list, and the one a domain allowlist cannot
 * catch. So the check has to be a network probe; there is no static rule that would work.
 *
 * ── Why HTTP status is not enough ───────────────────────────────────────────
 * All three YouTube links answered 200. YouTube is a single-page app: the watch page renders for
 * any id and only tells you the video is missing after JavaScript runs. Three fabricated video ids
 * would therefore pass a status-code check — and, being video links, they are exactly the ones a
 * learner is most likely to click first. `oembed` settles it in one request: it returns 404 for an
 * id that does not exist. Verified against all three: 404, 404, 404.
 *
 * That is the general shape of the problem, so the verifier has a per-host hook (`EXISTENCE_PROBE`)
 * for sites where the status line lies, plus a generic soft-404 sniff for everyone else.
 *
 * ── Three outcomes, not two ─────────────────────────────────────────────────
 * `ok` — proven reachable. `dead` — proven absent. `unknown` — we could not establish either, and
 * saying "dead" would be a lie. The third case is not tidiness: Medium, Amazon, IEEE and Cloudflare
 * front doors all answer a datacentre IP with 403 whether or not the page exists, so a two-valued
 * verifier would delete good sources from behind a bot wall and call it quality control. Unknown
 * links survive, and are recorded as unproven so nothing downstream can present them as checked.
 */
import { query } from '../../db.js';
import { upsert } from '../../dialect.js';

export type LinkStatus = 'ok' | 'dead' | 'unknown';

export interface LinkResult {
  url: string;            // canonical form (what should be stored)
  original: string;       // exactly what the model wrote
  status: LinkStatus;
  httpStatus: number | null;
  reason: string;
  finalUrl: string | null;
  cached: boolean;
  /**
   * The document's own <title>, when we read one. Not decoration — it is the only evidence we get
   * about WHAT the page is, and existence is not relevance.
   *
   * Found by running the finished pipeline: asked for TCP congestion control, the model offered
   * `rfc-editor.org/rfc/rfc8686`, which passed verification because RFC 8686 is a real document.
   * It is "Application-Layer Traffic Optimization (ALTO) Cross-Domain Server Discovery" and has
   * nothing to do with congestion control. A link checker that only asks "does this resolve" will
   * wave through every plausible-looking id on a real host, which is precisely the failure mode
   * these models have. The title is what lets a caller ask the second question.
   */
  title?: string;
}

const TIMEOUT_MS = 12_000;
/** A browser-ish UA. Not evasion — plenty of docs sites 403 an unrecognised agent by default, and
 *  a 403 we caused ourselves is indistinguishable from a page that is genuinely gone. */
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Longest URL we will store — `link_checks.url` is the primary key and InnoDB caps a key at
 *  3072 bytes (768 utf8mb4 chars). Anything longer than this is a tracking blob, not a source. */
const MAX_URL = 700;

/**
 * Re-check cadence, by outcome.
 *
 *   ok       30 days — a documentation page that resolved today will resolve next month.
 *   dead      7 days — almost always permanent, but not caching it forever leaves room for a site
 *                      that was mid-migration when we looked, rather than blacklisting it for good.
 *   unknown  36 hours — the one we actively want to resolve, and the cheapest to retry.
 */
const TTL: Record<LinkStatus, number> = {
  ok: 30 * 86_400_000,
  dead: 7 * 86_400_000,
  unknown: 36 * 3_600_000,
};

// ── Canonicalisation ────────────────────────────────────────────────────────

/** Query parameters that identify a campaign, not a document. */
const JUNK_PARAMS = /^(utm_|fbclid$|gclid$|mc_[ce]id$|igshid$|ref$|ref_src$|_ga$|si$|yclid$|msclkid$|spm$)/i;

/**
 * Reduce a URL to the thing it points at.
 *
 * This is a correctness step, not tidying, and the Amazon link above is why: the model wrote
 * `/dp/013269548X/ref=cm_sw_r_cp_dp_9xN7VbE1WUZB4`, inventing a share token that Amazon rejects.
 * The book behind it may well be real; the token is not. Stripping the tracking segment asks the
 * question the reader actually cares about — does this document exist — instead of the question
 * the model accidentally asked.
 *
 * Returns null for anything that is not a plain http(s) document reference. `javascript:` and
 * `data:` are already excluded upstream, but this is the layer that must not let one through.
 */
export function canonicalizeUrl(raw: unknown): string | null {
  const s = String(raw ?? '').trim()
    // Models routinely trail a sentence's punctuation into the URL, and a stray ')' from a
    // markdown link is the single most common way a live URL is stored dead.
    .replace(/[.,;:!?)\]}'"]+$/, '');
  if (!/^https?:\/\//i.test(s)) return null;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || !u.hostname.includes('.')) return null;

  u.hostname = u.hostname.toLowerCase();
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (JUNK_PARAMS.test(k)) u.searchParams.delete(k);
  // Amazon share tokens: /dp/<asin>/ref=… → /dp/<asin>
  u.pathname = u.pathname.replace(/\/ref=[^/]*$/, '');
  // A single trailing slash on a non-root path is noise; two is a typo.
  u.pathname = u.pathname.replace(/\/{2,}/g, '/');

  const out = u.toString();
  return out.length <= MAX_URL ? out : null;
}

// ── Per-host existence probes ───────────────────────────────────────────────

/**
 * Hosts whose HTTP status cannot be trusted, and the request that can be.
 *
 * Each probe returns true (exists), false (does not), or null (probe itself failed — fall through
 * to the generic path rather than inventing an answer).
 */
/** What a host-specific probe learned: whether the document exists, and its title when the probe
 *  happens to carry one (YouTube's oEmbed does, which is the whole reason to prefer it). */
type ProbeOutcome = { exists: boolean | null; title?: string };

/** `applies` narrows a host probe to the URL SHAPES it can actually judge. Absent = the whole
 *  host, which is only correct when every path on it is probeable the same way. */
const EXISTENCE_PROBE: { host: RegExp; applies?: (u: URL) => boolean; probe: (u: URL) => Promise<ProbeOutcome> }[] = [
  {
    // The measured case. Only for URLs that actually name a video or playlist — oEmbed answers
    // 404 for a CHANNEL or a search page, and reading that as "does not exist" is wrong.
    // Found by auditing the real library: `youtube.com/beneater` is a live channel and was
    // reported dead, and `youtube.com/results?search_query=…` is a search, not a resource at all.
    host: /^(www\.)?(youtube\.com|youtu\.be)$/i,
    applies: (u) => /^\/watch$/.test(u.pathname) && u.searchParams.has('v')
      || /^\/shorts\/[\w-]+/.test(u.pathname)
      || /^\/playlist$/.test(u.pathname) && u.searchParams.has('list')
      || /youtu\.be$/i.test(u.hostname) && /^\/[\w-]{6,}/.test(u.pathname),
    probe: async (u) => {
      const oembed = `https://www.youtube.com/oembed?url=${encodeURIComponent(u.toString())}&format=json`;
      const r = await fetchStatus(oembed);
      if (r.status == null) return { exists: null };
      if (r.status === 200) {
        // oEmbed answers with the video's real title, which is exactly the evidence a relevance
        // check needs and which no amount of HTML sniffing would get from a YouTube watch page.
        let title: string | undefined;
        try { title = String(JSON.parse(r.body ?? '{}').title ?? '').slice(0, 200) || undefined; } catch { /* title is a bonus */ }
        return { exists: true, title };
      }
      if (r.status === 404 || r.status === 400) return { exists: false };
      return { exists: null };
    },
  },
  {
    // GitHub renders a real 404 page, but the API is unambiguous and uncached-by-a-CDN.
    //
    // Exactly github.com — NOT a subdomain. `(^|\.)github\.com$` matched docs.github.com, so
    // `docs.github.com/en/actions` was read as the repository `en/actions`, which of course does
    // not exist, and the GitHub Actions documentation was reported dead. Found by auditing the
    // real library, not by inspection.
    host: /^(www\.)?github\.com$/i,
    probe: async (u) => {
      const m = /^\/([^/]+)\/([^/]+)\/?$/.exec(u.pathname);
      if (!m) return { exists: null };            // deep paths — let the generic check handle it
      const r = await fetchStatus(`https://api.github.com/repos/${m[1]}/${m[2]}`);
      if (r.status == null) return { exists: null };
      if (r.status === 200) {
        let title: string | undefined;
        try {
          const j = JSON.parse(r.body ?? '{}');
          title = [j.full_name, j.description].filter(Boolean).join(' — ').slice(0, 200) || undefined;
        } catch { /* title is a bonus */ }
        return { exists: true, title };
      }
      if (r.status === 404) return { exists: false };
      return { exists: null };                     // 403 = rate limited, which proves nothing
    },
  },
];

// ── Probing ─────────────────────────────────────────────────────────────────

interface Probe { status: number | null; finalUrl: string | null; body?: string; error?: string }

/** How much of a document to read before deciding. A soft-404's <title> is in the first KB; 8 KB
 *  is generous headroom for a page that front-loads inlined CSS. */
const SNIFF_BYTES = 8192;

/**
 * One request that answers both questions: does the server admit this exists, and does the
 * document itself say otherwise.
 *
 * The obvious design is HEAD, then GET only if HEAD is refused, and that is what this was. It has
 * a hole big enough to drive the Medium case through: HEAD returned 200, so no body was ever
 * fetched, so the soft-404 sniff never ran on the one host most likely to need it. A check that
 * only runs on the fallback path is a check that does not run.
 *
 * So: always GET, with `Range: bytes=0-8191` and a streaming read that CANCELS once it has enough.
 * Range-aware servers send 8 KB and stop; the rest send 200 and we hang up early, so a PDF or a
 * video manifest still costs a few packets rather than the whole file. One round trip, status and
 * body together, and the sniff applies to every host.
 */
async function fetchStatus(url: string): Promise<Probe> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET', signal: ctl.signal, redirect: 'follow',
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        range: `bytes=0-${SNIFF_BYTES - 1}`,
      },
    });
    // ── Always fully consume the body. Never cancel it, never abandon it. ──
    //
    // Node 18's undici throws `ERR_INVALID_STATE: Controller is already closed` from inside its
    // own fetch machinery when data arrives after the body stream has been cancelled — on a tick
    // no caller can catch, so it takes the process down. Hit twice here: first from a manual
    // reader loop with `reader.cancel()`, then again from a bare `res.body.cancel()` while
    // auditing 283 links at concurrency 8. It is load- and server-dependent, which is why a
    // five-URL isolation test could not reproduce it and why the only safe rule is the blunt one.
    //
    // The cost is bounded by the `Range: bytes=0-8191` header above: a compliant server sends
    // 8 KB and stops (measured — doc.rust-lang.org answers 206), and the 12 s AbortController
    // bounds the rest. Only HTML is DECODED and kept; everything else is read and dropped.
    const type = res.headers.get('content-type') ?? '';
    const text = await res.text().catch(() => '');
    const body = res.status < 400 && /html|xml|text\/plain|json/i.test(type)
      ? text.slice(0, SNIFF_BYTES)
      : undefined;

    return { status: res.status, finalUrl: res.url || url, body };
  } catch (e) {
    return { status: null, finalUrl: null, error: e instanceof Error ? e.message.slice(0, 90) : String(e) };
  } finally { clearTimeout(timer); }
}

/**
 * Generic soft-404 sniff: a 200 whose document announces that it is not a document.
 *
 * Deliberately narrow. It matches only a <title> that says so, because matching page BODY text
 * flags every article that happens to discuss HTTP status codes — and this codebase already has
 * a networking track full of them.
 */
const SOFT_404_TITLE = /<title[^>]*>[^<]*\b(404|not found|page not found|page doesn'?t exist|no longer available|deleted)\b[^<]*<\/title>/i;

/** Hosts that answer a datacentre IP with 403/503 regardless of whether the page exists. A
 *  refusal from these proves nothing, so the result is `unknown` rather than `dead`. */
const BOT_WALLED = /(^|\.)(medium\.com|amazon\.[a-z.]+|ieeexplore\.ieee\.org|sciencedirect\.com|springer\.com|linkedin\.com|quora\.com|x\.com|twitter\.com|jstor\.org|researchgate\.net|udemy\.com|oreilly\.com|cloudflare\.com)$/i;

/** The document's own <title>, collapsed to one line. Empty when there is none to read. */
export function extractTitle(html: string | undefined): string {
  if (!html) return '';
  const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(html);
  if (!m) return '';
  return m[1]
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ').trim().slice(0, 200);
}

type ProbeVerdict = { status: LinkStatus; httpStatus: number | null; reason: string; finalUrl: string | null; title?: string };

async function probeLive(url: string): Promise<ProbeVerdict> {
  let u: URL;
  try { u = new URL(url); } catch { return { status: 'dead', httpStatus: null, reason: 'unparseable', finalUrl: null }; }

  // Host-specific truth first — it is one request and it is definitive where it applies.
  for (const p of EXISTENCE_PROBE) {
    if (!p.host.test(u.hostname)) continue;
    if (p.applies && !p.applies(u)) break;   // right host, wrong shape → generic path
    const out = await p.probe(u).catch(() => ({ exists: null } as ProbeOutcome));
    if (out.exists === true) return { status: 'ok', httpStatus: 200, reason: 'probe-ok', finalUrl: url, title: out.title };
    if (out.exists === false) return { status: 'dead', httpStatus: 404, reason: 'probe-missing', finalUrl: null };
    break; // probe inconclusive → fall through to the generic path
  }

  const r = await fetchStatus(url);

  if (r.status == null) {
    // DNS failure, connection refused, TLS failure, timeout. Genuinely unreachable — but that is
    // not the same as "this page does not exist", and a transient outage must not delete a good
    // source permanently. `unknown` with a short TTL is the honest record.
    return { status: 'unknown', httpStatus: null, reason: `unreachable: ${r.error ?? 'no response'}`.slice(0, 110), finalUrl: null };
  }
  if (r.status === 404 || r.status === 410) return { status: 'dead', httpStatus: r.status, reason: `http-${r.status}`, finalUrl: null };
  if (r.status === 401 || r.status === 402) return { status: 'unknown', httpStatus: r.status, reason: `paywalled-${r.status}`, finalUrl: r.finalUrl };
  // A refusal or a server error is never evidence of absence — on a bot-walled host it is barely
  // evidence of anything. Both stay `unknown`; the reason distinguishes them for the operator
  // reading link_checks, and for deciding later whether a host is worth a dedicated probe.
  if (r.status === 403 || r.status === 429 || r.status >= 500) {
    return {
      status: 'unknown',
      httpStatus: r.status,
      reason: `${BOT_WALLED.test(u.hostname) ? 'bot-walled' : 'blocked'}-${r.status}`,
      finalUrl: r.finalUrl,
    };
  }
  if (r.status >= 400) return { status: 'dead', httpStatus: r.status, reason: `http-${r.status}`, finalUrl: null };

  // 202 Accepted is not "here is the document" — it is "we have taken your request under
  // advisement", which is what IEEE Xplore answers a datacentre IP with while it decides whether
  // you are a robot. Measured: ieeexplore.ieee.org/document/8490316 returns 202 with no article,
  // and reading that as proof of existence would let every IEEE link through unchecked. The other
  // non-200 successes are similar non-answers (204 No Content, 205 Reset).
  if (r.status !== 200 && r.status !== 203 && r.status !== 206) {
    return { status: 'unknown', httpStatus: r.status, reason: `inconclusive-${r.status}`, finalUrl: r.finalUrl };
  }

  if (r.body && SOFT_404_TITLE.test(r.body)) {
    return { status: 'dead', httpStatus: r.status, reason: 'soft-404', finalUrl: null };
  }
  return { status: 'ok', httpStatus: r.status, reason: 'ok', finalUrl: r.finalUrl, title: extractTitle(r.body) };
}

// ── Cache ───────────────────────────────────────────────────────────────────

async function cached(url: string): Promise<ProbeVerdict | null> {
  try {
    const r = await query<{ ok: any; status: any; reason: string; final_url: string | null; title: string | null; checked_at: any }>(
      'select ok, status, reason, final_url, title, checked_at from link_checks where url=$1', [url]);
    const row = r.rows[0];
    if (!row) return null;
    // `ok` is the stored boolean; the three-valued status is recovered from `reason`, which is the
    // column that carries it. Storing both keeps the table readable by hand without a join.
    const status: LinkStatus = row.reason === 'ok' || row.reason === 'probe-ok' ? 'ok'
      : /^(http-|probe-missing|soft-404|unparseable)/.test(row.reason) ? 'dead' : 'unknown';
    if (Date.now() - new Date(row.checked_at).getTime() > TTL[status]) return null;
    return { status, httpStatus: row.status == null ? null : Number(row.status), reason: row.reason, finalUrl: row.final_url, title: row.title ?? undefined };
  } catch { return null; }
}

async function remember(url: string, v: ProbeVerdict): Promise<void> {
  try {
    await query(
      `insert into link_checks (url, ok, status, reason, final_url, title, checked_at) values ($1,$2,$3,$4,$5,$6,now())
       ${upsert('url', 'ok=excluded.ok, status=excluded.status, reason=excluded.reason, final_url=excluded.final_url, title=excluded.title, checked_at=now()',
        'ok=values(ok), status=values(status), reason=values(reason), final_url=values(final_url), title=values(title), checked_at=now()')}`,
      [url, v.status === 'ok', v.httpStatus, v.reason.slice(0, 120), v.finalUrl?.slice(0, 700) ?? null, v.title?.slice(0, 250) ?? null]);
  } catch { /* the check still stands for this run; only the memory of it is lost */ }
}

// ── Public API ──────────────────────────────────────────────────────────────

/** Verify one URL, using the shared cache. */
export async function verifyLink(raw: string): Promise<LinkResult> {
  const url = canonicalizeUrl(raw);
  if (!url) {
    return { url: String(raw).slice(0, MAX_URL), original: String(raw), status: 'dead', httpStatus: null, reason: 'not-an-http-url', finalUrl: null, cached: false };
  }
  const hit = await cached(url);
  if (hit) return { url, original: String(raw), ...hit, cached: true };
  const live = await probeLive(url);
  await remember(url, live);
  return { url, original: String(raw), ...live, cached: false };
}

/**
 * Verify a batch, bounded in parallelism.
 *
 * Six links checked one at a time is six sequential round trips on a generation path a person is
 * already waiting on; six at once is one. The cap exists because a generation can legitimately ask
 * for more, and firing thirty simultaneous requests at one documentation host is how a verifier
 * becomes the thing that gets rate-limited.
 */
export async function verifyLinks(urls: string[], concurrency = 6): Promise<LinkResult[]> {
  const out: LinkResult[] = new Array(urls.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, urls.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= urls.length) return;
      out[i] = await verifyLink(urls[i]).catch((e) => ({
        url: urls[i], original: urls[i], status: 'unknown' as const, httpStatus: null,
        reason: `checker-failed: ${e instanceof Error ? e.message.slice(0, 60) : e}`, finalUrl: null, cached: false,
      }));
    }
  });
  await Promise.all(workers);
  return out;
}

/** Human-readable one-liner for a provenance note / the Jobs list. */
export function summariseLinks(results: LinkResult[]): string {
  const n = (s: LinkStatus) => results.filter((r) => r.status === s).length;
  return `${n('ok')} verified reachable, ${n('dead')} dead, ${n('unknown')} unverifiable`;
}
