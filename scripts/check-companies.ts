import { COMPANY_SOURCES } from '../apps/api/src/ai/company-data.ts';
import { SECTOR_PROFILES, COMPANY_NAMES, companyCoverage, companyProfile } from '../apps/api/src/ai/companies.ts';

const known = new Set(COMPANY_SOURCES.map((c) => c.name.toLowerCase()));
const bad = [];
const dupes = [];
const seen = new Map();
for (const s of SECTOR_PROFILES) {
  for (const m of s.members) {
    if (!known.has(m.toLowerCase())) bad.push(`${s.id}: ${m}`);
    const prev = seen.get(m.toLowerCase());
    if (prev && prev !== s.id) dupes.push(`${m}: ${prev} + ${s.id}`);
    seen.set(m.toLowerCase(), s.id);
  }
}
console.log(`vocabulary        : ${COMPANY_SOURCES.length}`);
console.log(`picker names      : ${COMPANY_NAMES.length}`);
console.log(`sectors           : ${SECTOR_PROFILES.length}`);
console.log(`sector-mapped     : ${seen.size}`);
console.log(`NOT IN VOCAB      : ${bad.length}`);
for (const b of bad) console.log('   ✗ ' + b);
console.log(`IN TWO SECTORS    : ${dupes.length}`);
for (const d of dupes) console.log('   ✗ ' + d);

const cov = COMPANY_NAMES.map(companyCoverage);
console.log(`\ncoverage of ${cov.length} companies:`);
console.log(`  real GfG problems, >=20 : ${cov.filter((c) => c.rich).length}`);
console.log(`  real GfG problems, 1-19 : ${cov.filter((c) => c.gfgTotal > 0 && !c.rich).length}`);
console.log(`  company-specific profile: ${cov.filter((c) => c.profile === 'company').length}`);
console.log(`  sector profile          : ${cov.filter((c) => c.profile === 'sector').length}`);
console.log(`  NO grounding at all     : ${cov.filter((c) => c.profile === 'none' && c.gfgTotal === 0).length}`);

console.log('\nthe companies the user named:');
for (const q of ['Arista Networks', 'InMobi', 'Nvidia', 'Zomato', 'Sprinklr', 'Quadeye']) {
  const c = companyCoverage(q);
  const p = companyProfile(q);
  console.log(`  ${q.padEnd(17)} gfg=${String(c.gfgTotal).padStart(3)}  profile=${c.profile.padEnd(7)} ${c.sector ? '(' + c.sector + ')' : ''}${p ? '' : '  <-- NO GROUNDING'}`);
}

const orphans = cov.filter((c) => c.profile === 'none' && c.gfgTotal === 0).map((c) => c.name);
console.log(`\nungrounded (${orphans.length}), first 40:`);
console.log('  ' + orphans.slice(0, 40).join(', '));
