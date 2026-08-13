// Regenerate apps/api/src/ai/company-problems.ts — which problems each company actually asks.
//
//   node scripts/fetch-company-problems.mjs [outfile]
//
// Source: github.com/liquidslr/leetcode-company-wise-problems, one tarball rather than 2,350 raw
// requests. Per company it carries five CSVs — Thirty Days / Three Months / Six Months / More Than
// Six Months / All — with the columns:
//
//   Difficulty,Title,Frequency,Acceptance Rate,Link,Topics
//
// WHAT IS TAKEN, AND WHY THAT LINE IS WHERE IT IS
//
// Only the factual metadata: the problem's slug, title, difficulty, topic tags, how often the
// company asks it and how recently. That repo has no licence, so nothing creative is vendored —
// and LeetCode's problem PROSE is the creative part. We never copy it. At interview time the real
// statement is fetched live from LeetCode's own public GraphQL, which answers for non-premium
// problems without auth (only the company tags are Premium-gated, which is why this list has to
// come from somewhere else at all). So the statement a candidate reads is always first-party.
//
// `Acceptance Rate` is DROPPED. It reads 0.0057 for Two Sum, whose real acceptance is ~55%; the
// column is corrupt throughout and ranking on it would silently pick the wrong problems.
//
// RECENCY is the signal worth having and the reason this beats a flat frequency list: "Google asked
// this in the last 30 days" is a far better interview draw than "Google asked this once in 2019".
// The buckets are cumulative windows, so a problem's recency is the most recent bucket it appears
// in; `5. All.csv` is the authoritative membership list and supplies the frequency.
import { readdirSync, readFileSync, statSync, existsSync, mkdtempSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const OUT = process.argv[2] || new URL('../apps/api/src/ai/company-problems.ts', import.meta.url).pathname;
const TARBALL = 'https://api.github.com/repos/liquidslr/leetcode-company-wise-problems/tarball/main';
/** Problems kept per company, ranked by recency then frequency. 150 is ~150 interview rounds. */
const PER_COMPANY = 150;
const BUCKETS = [
  ['1. Thirty Days.csv', 1],
  ['2. Three Months.csv', 2],
  ['3. Six Months.csv', 3],
  ['4. More Than Six Months.csv', 4],
];
const DIFF = { EASY: 0, MEDIUM: 1, HARD: 2 };

/** Split one CSV line, honouring the quoted Topics field (which contains commas). */
function splitCsv(line) {
  const out = [];
  let cur = '', q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === ',' && !q) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function rowsOf(path) {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n').slice(1);
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const [difficulty, title, frequency, , link, topics] = splitCsv(line);
    const slug = String(link || '').match(/leetcode\.com\/problems\/([^/?#\s]+)/)?.[1];
    if (!slug) continue;
    out.push({
      slug,
      title: String(title || '').trim(),
      diff: DIFF[String(difficulty || '').trim().toUpperCase()] ?? 1,
      freq: Math.round(Number(frequency) || 0),
      topics: String(topics || '').split(',').map((t) => t.trim()).filter(Boolean),
    });
  }
  return out;
}

// ── fetch ───────────────────────────────────────────────────────────────────
const work = mkdtempSync(`${tmpdir()}/lc-company-`);
console.log(`fetching ${TARBALL}`);
execFileSync('curl', ['-sL', '-o', `${work}/repo.tar.gz`, TARBALL], { stdio: 'inherit' });
execFileSync('tar', ['xzf', `${work}/repo.tar.gz`, '-C', work]);
const ROOT = `${work}/${readdirSync(work).find((d) => d.startsWith('liquidslr-'))}`;
const companies = readdirSync(ROOT).filter((d) => statSync(`${ROOT}/${d}`).isDirectory()).sort();
console.log(`companies in repo: ${companies.length}`);

// ── shared tables, because companies overlap heavily ────────────────────────
// ~3.2k unique problems back ~13k company/problem pairs; storing each problem once and referring to
// it by index is what keeps this file a few hundred KB instead of several MB.
const topicIds = new Map();
const topicId = (t) => (topicIds.has(t) ? topicIds.get(t) : topicIds.set(t, topicIds.size).get(t));
const problemIds = new Map();
const problems = [];
const byCompany = {};

for (const co of companies) {
  const all = rowsOf(`${ROOT}/${co}/5. All.csv`);
  if (!all.length) continue;

  // Most recent bucket each slug appears in; absent from every window ⇒ older than six months.
  const recency = new Map();
  for (const [file, rank] of BUCKETS) {
    for (const r of rowsOf(`${ROOT}/${co}/${file}`)) {
      if (!recency.has(r.slug) || rank < recency.get(r.slug)) recency.set(r.slug, rank);
    }
  }

  const seen = new Set();
  const picked = [];
  for (const r of all) {
    if (seen.has(r.slug)) continue;
    seen.add(r.slug);
    if (!problemIds.has(r.slug)) {
      problemIds.set(r.slug, problems.length);
      problems.push([r.slug, r.title, r.diff, r.topics.map(topicId)]);
    }
    picked.push([problemIds.get(r.slug), r.freq, recency.get(r.slug) ?? 4]);
  }
  // Recency first, frequency to break ties: what they ask NOW outranks what they asked once.
  picked.sort((a, b) => a[2] - b[2] || b[1] - a[1]);
  byCompany[co] = picked.slice(0, PER_COMPANY);
}

const topics = [...topicIds.keys()];
const pairs = Object.values(byCompany).reduce((n, v) => n + v.length, 0);
const recent = Object.values(byCompany).filter((v) => v.some((p) => p[2] <= 2)).length;

const src = `/**
 * Which problems each company actually asks, and how recently.
 *
 * GENERATED — do not hand-edit. Regenerate with scripts/fetch-company-problems.mjs.
 *
 * Source: the community LeetCode company-tag repo
 * (github.com/liquidslr/leetcode-company-wise-problems). ONLY factual metadata is taken — slug,
 * title, difficulty, topic tags, frequency, recency. The problem PROSE is never vendored: at
 * interview time the statement is fetched live from LeetCode's own public GraphQL, which answers
 * for non-premium problems without auth. Company tags are the only Premium-gated part, which is
 * exactly why this list cannot come from LeetCode directly.
 *
 * The repo's \`Acceptance Rate\` column is dropped: it reads 0.0057 for Two Sum (really ~55%). It is
 * corrupt throughout, and ranking on it would quietly pick the wrong problems.
 *
 * \`r\` is recency — 1: asked in the last 30 days, 2: three months, 3: six months, 4: older. It is
 * the reason this beats a flat frequency list, and it is the primary sort key: what a company asks
 * NOW outranks what it asked once, years ago.
 *
 * ${companies.length} companies · ${problems.length} distinct problems · ${pairs} company/problem pairs.
 * ${recent} companies have at least one problem asked within three months.
 * Capped at ${PER_COMPANY} problems per company, ranked by recency then frequency.
 *
 * Snapshot taken ${new Date().toISOString().slice(0, 10)}; the upstream repo refreshes periodically.
 */

/** LeetCode topic tags, shared by index so the problem table stays small. */
export const LC_TOPICS: string[] = ${JSON.stringify(topics)};

/** [slug, title, difficulty (0 easy / 1 medium / 2 hard), topic indices] */
export type LcProblemRow = [string, string, number, number[]];

export const LC_PROBLEMS: LcProblemRow[] = [
${problems.map((p) => `  ${JSON.stringify(p)},`).join('\n')}
];

/** company → [problem index, frequency 0-100, recency 1-4], most recent first. */
export type LcCompanyRef = [number, number, number];

export const LC_BY_COMPANY: Record<string, LcCompanyRef[]> = {
${Object.entries(byCompany).map(([co, refs]) => `  ${JSON.stringify(co)}: ${JSON.stringify(refs)},`).join('\n')}
};

/** Enough tagged problems to draw a varied round from without repeating. */
export const LC_RICH_ENOUGH = 12;
`;

writeFileSync(OUT, src);
const sizes = Object.entries(byCompany).map(([co, v]) => [co, v.length]).sort((a, b) => b[1] - a[1]);
console.log(`\nwrote ${OUT}`);
console.log(`  ${companies.length} companies · ${problems.length} problems · ${pairs} pairs · ${topics.length} topics`);
console.log(`  ${sizes.filter(([, n]) => n >= 12).length} companies with >= ${12} problems`);
console.log('\ntop 10:');
for (const [co, n] of sizes.slice(0, 10)) console.log(`  ${String(n).padStart(4)}  ${co}`);
