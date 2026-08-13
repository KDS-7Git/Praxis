// Regenerate apps/api/src/ai/company-data.ts.
//
//   node scripts/probe-companies.mjs [outfile]
//
// Three stages, all of them network-bound and all of them run against someone else's free API, so
// this is deliberately serial with a small gap between calls. It is a once-in-a-while script.
//
//   1. VOCABULARY — the directory names of the community LeetCode company-tag repo
//      (github.com/liquidslr/leetcode-company-wise-problems), unioned with EXTRA below.
//      Only the NAMES are taken. That repo carries no licence and its CSVs are scraped LeetCode
//      Premium data, so the problem lists are not ours to vendor; a list of employer names is
//      factual vocabulary, and it is the most complete one publicly available.
//   2. COVERAGE — every name probed against GeeksforGeeks' first-party company endpoint, recording
//      its real `total`. LeetCode itself cannot be a source: `companyTags` is null anonymously and
//      /problemset/company/<x>/ answers 403.
//   3. ALIASES — the spelling GfG actually answers to, where it differs from the display name.
//
// Two traps this script exists to avoid, both of which produced silently wrong data on the first
// attempt:
//   • GfG returns BOTH `total` (all matching problems) and `count` (rows on THIS page, max 30).
//     Reading `count` floors every large company at exactly 30.
//   • Taking the display name literally reports zero for Meta, SAP, Walmart Labs and X, which
//     between them have 161 tagged problems under Facebook / SAP Labs / Walmart / Twitter.
import { writeFileSync } from 'node:fs';

const OUT = process.argv[2] || new URL('../apps/api/src/ai/company-data.ts', import.meta.url).pathname;
const UA = { 'user-agent': 'Mozilla/5.0 (praxis company-vocab probe)' };
const GFG = (name) =>
  'https://practiceapi.geeksforgeeks.org/api/vr/problems/?pageMode=explore&page=1'
  + `&company=${encodeURIComponent(name)}`;

/** Real employers the repo does not list. Every one is probed below; none is invented. */
const EXTRA = [
  'Quadeye', 'Mphasis', 'Zensar', 'Broadcom', 'Marvell', 'Micron', 'Arm', 'Ericsson',
  'Games24x7', 'Innovaccer', 'Postman', 'Chargebee', 'BrowserStack', 'Talkdesk',
  'Adyen', 'Figma', 'Canva', 'Discord', 'Elastic', 'HashiCorp', 'Airtable', 'Amplitude',
  'Anthropic', 'Cohere', 'Mistral AI', 'Perplexity', 'Hugging Face', 'Together AI',
  'Nomura', 'Natwest', 'Standard Chartered', 'Kotak Mahindra', 'ICICI Bank', 'HDFC Bank',
  'Rakuten India', 'Siemens Healthineers', 'Bajaj Finserv',
  // GfG tags these and the repo does not list them at all.
  'Hike', 'Times Internet',
];

/** repo/display name → the spelling GfG answers to. Measured, not guessed. */
const GFG_ALIAS = {
  Meta: 'Facebook', SAP: 'SAP Labs', 'Walmart Labs': 'Walmart', X: 'Twitter', tcs: 'tcs',
  carwale: 'carwale', redbus: 'redbus', eBay: 'eBay',
};
/** Display spelling, where the repo's directory name is not what a user would expect to read. */
const DISPLAY = {
  tcs: 'TCS', oyo: 'OYO', jio: 'Jio', peak6: 'PEAK6', blinkit: 'Blinkit', redbus: 'redBus',
  carwale: 'CarWale', smartnews: 'SmartNews', thoughtspot: 'ThoughtSpot', opentext: 'OpenText',
  instabase: 'Instabase', fourkites: 'FourKites', ciena: 'Ciena', razorpay: 'Razorpay',
  'persistent systems': 'Persistent Systems', 'josh technology': 'Josh Technology',
  'zeta suite': 'Zeta Suite', 'Analytics quotient': 'Analytics Quotient', 'DP world': 'DP World',
  Pwc: 'PwC', 'Walmart Labs': 'Walmart', X: 'X (Twitter)',
};
/** Other names the same employer is commonly searched under. */
const ALSO_KNOWN = { Meta: ['Facebook'], 'X (Twitter)': ['Twitter', 'X'], SAP: ['SAP Labs'], Walmart: ['Walmart Labs'] };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function repoCompanies() {
  const r = await fetch('https://api.github.com/repos/liquidslr/leetcode-company-wise-problems/contents/', { headers: UA });
  if (!r.ok) throw new Error(`github HTTP ${r.status}`);
  return (await r.json()).filter((x) => x.type === 'dir').map((x) => x.name);
}

/** How many problems GfG genuinely associates with this spelling. `total`, never `count`. */
async function gfgTotal(name) {
  try {
    const r = await fetch(GFG(name), { headers: UA, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return 0;
    return Number((await r.json()).total) || 0;
  } catch {
    return 0;
  }
}

const repo = await repoCompanies();
console.log(`repo companies: ${repo.length}`);

// Probe under whichever spelling GfG is known to answer to, so an alias never reads as zero.
const names = [...new Set([...repo, ...EXTRA])];
const probeUnder = [...new Set(names.map((n) => GFG_ALIAS[n] || n))];
const totals = {};
let done = 0;
for (const n of probeUnder) {
  totals[n] = await gfgTotal(n);
  if (++done % 25 === 0) console.log(`  ${done}/${probeUnder.length} probed · ${Object.values(totals).filter(Boolean).length} with problems`);
  await sleep(120);
}

const rows = names.map((raw) => {
  const display = DISPLAY[raw] || raw;
  const tag = GFG_ALIAS[raw] || (display === raw ? undefined : raw);
  return {
    display,
    tag: tag === display ? undefined : tag,
    total: totals[GFG_ALIAS[raw] || raw] ?? 0,
    aka: ALSO_KNOWN[display],
  };
}).sort((a, b) => a.display.localeCompare(b.display));

const withData = rows.filter((r) => r.total > 0);
const t = (n) => totals[n] ?? 0;
const aliased = t('Facebook') + t('SAP Labs') + t('Walmart') + t('Twitter');

const src = `/**
 * The company vocabulary, and what we can actually source for each one.
 *
 * GENERATED — do not hand-edit. Regenerate with scripts/probe-companies.mjs.
 *
 *  1. The NAMES come from the community LeetCode company-tag repo
 *     (github.com/liquidslr/leetcode-company-wise-problems), unioned with names GfG tags that the
 *     repo does not list, plus a short hand-checked list of real employers it misses. Only the names
 *     are taken: that repo carries NO licence and its CSVs are scraped LeetCode Premium data, so the
 *     problem lists are not ours to vendor — but a list of employer names is factual vocabulary, and
 *     it is the most complete one publicly available.
 *  2. Every name is then probed against GeeksforGeeks' first-party company endpoint and its real
 *     \`total\` recorded. That is the number of problems we can genuinely serve.
 *
 * Why step 2 is not optional: LeetCode's own \`companyTags\` returns null anonymously and
 * /problemset/company/<x>/ answers 403, so LeetCode cannot be a source for us at all. GfG can.
 * ${withData.length} of ${names.length} names have GfG-tagged problems; the rest are selectable but must be served by the
 * generated-problem path, which is why \`gfgTotal\` is recorded rather than assumed.
 *
 * \`gfgTag\` is the spelling GfG actually answers to, and it is not cosmetic. GfG tags Meta's problems
 * "Facebook" (${t('Facebook')}), SAP's "SAP Labs" (${t('SAP Labs')}), Walmart Labs' "Walmart" (${t('Walmart')}) and X's "Twitter" (${t('Twitter')});
 * company=tcs returns ${t('tcs')} while company=TCS returns 0. Taking the display name literally
 * reported zero problems for four major employers that between them have ${aliased}.
 *
 * Measured ${new Date().toISOString().slice(0, 10)}. Counts drift as GfG retags; they are used for ranking and for
 * honest UI labels, never as a correctness assumption.
 */

export interface CompanySource {
  /** Display name, and the key every other layer uses. */
  name: string;
  /** GfG's own tag spelling, when it differs from \`name\`. */
  gfgTag?: string;
  /** Problems GfG actually associates with this company, measured. Absent means zero. */
  gfgTotal?: number;
  /** Other names the same employer is commonly searched under. */
  aliases?: string[];
}

export const COMPANY_SOURCES: CompanySource[] = [
${rows.map((r) => {
  const parts = [`name: ${JSON.stringify(r.display)}`];
  if (r.tag) parts.push(`gfgTag: ${JSON.stringify(r.tag)}`);
  if (r.total) parts.push(`gfgTotal: ${r.total}`);
  if (r.aka) parts.push(`aliases: ${JSON.stringify(r.aka)}`);
  return `  { ${parts.join(', ')} },`;
}).join('\n')}
];

/** Enough tagged problems to draw a varied interview from without repeating within a few rounds. */
export const RICH_ENOUGH = 20;
`;

writeFileSync(OUT, src);
console.log(`\nwrote ${OUT}`);
console.log(`  ${rows.length} companies · ${withData.length} with GfG problems · ${withData.filter((r) => r.total >= 20).length} with >= 20`);
console.log('\nafter regenerating, run:  npx tsx scripts/check-companies.ts');
console.log('  — it fails on any name that has neither tagged problems nor a house style, which is');
console.log('    the one failure mode this whole layer exists to remove.');
