import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.js';

export type FigureKind = 'tikz' | 'math';
export const FIGURE_KINDS: FigureKind[] = ['tikz', 'math'];

/** A rejected/failed render. `unavailable` means "no TeX on this box", not "bad input". */
export interface FigureError {
  error: string;
  detail?: string;
  /** The `! …` lines (plus a little context) lifted out of the LaTeX log. */
  log?: string[];
  unavailable?: boolean;
  timedOut?: boolean;
}
export interface FigureOk { hash: string; url: string; cached: boolean; bytes: number; ms: number; }
export type FigureResult = ({ ok: true } & FigureOk) | ({ ok: false } & FigureError);

// ── Cache location ───────────────────────────────────────────────────────────
// Content-addressed: <dir>/<sha256>.svg. The configured dir defaults to `data/
// figures` (gitignored), but on some hosts `data/` is owned by the docker
// volume and not writable by the app process. A cache is disposable, so rather
// than fail an otherwise-good compile we fall back to a private temp dir. The
// resolved dir is discovered once and used by BOTH the write and the read route.
let resolvedDir = config.figures.dir;
let cacheDirReady: Promise<string> | null = null;
async function resolveWritableDir(): Promise<string> {
  const candidates = [config.figures.dir, join(tmpdir(), 'praxis-figures')];
  for (const dir of candidates) {
    try {
      await mkdir(dir, { recursive: true });
      // Prove writability rather than trusting mkdir — a pre-existing dir owned
      // by another user succeeds at mkdir but rejects the write.
      const probe = join(dir, '.wtest');
      await writeFile(probe, '');
      await rm(probe, { force: true }).catch(() => {});
      if (dir !== config.figures.dir) console.warn(`[figures] ${config.figures.dir} not writable — caching to ${dir}`);
      resolvedDir = dir;
      return dir;
    } catch { /* try the next candidate */ }
  }
  throw new Error(`no writable figure cache dir (tried ${candidates.join(', ')})`);
}
const ensureCacheDir = () => (cacheDirReady ??= resolveWritableDir());

export const figureHash = (kind: FigureKind, source: string) =>
  createHash('sha256').update(`${kind}\0${source}`).digest('hex');

const svgPath = (hash: string) => join(resolvedDir, `${hash}.svg`);
/** Guard for the :hash route param — the hash is interpolated into a path. */
export const isValidHash = (h: string) => /^[0-9a-f]{64}$/.test(h);

// ── Security: source denylist ────────────────────────────────────────────────
// The *real* boundary is the engine sandbox (see `texEnv` below): -no-shell-escape
// plus openin_any/openout_any=p mean TeX itself refuses \write18 and any file access
// outside the compile directory. This denylist is defence-in-depth — it rejects the
// obvious attacks before we ever fork a process, and gives the author a clear message
// instead of a confusing LaTeX log.
const BANNED: { re: RegExp; why: string }[] = [
  // Shell execution. \write18 is TeX's shell-escape primitive; shellesc/\ShellEscape are
  // the package-level wrappers; \directlua/\latelua reach a full Lua interpreter on LuaTeX.
  { re: /\\write\s*18\b/i, why: '\\write18 (shell escape)' },
  { re: /\\ShellEscape\b/i, why: '\\ShellEscape (shell escape)' },
  { re: /\\directlua\b|\\latelua\b/i, why: '\\directlua / \\latelua (Lua execution)' },
  { re: /\\usepackage\s*(\[[^\]]*\])?\s*\{[^}]*\b(shellesc|luacode|luatex85|pythontex|minted)\b/i,
    why: 'a package that enables shell escape (shellesc / minted / pythontex / luacode)' },
  // Filesystem reach-out. Absolute or parent-relative \input/\include/\import pulls in
  // files outside the compile dir (e.g. \input{/etc/passwd} would typeset it into the SVG).
  { re: /\\(input|include|subfile|import|includegraphics)\s*(\[[^\]]*\])?\s*\{?\s*(\/|~|\.\.)/i,
    why: 'reading files by absolute or parent-relative path' },
  { re: /\\(openout|openin|read|write)\s*\d*\s*=/i, why: 'opening file streams (\\openout / \\openin / \\read)' },
  { re: /\\newread\b|\\newwrite\b/i, why: 'allocating file streams' },
  // Filter evasion. \catcode (and friends) re-map characters so that a later, innocuous
  // looking token expands into one of the primitives above — it defeats any textual scan,
  // so we refuse it outright rather than pretend to match on the rewritten form.
  { re: /\\catcode\b|\\lccode\b|\\uccode\b|\\endlinechar\b/i, why: '\\catcode games (filter evasion)' },
  { re: /\\csname\b/i, why: '\\csname (builds control sequences dynamically — filter evasion)' },
  // Ancillary: \immediate is only dangerous paired with the above, but it is never needed
  // in a figure and its presence is a strong smell.
  { re: /\\immediate\b/i, why: '\\immediate (only useful for file/shell writes here)' },
  { re: /\\special\s*\{\s*ps:/i, why: 'raw PostScript \\special (can reach the gs interpreter)' },
];

function screenSource(source: string): FigureError | null {
  if (typeof source !== 'string' || !source.trim()) return { error: 'source is required' };
  const bytes = Buffer.byteLength(source, 'utf8');
  if (bytes > config.figures.maxSourceBytes)
    return { error: `source too large (${bytes} bytes, limit ${config.figures.maxSourceBytes})` };
  for (const { re, why } of BANNED)
    if (re.test(source)) return { error: `Source rejected: uses ${why}. Figures are compiled in a restricted sandbox.` };
  return null;
}

// ── Document templates ───────────────────────────────────────────────────────
// The sandbox preloads exactly these. The list grew when figure *forms* arrived
// (src/figures/forms): a burn-down bar needs `patterns`, a layered stack needs `fit`
// and `backgrounds` to band behind its contents, an indexed array needs `matrix`, and
// a plot needs `plotmarks` and `intersections` to mark a point on a curve. Before
// that the loaded set could only really draw boxes and arrows, which is a large part
// of why every generated figure was boxes and arrows.
//
// Additive and safe for the cache: `figureHash` covers the source, not the preamble,
// so previously cached SVGs stay valid. `arrows` (the pre-2013 library) is
// deliberately absent — it collides with arrows.meta's tip definitions.
const TIKZ_LIBS = 'arrows.meta,positioning,calc,shapes.geometric,patterns,decorations.pathreplacing,'
  + 'fit,backgrounds,matrix,chains,shapes.misc,shapes.symbols,decorations.pathmorphing,'
  + 'decorations.markings,plotmarks,intersections';

/** Math sources that already open their own display environment must not be double-wrapped. */
const SELF_WRAPPING = /^\s*\\(begin\s*\{\s*(align|alignat|gather|multline|equation|array|cases|split|aligned|matrix|[bBpvV]matrix)\*?\s*\}|\[)/;

function document(kind: FigureKind, source: string, driver: 'dvi' | 'pdf'): string {
  // `dvisvgm` class option makes standalone emit the cropping \special the DVI path needs.
  const opts = driver === 'dvi' ? 'dvisvgm,border=2pt' : 'border=2pt';
  if (kind === 'math') {
    // `varwidth` is required, not cosmetic: plain standalone typesets the body in an hbox,
    // and display math (\[…\], align, gather) is illegal inside one — it fails with
    // "Bad math environment delimiter". varwidth uses a vertical box instead.
    const body = SELF_WRAPPING.test(source) ? source : `\\[\n${source}\n\\]`;
    return `\\documentclass[${opts},varwidth]{standalone}
\\usepackage{amsmath,amssymb}
\\begin{document}
${body}
\\end{document}
`;
  }
  return `\\documentclass[${opts}]{standalone}
\\usepackage{tikz}
\\usetikzlibrary{${TIKZ_LIBS}}
\\begin{document}
${source}
\\end{document}
`;
}

// ── Sandboxed process runner ─────────────────────────────────────────────────
// Same shape as code/runner.ts's `docker()`, but the isolation here comes from the TeX
// engine's own restricted mode rather than a container: TeX is the only thing we run, and
// it is the thing being restricted.
interface Ran { stdout: string; stderr: string; code: number; timedOut: boolean; }

function texEnv(dir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // 'p' = paranoid: no reads/writes outside the current directory, no dotfiles,
    // no absolute paths. This is what actually stops \input{/etc/passwd}.
    openin_any: 'p',
    openout_any: 'p',
    shell_escape: 'f',
    // Point HOME/TEXMFOUTPUT at the throwaway dir so nothing touches the real user tree
    // and no ~/.texmf config can re-enable shell escape behind our back.
    HOME: dir,
    TEXMFOUTPUT: dir,
    TEXMFVAR: join(dir, 'texmf-var'),
    SOURCE_DATE_EPOCH: '0', // deterministic output → stable bytes for a given source
  };
}

/** Run one binary with a hard timeout, killing the whole process group on expiry. */
function run(bin: string, args: string[], dir: string, timeoutMs: number): Promise<Ran> {
  return new Promise((resolve) => {
    // detached:true puts the child in its own process group so a runaway TeX that has
    // spawned helpers (mktextfm, etc.) is killed as a group, not orphaned.
    const child = spawn(bin, args, { cwd: dir, env: texEnv(dir), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, done = false;
    const cap = 512 * 1024;
    child.stdout.on('data', (d) => { if (stdout.length < cap) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (stderr.length < cap) stderr += d.toString(); });

    const kill = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone */ } };
    const timer = setTimeout(() => {
      timedOut = true;
      kill('SIGKILL'); // TeX in nonstopmode ignores SIGTERM often enough; don't negotiate
    }, timeoutMs);

    const finish = (code: number) => { if (done) return; done = true; clearTimeout(timer); resolve({ stdout, stderr, code, timedOut }); };
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code ?? -1));
  });
}

// ── LaTeX log parsing ────────────────────────────────────────────────────────
/**
 * Pull the useful part out of a LaTeX log: every `! …` error line, the `l.NN` line that
 * shows where it happened, and a little following context. Authors need this — a generic
 * 500 tells them nothing about why their diagram did not build.
 */
export function extractLogErrors(log: string, maxLines = 20): string[] {
  // TeX hard-wraps its log at ~79 columns, splitting messages mid-word ("D" / "id you
  // forget a semicolon?"). Rejoin those continuations before matching so the author sees
  // a whole sentence.
  const unwrapped: string[] = [];
  for (const raw of log.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    const prev = unwrapped[unwrapped.length - 1];
    if (prev !== undefined && prev.length >= 79 && line && !/^[!l]\./.test(line) && !line.startsWith('!')) {
      unwrapped[unwrapped.length - 1] = prev + line;
    } else unwrapped.push(line);
  }
  // Everything from "Here is how much of TeX's memory you used" on is bookkeeping.
  const end = unwrapped.findIndex((l) => /^Here is how much of TeX's memory/.test(l));
  const lines = (end >= 0 ? unwrapped.slice(0, end) : unwrapped)
    // Never leak the throwaway compile directory to the client — the author only cares
    // about the line number within their own source.
    .map((l) => l.replace(/\/tmp\/praxis-fig-[A-Za-z0-9]+\//g, '').replace(new RegExp(escapeRe(tmpdir()) + '/?', 'g'), ''));

  const out: string[] = [];
  const isErr = (l: string) => l.startsWith('!') || /^l\.\d+/.test(l) || /^[^\s:]*:\d+:/.test(l) || /\bError:/.test(l);
  for (let i = 0; i < lines.length && out.length < maxLines; i++) {
    if (!lines[i].trim() || !isErr(lines[i])) continue;
    for (let j = i; j < Math.min(i + 4, lines.length) && out.length < maxLines; j++) {
      const t = lines[j];
      // Drop the boilerplate LaTeX prints after every error; it tells the author nothing.
      if (!t || /^(See the .* documentation|Type\s+H <return>|\s*\.\.\.)/.test(t)) continue;
      if (!out.includes(t)) out.push(t.slice(0, 300));
    }
  }
  if (!out.length) {
    // No `!` line (e.g. dvisvgm failed, or TeX died before writing one) — fall back to the tail.
    for (const t of lines.filter((l) => l.trim()).slice(-maxLines)) out.push(t.slice(0, 300));
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── Toolchain probe ──────────────────────────────────────────────────────────
// Detected once. A deployment without TeX must boot fine and simply report the feature
// as unavailable, so the frontend can fall back to rendering the source as a code block.
export interface Toolchain { available: boolean; dvi: boolean; pdf: boolean; detail: string; }
let toolchain: Toolchain | null = null;

/**
 * Presence check. Exit code alone is not enough: `pdftocairo --version` prints nothing and
 * exits 99 ("no output format given") — only `-h` emits its banner. So callers can pass the
 * probe args plus a banner to match. A missing binary yields code -1 from spawn's 'error'.
 */
async function has(bin: string, args = ['--version'], banner?: RegExp): Promise<boolean> {
  const r = await run(bin, args, tmpdir(), 8000).catch(() => null);
  if (!r || r.timedOut) return false;
  if (banner) return banner.test(r.stdout + r.stderr);
  return r.code === 0;
}

export async function probeToolchain(): Promise<Toolchain> {
  if (toolchain) return toolchain;
  const [latex, dvisvgm, pdflatex, pdftocairo] = await Promise.all([
    has('latex'), has('dvisvgm'), has('pdflatex'),
    has('pdftocairo', ['-h'], /pdftocairo\s+version/i),
  ]);
  const dvi = latex && dvisvgm;
  const pdf = pdflatex && pdftocairo;
  const missing = [
    !latex && 'latex', !dvisvgm && 'dvisvgm', !pdflatex && 'pdflatex', !pdftocairo && 'pdftocairo',
  ].filter(Boolean).join(', ');
  toolchain = {
    available: dvi || pdf, dvi, pdf,
    detail: dvi || pdf
      ? `figure rendering enabled (${[dvi && 'latex→dvisvgm', pdf && 'pdflatex→pdftocairo'].filter(Boolean).join(', ')})`
      : `figure rendering DISABLED — missing: ${missing || 'LaTeX toolchain'}`,
  };
  return toolchain;
}
export const toolchainSync = (): Toolchain =>
  toolchain ?? { available: false, dvi: false, pdf: false, detail: 'toolchain not probed yet' };

// ── Concurrency gate ─────────────────────────────────────────────────────────
// A burst of distinct sources must not fork a LaTeX per request. Bounded actives plus a
// bounded queue — past that we shed load rather than pile up unbounded work.
let active = 0;
const waiters: (() => void)[] = [];
async function acquire(): Promise<boolean> {
  if (active < config.figures.concurrency) { active++; return true; }
  if (waiters.length >= config.figures.maxQueue) return false;
  await new Promise<void>((res) => waiters.push(res));
  active++;
  return true;
}
function release() { active--; waiters.shift()?.(); }

// Collapse concurrent requests for the same hash onto one compile.
const inflight = new Map<string, Promise<FigureResult>>();

// ── Compile ──────────────────────────────────────────────────────────────────
async function compile(kind: FigureKind, source: string, hash: string): Promise<FigureResult> {
  const t0 = Date.now();
  const tc = await probeToolchain();
  if (!tc.available)
    return { ok: false, unavailable: true, error: 'LaTeX toolchain is not installed on this server.', detail: tc.detail };

  if (!(await acquire()))
    return { ok: false, error: 'Figure renderer is busy — too many compiles queued. Retry shortly.' };

  const dir = await mkdtemp(join(tmpdir(), 'praxis-fig-'));
  try {
    const timeout = config.figures.timeoutMs;
    // Attempt 1: latex → DVI → dvisvgm --no-fonts. Vector paths, no browser font deps.
    // Attempt 2 (fallback): pdflatex → pdftocairo -svg, for inputs the DVI path chokes on
    // (e.g. anything pulling in a PDF-only graphic or a package that needs pdfTeX).
    const attempts: { engine: string; driver: 'dvi' | 'pdf' }[] = [];
    if (tc.dvi) attempts.push({ engine: 'latex', driver: 'dvi' });
    if (tc.pdf) attempts.push({ engine: 'pdflatex', driver: 'pdf' });

    let lastLog = '', timedOut = false;
    for (const { engine, driver } of attempts) {
      await writeFile(join(dir, 'fig.tex'), document(kind, source, driver), 'utf8');
      const tex = await run(engine, [
        '-no-shell-escape',        // belt: refuse \write18 even if the source smuggled one in
        '-interaction=nonstopmode', // never block waiting for input on an error
        '-halt-on-error',
        '-file-line-error',
        '-output-directory', dir,
        'fig.tex',
      ], dir, timeout);

      lastLog = await readFile(join(dir, 'fig.log'), 'utf8').catch(() => tex.stdout + tex.stderr);
      // A timeout means the *source* is too expensive, not that this driver is unsuitable —
      // retrying with pdflatex would just burn a second full timeout. Give up now.
      if (tex.timedOut) { timedOut = true; break; }
      if (tex.code !== 0) continue;

      const out = join(dir, 'fig.svg');
      const conv = driver === 'dvi'
        ? await run('dvisvgm', ['--no-fonts', '--exact-bbox', '--precision=6', '-o', out, join(dir, 'fig.dvi')], dir, timeout)
        : await run('pdftocairo', ['-svg', join(dir, 'fig.pdf'), out], dir, timeout);
      if (conv.timedOut) { timedOut = true; break; }
      if (conv.code !== 0) { lastLog = conv.stderr || conv.stdout || lastLog; continue; }

      const st = await stat(out).catch(() => null);
      if (!st || !st.size) { lastLog = conv.stderr || lastLog; continue; }
      if (st.size > config.figures.maxSvgBytes)
        return { ok: false, error: `Rendered SVG too large (${st.size} bytes, limit ${config.figures.maxSvgBytes}).` };

      const svg = await readFile(out);
      // The compile succeeded; caching is best-effort. If even the temp-dir
      // fallback can't be written, still return the SVG inline as a data URI so
      // the reader sees the diagram — a cache miss must never show raw source.
      try {
        const dir = await ensureCacheDir();
        await writeFile(join(dir, `${hash}.svg`), svg);
        return { ok: true, hash, url: `/api/figures/${hash}.svg`, cached: false, bytes: svg.length, ms: Date.now() - t0 };
      } catch (e: any) {
        cacheDirReady = null; // let a later request retry (dir may appear out of band)
        const dataUri = 'data:image/svg+xml;base64,' + svg.toString('base64');
        return { ok: true, hash, url: dataUri, cached: false, bytes: svg.length, ms: Date.now() - t0 };
      }
    }

    if (timedOut)
      return {
        ok: false, timedOut: true,
        error: `Figure compile exceeded the ${config.figures.timeoutMs} ms limit and was killed.`,
        detail: 'Simplify the diagram — very large \\foreach loops and unbounded macros will not finish.',
      };
    return { ok: false, error: 'LaTeX failed to compile this figure.', log: extractLogErrors(lastLog) };
  } finally {
    release();
    // Always clean the temp dir — success, failure, timeout, or throw.
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── Public entry point ───────────────────────────────────────────────────────
export interface RenderInput { kind: FigureKind; source: string; }

/** Render (or serve from cache) one figure. A cache hit never shells out. */
export async function renderFigure({ kind, source }: RenderInput): Promise<FigureResult> {
  if (!FIGURE_KINDS.includes(kind))
    return { ok: false, error: `kind must be one of: ${FIGURE_KINDS.join(', ')}` };
  const bad = screenSource(source);
  if (bad) return { ok: false, ...bad };

  const hash = figureHash(kind, source);
  const st = await stat(svgPath(hash)).catch(() => null);
  if (st?.size) return { ok: true, hash, url: `/api/figures/${hash}.svg`, cached: true, bytes: st.size, ms: 0 };

  const running = inflight.get(hash);
  if (running) return running;
  const p = compile(kind, source, hash).finally(() => inflight.delete(hash));
  inflight.set(hash, p);
  return p;
}

/** Read a cached SVG by hash, or null. Used by the (unauthenticated) asset route. */
export async function readCachedSvg(hash: string): Promise<Buffer | null> {
  if (!isValidHash(hash)) return null;
  // Resolve the writable dir first: a GET for a cached SVG can arrive before any
  // POST has pinned `resolvedDir`, and it must read from the same place we wrote.
  await ensureCacheDir().catch(() => {});
  return readFile(svgPath(hash)).catch(() => null);
}
