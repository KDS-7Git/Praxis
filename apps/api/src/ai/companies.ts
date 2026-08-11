/**
 * Company interview targeting.
 *
 * Two layers, because no single source covers every company:
 *
 *  1. REAL DATA — GeeksforGeeks publishes its own company tags on a public, cookie-free endpoint
 *     (`?company=<Name>`), so an Amazon interview can draw from the 602 problems GfG actually
 *     associates with Amazon. This is first-party data, which is why it is preferred over any of
 *     the LeetCode company datasets on GitHub: those are scraped Premium data, almost all carry no
 *     licence, and LeetCode's own `companyTags` field returns null anonymously.
 *
 *  2. PATTERNS — when a company has no tagged problems (or the source is down), we do not silently
 *     serve a generic problem and call it an Amazon interview. Instead the model is given a factual
 *     profile of how that company actually interviews — the topics it favours, its round structure,
 *     its follow-up style — and generates a problem in that house style. The profile is what makes
 *     a generated question company-PLAUSIBLE rather than company-flavoured wallpaper.
 *
 * The profiles below describe *observable interview practice*, drawn from each company's published
 * process and widely-reported candidate experience. They are deliberately about topic emphasis and
 * round structure — things that are stable and checkable — not folklore about specific questions.
 */

export interface CompanyProfile {
  /** Display name, matching GfG's tag spelling where one exists. */
  name: string;
  /** GfG's own tag, when it differs from the display name. */
  gfgTag?: string;
  /** Topic areas this company leans on, most-emphasised first. */
  topics: string[];
  /** How the loop is structured — shapes what the interviewer should probe. */
  rounds: string;
  /** The house style of follow-up, which is what a candidate actually has to survive. */
  followUp: string;
}

export const COMPANY_PROFILES: CompanyProfile[] = [
  {
    name: 'Amazon',
    topics: ['arrays & strings', 'hash maps', 'trees & graphs (BFS/DFS)', 'heaps / top-k', 'sliding window', 'DP (moderate)'],
    rounds: 'Online assessment, then a loop mixing coding with Leadership-Principle behavioural questions; a Bar Raiser sits in and holds a separate bar.',
    followUp: 'Scale it: "now the input does not fit on one machine". Expect to justify design trade-offs out loud, and to be asked why you chose your structure over the obvious one.',
  },
  {
    name: 'Google',
    topics: ['graphs', 'dynamic programming', 'recursion & backtracking', 'binary search on the answer', 'string parsing', 'intervals'],
    rounds: 'Phone screen then an onsite loop of independent problem-solving rounds; the interviewer probes reasoning continuously rather than waiting for a finished answer.',
    followUp: 'Almost always a genuine extension of the same problem — a new constraint, a larger bound, or a variant question — asked once you commit to an approach. Communicating the why matters as much as the code.',
  },
  {
    name: 'Microsoft',
    topics: ['linked lists', 'trees', 'strings', 'arrays', 'recursion', 'design-lite / OOP modelling'],
    rounds: 'Several rounds of increasing seniority, often ending with an as-appropriate manager round; problems are practical rather than exotic.',
    followUp: 'Edge cases and correctness first, then "how would you test this?". Clean, readable, defensible code is weighted heavily.',
  },
  {
    name: 'Facebook',
    gfgTag: 'Facebook',
    topics: ['arrays & strings', 'graphs / BFS', 'intervals', 'sorting', 'hash maps', 'binary search'],
    rounds: 'Tightly timed rounds — commonly two problems in one 45-minute slot, so pace is itself part of the signal.',
    followUp: 'Speed and a working solution first; optimisation is discussed after something correct exists. Expect to be moved along briskly.',
  },
  {
    name: 'Apple',
    topics: ['arrays', 'strings', 'trees', 'systems-flavoured problems', 'memory-aware reasoning'],
    rounds: 'Team-specific loops that vary a lot by org; depth in the domain you claim on your CV is probed hard.',
    followUp: 'Expect concrete questions about how your answer behaves on real hardware and real inputs, not just asymptotics.',
  },
  {
    name: 'Bloomberg',
    topics: ['strings', 'arrays', 'hash maps', 'linked lists', 'stacks & queues', 'design of small data structures'],
    rounds: 'Practical coding rounds with a strong bias toward data-manipulation problems relevant to financial data.',
    followUp: 'Implementation detail and edge cases; often "now maintain this under updates" rather than a fresh problem.',
  },
  {
    name: 'Goldman Sachs',
    topics: ['arrays', 'maths & number theory', 'strings', 'sorting', 'probability-flavoured reasoning'],
    rounds: 'A CoderPad-style coding round plus discussion rounds; quantitative reasoning shows up alongside the coding.',
    followUp: 'Correctness under awkward inputs, and being able to reason about the numbers, not only the algorithm.',
  },
  {
    name: 'Uber',
    topics: ['graphs & shortest paths', 'hash maps', 'heaps', 'intervals', 'system-flavoured modelling'],
    rounds: 'Coding rounds plus a design-leaning discussion even at mid level, reflecting the marketplace/routing domain.',
    followUp: 'Real-world framing: geospatial constraints, concurrency, and what happens when the data arrives as a stream.',
  },
  {
    name: 'Samsung',
    topics: ['simulation', 'BFS/DFS on grids', 'backtracking', 'implementation-heavy problems'],
    rounds: 'Long-form implementation tests (notably the multi-hour SWC-style test in some regions) where getting a correct simulation out is the whole task.',
    followUp: 'Less about asymptotics, more about whether the implementation is exactly right under many rules interacting.',
  },
  {
    name: 'Zoho',
    topics: ['strings', 'arrays', 'pattern printing', 'basic DS implementation', 'practical programming'],
    rounds: 'Multi-stage same-day process: written/aptitude, then progressively harder programming rounds, then technical + HR.',
    followUp: 'Breadth and stamina over depth — many smaller problems rather than one hard one, with an emphasis on getting things fully working.',
  },
  {
    name: 'TCS',
    topics: ['aptitude-linked programming', 'strings', 'arrays', 'basic maths'],
    rounds: 'Standardised assessment (NQT-style) followed by technical and HR interviews.',
    followUp: 'Fundamentals and clarity; problems stay close to standard textbook forms.',
  },
  {
    name: 'Flipkart',
    topics: ['arrays', 'hash maps', 'trees', 'greedy', 'DP', 'machine-coding / low-level design'],
    rounds: 'DS/algo rounds plus a machine-coding round where you build a small working system in a fixed window.',
    followUp: 'Extensibility: "now add this requirement" against the code you just wrote.',
  },
];

const byName = new Map(COMPANY_PROFILES.map((p) => [p.name.toLowerCase(), p]));

export function companyProfile(name: string): CompanyProfile | null {
  return byName.get(String(name ?? '').trim().toLowerCase()) ?? null;
}

/** GfG's tag spelling for a company — "Meta" is tagged "Facebook" there, and company=Meta returns 0. */
export function gfgTagFor(name: string): string {
  const p = companyProfile(name);
  return p?.gfgTag ?? String(name ?? '').trim();
}

/**
 * The grounding block handed to the model when it must GENERATE a company-plausible problem
 * because no tagged problem was available. Returns '' for an unknown company, which the caller
 * must treat as "say you have no company data" rather than inventing a house style.
 */
export function companyStyleBrief(name: string): string {
  const p = companyProfile(name);
  if (!p) return '';
  return [
    `COMPANY: ${p.name}`,
    `Topics they actually favour: ${p.topics.join(', ')}.`,
    `Loop structure: ${p.rounds}`,
    `Follow-up style: ${p.followUp}`,
    'Write a problem that would be unremarkable in THAT loop — match the topic emphasis and the',
    'depth, not the branding. Never mention the company inside the problem statement.',
  ].join('\n');
}
