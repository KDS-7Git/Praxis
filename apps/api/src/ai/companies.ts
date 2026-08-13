/**
 * Company interview targeting.
 *
 * Four layers, because no single source covers every company:
 *
 *  1. LEETCODE COMPANY TAGS — which problems a company actually asks, and how recently, from the
 *     community tag repo (see company-problems.ts). This is the broadest source by a wide margin:
 *     143 companies have enough for a varied round, against 31 on GfG, and it is the only source
 *     that covers employers like Arista Networks (39 problems) or Nvidia (136) at all.
 *     Only the metadata is taken — slug, title, difficulty, topics, frequency, recency. The problem
 *     PROSE is never vendored: the statement is fetched live from LeetCode's own public GraphQL,
 *     which answers for non-premium problems without auth. Only `companyTags` is Premium-gated
 *     (re-verified: it still returns null anonymously, and /problemset/company/<x>/ answers 403),
 *     which is precisely why the tag list has to come from elsewhere.
 *     RECENCY is the part worth having: "asked in the last 30 days" is a far better draw than
 *     "asked once, years ago", so it is the primary sort key.
 *
 *  2. GEEKSFORGEEKS TAGS — GfG publishes its own company tags on a public, cookie-free endpoint
 *     (`?company=<Name>`), first-party and licence-clean. Narrower, but it covers Indian-market
 *     employers the LeetCode repo is thin on, and it carries full statements directly. Used when
 *     LeetCode has nothing for this company, and as the fallback when LeetCode is unreachable.
 *
 *  3. COMPANY PATTERNS — when a company has no tagged problems (or the source is down), we do not
 *     silently serve a generic problem and call it an Amazon interview. The model is given a factual
 *     profile of how that company actually interviews — the topics it favours, its round structure,
 *     its follow-up style — and generates a problem in that house style.
 *
 *  4. SECTOR PATTERNS — the vocabulary is 509 companies (see company-data.ts) and most have no
 *     tagged problems, so layer 3 cannot be hand-written for all of them, and inventing 400 styles
 *     would be exactly the folklore this file avoids. Instead, companies are grouped by the thing
 *     that genuinely predicts their loop: a quant fund, a networking company and an IT-services firm
 *     interview in recognisably different ways, and that difference is stable and checkable. A
 *     company with no profile and no sector gets NO style brief at all, and the caller must say it
 *     has no company data rather than pretend.
 *
 * The profiles below describe *observable interview practice*, drawn from each company's published
 * process and widely-reported candidate experience. They are deliberately about topic emphasis and
 * round structure — things that are stable and checkable — not folklore about specific questions.
 */
import { COMPANY_SOURCES, RICH_ENOUGH, type CompanySource } from './company-data.js';
import { LC_BY_COMPANY, LC_PROBLEMS, LC_TOPICS, LC_RICH_ENOUGH } from './company-problems.js';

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
  /** Set when this profile was derived from the company's sector rather than the company itself, so
   *  the brief can say so instead of overclaiming. */
  viaSector?: string;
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
    // GfG tags these problems "Facebook", not "Meta" — company=Meta returns 0, company=Facebook 51.
    name: 'Meta',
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

// ── Sector patterns ─────────────────────────────────────────────────────────
/**
 * What actually predicts a loop when we have no company-specific profile.
 *
 * These are grouped by hiring practice, not by industry vanity: a quant fund and a networking
 * company both hire "software engineers" and interview almost nothing alike. Every sector below is
 * described in terms that a candidate who has sat those loops would recognise, and membership is
 * deliberately conservative — a company only appears where its sector is unambiguous. Getting this
 * wrong is worse than leaving it out, because "Zomato interviews like a hedge fund" would send the
 * candidate to prepare the wrong thing entirely.
 */
export interface SectorProfile {
  id: string;
  label: string;
  topics: string[];
  rounds: string;
  followUp: string;
  members: string[];
}

export const SECTOR_PROFILES: SectorProfile[] = [
  {
    id: 'quant', label: 'quantitative trading / HFT',
    topics: ['probability & expected value', 'combinatorics', 'arrays & prefix sums', 'maths-heavy puzzles', 'bit manipulation', 'complexity under latency constraints'],
    rounds: 'Aptitude/maths screen, then rounds mixing probability and brainteasers with coding; speed and precision under time pressure are themselves the signal, and mental arithmetic is often tested directly.',
    followUp: 'Expected value and edge-case reasoning stated out loud, then "make it faster" in the constant-factor sense — cache behaviour, allocations, branch cost — not just a better big-O.',
    members: [
      'AQR Capital Management', 'Akuna Capital', 'Arcesium', 'Bridgewater Associates', 'CTC',
      'Citadel', 'DE Shaw', 'DRW', 'Edelweiss Group', 'GSA Capital', 'Graviton', 'Hudson River Trading',
      'IMC', 'IVP', 'Jane Street', 'Jump Trading', 'MSCI', 'Millennium', 'Optiver', 'PEAK6',
      'Point72', 'Quadeye', 'SIG', 'Squarepoint Capital', 'Tower Research Capital', 'Trexquant',
      'Two Sigma', 'Virtu Financial', 'WorldQuant',
    ],
  },
  {
    id: 'netsys', label: 'networking, systems, storage and silicon',
    topics: ['C / pointers & memory', 'bit manipulation', 'linked lists & trees', 'OS and networking internals', 'concurrency', 'cache- and memory-aware reasoning'],
    rounds: 'Coding rounds that stay close to the metal, usually with at least one round on operating systems, networking or the domain the team owns; language depth is probed rather than assumed.',
    followUp: 'What happens under real constraints — fixed buffers, alignment, packet loss, many cores — and how you would test it. Asymptotics alone rarely satisfies.',
    members: [
      'AMD', 'Akamai', 'Arista Networks', 'Arm', 'Bosch', 'Broadcom', 'Cadence', 'Ciena', 'Cisco',
      'Citrix', 'Cloudera', 'Cloudflare', 'Cohesity', 'Commvault', 'CrowdStrike', 'Dell', 'Druva',
      'Ericsson', 'Fortinet', 'Garmin', 'HP', 'HPE', 'Honeywell', 'Huawei', 'Intel', 'Juniper Networks',
      'KLA', 'Komprise', 'Marvell', 'MathWorks', 'Micron', 'NetApp', 'Netskope', 'Nokia', 'Nutanix',
      'Nvidia', 'Okta', 'Palo Alto Networks', 'Pure Storage', 'Qualcomm', 'Rubrik', 'SOTI', 'Siemens',
      'Splunk', 'Sumo Logic', 'Synopsys', 'Tanium', 'Tejas Networks', 'Teradata', 'Texas Instruments',
      'ThousandEyes', 'VMware', 'Veritas', 'WatchGuard', 'Western Digital', 'ZScaler',
    ],
  },
  {
    id: 'services', label: 'IT services and consulting',
    topics: ['aptitude-linked programming', 'strings & arrays', 'basic data structures', 'SQL', 'OOP fundamentals'],
    rounds: 'A standardised assessment (aptitude + a little coding) followed by technical and HR rounds; volume hiring means the bar is breadth of fundamentals rather than algorithmic depth.',
    followUp: 'Textbook correctness and clear explanation. Problems stay close to standard forms, and being able to state what your code does line by line matters more than optimality.',
    members: [
      'Accenture', 'Accolite', 'Altimetrik', 'Amdocs', 'Analytics Quotient', 'CEDCOSS', 'Capgemini',
      'Coforge', 'Cognizant', 'ConsultAdd', 'DXC Technology', 'Deloitte', 'Devsinc', 'EPAM Systems',
      'EY', 'FPT', 'Genpact', 'HCL', 'HashedIn', 'Infosys', 'LTI', 'Luxoft', 'MAQ Software',
      'McKinsey', 'MindTree', 'Mitsogo', 'Mountblue', 'Mphasis', 'Nagarro', 'Persistent Systems',
      'Publicis Sapient', 'PwC', 'QBurst', 'Sigmoid', 'TCS', 'Tech Mahindra', 'ThoughtWorks',
      'Tiger Analytics', 'Toptal', 'Trilogy', 'Turing', 'Virtusa', 'Wipro', 'Wissen Technology',
      'ZS Associates', 'Zensar', 'Josh Technology', 'Zopsmart', 'Larsen & Toubro', 'Nielsen',
      'Softwire', 'Thomson Reuters', 'Works Applications',
    ],
  },
  {
    id: 'consumer-india', label: 'Indian consumer internet and fintech',
    topics: ['arrays & hash maps', 'trees & graphs', 'greedy', 'moderate DP', 'machine coding / low-level design', 'practical system design'],
    rounds: 'DS/algo rounds plus a machine-coding or LLD round where you build a small working system in a fixed window, then a hiring-manager round; product sense often comes up alongside the code.',
    followUp: '"Now add this requirement" against the code you just wrote — extensibility under a changing spec, and what breaks at scale on a real traffic pattern.',
    members: [
      'Acko', 'Airtel', 'BharatPe', 'Blinkit', 'CARS24', 'CRED', 'CarWale', 'Cashfree', 'Cleartrip',
      'CureFit', 'Darwinbox', 'Delhivery', 'DeltaX', 'DevRev', 'Dream11', 'Dunzo', 'Freecharge',
      'Games24x7', 'Gameskraft', 'Groww', 'Hiver', 'Hotstar', 'INDmoney', 'Info Edge', 'Innovaccer',
      'Jio', 'Juspay', 'Lendingkart Technologies', 'Lenskart', 'Licious', 'Meesho', 'Mindtickle',
      'Moengage', 'Myntra', 'Navi', 'NinjaCart', 'Nykaa', 'OYO', 'Ola Cabs', 'PayU', 'Paytm',
      'PhonePe', 'Razorpay', 'ShareChat', 'Slice', 'Swiggy', 'Tekion', 'Urban Company', 'WinZO',
      'Zepto', 'Zeta', 'Zeta Suite', 'Zluri', 'Zomato', 'redBus', 'thoughtspot', 'InMobi', 'Media.net',
    ],
  },
  {
    id: 'bank-fin', label: 'banks, brokerages and payments',
    topics: ['arrays & strings', 'maths & number theory', 'sorting', 'hash maps', 'SQL & data modelling', 'correctness under awkward input'],
    rounds: 'A coding round (often CoderPad-style) plus discussion rounds; domain and quantitative reasoning appear alongside the algorithms, and there is usually a values/behavioural round with real weight.',
    followUp: 'Precision over cleverness: rounding, overflow, currency and date edge cases, auditability, and what happens when the input is dirty.',
    members: [
      'Adyen', 'American Express', 'Aon', 'BILL Holdings', 'BNY Mellon', 'BitGo', 'BlackRock',
      'BlackStone', 'Bank of America', 'Barclays', 'Block', 'Brex', 'CME Group', 'Capital One',
      'Chime', 'Circle', 'Citigroup', 'Coinbase', 'Credit Karma', 'Deutsche Bank', 'EarnIn',
      'FactSet', 'Fidelity', 'Geico', 'Guidewire', 'HDFC Bank', 'HSBC', 'ICICI Bank', 'J.P. Morgan',
      'Kotak Mahindra', 'Mastercard', 'Natwest', 'Nomura', 'OKX', 'PayPal', 'PayPay', 'Paycom',
      'RBC', 'Remitly', 'Revolut', 'Ripple', 'Robinhood', 'SoFi', 'Societe Generale',
      'Standard Chartered', 'Stripe', 'Tinkoff', 'UBS', 'USAA', 'Upstart', 'Vanguard', 'Wealthfront',
      'Wells Fargo', 'Wise', 'Bajaj Finserv', 'Affirm', 'Airwallex', 'NCR',
      'National Payments Corporation of India',
    ],
  },
  {
    id: 'saas', label: 'B2B SaaS and developer infrastructure',
    topics: ['hash maps & sets', 'strings & parsing', 'trees', 'API and schema design', 'concurrency basics', 'practical system design'],
    rounds: 'A practical coding round often closer to real work than to contest problems (extend a class, parse a format, fix a bug), plus a system-design round even at mid level.',
    followUp: 'Interfaces and failure modes: what your API does on bad input, how it behaves under retries, and how you would extend it without breaking callers.',
    members: [
      'Airtable', 'Amplitude', 'Anthropic', 'AppDynamics', 'AppFolio', 'Asana', 'Atlassian',
      'Attentive', 'Autodesk', 'Avalara', 'Bentley Systems', 'Box', 'Braze', 'BrowserStack',
      'Canonical', 'Chargebee', 'Clari', 'Cohere', 'Confluent', 'Coveo', 'Databricks', 'Datadog',
      'Dataminr', 'Docusign', 'Dropbox', 'Elastic', 'Figma', 'Flexera', 'FreshWorks', 'GE Digital',
      'GoDaddy', 'Grammarly', 'Gusto', 'HashiCorp', 'Harness', 'Highspot', 'Hubspot', 'Hugging Face',
      'Informatica', 'Instabase', 'LiveRamp', 'Miro', 'Mistral AI', 'Mixpanel', 'MongoDB',
      'Moveworks', 'Microstrategy', 'Netsuite', 'Notion', 'OpenAI', 'OpenText', 'Odoo', 'Otter.ai',
      'Palantir Technologies', 'Perplexity', 'Postman', 'Qualtrics', 'Rippling', 'Samsara',
      'Scale AI', 'Sentry', 'ServiceNow', 'Smartsheet', 'Snowflake', 'Squarespace', 'Talkdesk',
      'Together AI', 'Twilio', 'UKG', 'UiPath', 'Veeva Systems', 'Verkada', 'Wix', 'Workday',
      'Zendesk', 'Zenefits', 'Zoom', 'athenahealth', 'Devtron', 'FourKites', 'Celigo',
      'Apollo.io', 'Canva', 'Criteo', 'CVENT', 'Hive', 'IXL', 'Karat', 'Liftoff', 'Mapbox', 'Moloco',
      'Rokt', 'SAP', 'Sprinklr', 'StackAdapt', 'Stackline', 'The Trade Desk', 'Toast', 'Yext',
      'BrowserStack', 'Postman', 'Chargebee', 'Talkdesk',
    ],
  },
  {
    id: 'marketplace', label: 'marketplaces, travel, delivery and retail tech',
    topics: ['graphs & shortest paths', 'intervals & scheduling', 'heaps / top-k', 'hash maps', 'search & ranking basics', 'streaming data'],
    rounds: 'Coding rounds plus a design-leaning discussion reflecting the marketplace domain — matching, pricing, inventory, routing — even for non-senior roles.',
    followUp: 'Real-world framing: geospatial and time-zone constraints, stale data, concurrent updates to the same inventory, and what happens when events arrive out of order.',
    members: [
      'Agoda', 'Airbnb', 'Alibaba', 'Amadeus', 'Avito', 'Baidu', 'Bolt', 'Booking.com', 'ByteDance',
      'Careem', 'Chewy', 'Compass', 'Coupang', 'DP World', 'DoorDash', 'Deliveroo', 'Expedia',
      'Faire', 'Fastenal', 'Flexport', 'Flipkart', 'Gojek', 'Grab', 'Groupon', 'Grubhub', 'Hertz',
      'Instacart', 'Kakao', 'LINE', 'Lowe\'s', "Lyft", 'MakeMyTrip', 'Mercari', 'NetEase', 'Navan',
      'Nextdoor', 'Nike', 'Nordstrom', 'Opendoor', 'Ozon', 'Poshmark', 'Postmates', 'Rakuten',
      'Rakuten India', 'Shopee', 'Shopify', 'Snapdeal', 'Target', 'Tencent', 'Tesco', 'Tripadvisor',
      'Turo', 'Turvo', 'VK', 'Walmart', 'Wayfair', 'Whatnot', 'Wish', 'Yandex', 'Yelp', 'Zalando',
      'Zillow', 'eBay', 'Fiverr', 'Houzz', 'Indeed', 'ZipRecruiter',
    ],
  },
  {
    id: 'games-media', label: 'games, streaming and social media',
    topics: ['arrays & simulation', 'geometry & vectors', 'graphs', 'state machines', 'performance in a frame budget', 'caching'],
    rounds: 'Coding rounds plus a domain round on rendering, gameplay systems, or media pipelines depending on the team; C++ depth is common on the games side.',
    followUp: 'Behaviour under a hard time budget — per-frame cost, allocation, and what you would cut first when it is too slow.',
    members: [
      'Activision', 'Blizzard', 'Comcast', 'Disney', 'Duolingo', 'Electronic Arts', 'GSN Games',
      'Hulu', 'Machine Zone', 'Netflix', 'Niantic', 'Patreon', 'Pinterest', 'Pocket Gems', 'PornHub',
      'Quora', 'Reddit', 'Riot Games', 'Roblox', 'Roku', 'Snap', 'SoundHound', 'Spotify', 'TikTok',
      'Tinder', 'Twitch', 'Unity', 'Valve', 'Vimeo', 'Warnermedia', 'X (Twitter)', 'Yahoo', 'Zynga',
      'Coursera', 'Discord', 'Audible', 'Peloton', 'SmartNews', 'Sony', 'Hike', 'Times Internet',
    ],
  },
  {
    id: 'autonomy', label: 'autonomy, robotics, EV and aerospace/defence',
    topics: ['C++ & memory', 'geometry & linear algebra', 'graphs & search', 'sensor/data pipelines', 'concurrency', 'numerical care'],
    rounds: 'Coding rounds in C++ or Python plus a domain round on perception, planning, controls, or embedded systems; safety-critical thinking is probed explicitly.',
    followUp: 'What happens when a sensor lies, a message is late, or the numbers lose precision — and how you would prove the code is safe rather than merely passing.',
    members: [
      'Airbus SE', 'Anduril', 'Applied Intuition', 'Aurora', 'Axon', 'BP', 'Cruise', 'General Motors',
      'Lucid', 'Mobileye', 'Nuro', 'Pony.ai', 'Rivian', 'Roche', 'Siemens Healthineers', 'Tesla',
      'TuSimple', 'WeRide', 'Waymo', 'Zoox', 'GE Healthcare', 'Verily', 'Epic Systems', 'HiLabs',
      'National Instruments', 'Optum',
    ],
  },
];

const sectorOf = new Map<string, SectorProfile>();
for (const s of SECTOR_PROFILES) for (const m of s.members) sectorOf.set(m.toLowerCase(), s);

const sourceByName = new Map<string, CompanySource>();
for (const c of COMPANY_SOURCES) {
  sourceByName.set(c.name.toLowerCase(), c);
  // "Facebook" and "Twitter" must resolve to the Meta and X entries — a user who types the old name
  // should get the same interview, not an empty one.
  for (const a of c.aliases ?? []) if (!sourceByName.has(a.toLowerCase())) sourceByName.set(a.toLowerCase(), c);
}

/** Canonical display name for whatever the caller typed, so aliases collapse before any lookup. */
const canonical = (name: string): string => {
  const key = String(name ?? '').trim().toLowerCase();
  return sourceByName.get(key)?.name ?? byName.get(key)?.name ?? String(name ?? '').trim();
};
/** Exported so callers can fold a discovered/typed name into the vocabulary before deduping. */
export const canonicalCompany = canonical;

/** Every company the picker may offer, sorted for display. */
export const COMPANY_NAMES: string[] = COMPANY_SOURCES.map((c) => c.name)
  .concat(COMPANY_PROFILES.map((p) => p.name))
  .filter((n, i, a) => a.indexOf(n) === i)
  .sort((a, b) => a.localeCompare(b));

/** A problem a company is actually known to ask, with the metadata needed to pick and to explain
 *  the pick. `statement` is deliberately absent: it is fetched first-party at interview time. */
export interface CompanyProblem {
  slug: string;
  title: string;
  /** 'easy' | 'medium' | 'hard', as LeetCode grades it. */
  difficulty: string;
  topics: string[];
  /** 0-100, how often this company asks it relative to its other problems. */
  frequency: number;
  /** 1: asked in the last 30 days · 2: three months · 3: six months · 4: older. */
  recency: number;
}

const DIFFS = ['easy', 'medium', 'hard'];

// The repo's directory names are not our display names ("tcs", "X", "Walmart Labs"), so the index is
// built through canonical() — the same alias resolution every other lookup uses, rather than a
// second copy of the mapping that could drift out of step with the first.
const lcByCanonical = new Map<string, string>();
for (const key of Object.keys(LC_BY_COMPANY)) {
  const display = canonical(key).toLowerCase();
  // A company reachable under two repo spellings keeps the richer list.
  const prior = lcByCanonical.get(display);
  if (!prior || (LC_BY_COMPANY[key]?.length ?? 0) > (LC_BY_COMPANY[prior]?.length ?? 0)) {
    lcByCanonical.set(display, key);
  }
}

/**
 * The problems this company is known to ask, most recently-asked first.
 *
 * Ordering is the whole point: recency outranks frequency, so a round draws from what the company
 * asks NOW rather than from whatever it asked most often across all time.
 */
export function companyProblems(name: string): CompanyProblem[] {
  const repoKey = lcByCanonical.get(canonical(name).toLowerCase());
  const refs = repoKey ? LC_BY_COMPANY[repoKey] : undefined;
  if (!refs) return [];
  const out: CompanyProblem[] = [];
  for (const [idx, frequency, recency] of refs) {
    const row = LC_PROBLEMS[idx];
    if (!row) continue;
    const [slug, title, diff, topicIds] = row;
    out.push({
      slug, title,
      difficulty: DIFFS[diff] ?? 'medium',
      topics: topicIds.map((t) => LC_TOPICS[t]).filter(Boolean),
      frequency, recency,
    });
  }
  return out;
}

/** What we can actually source for a company, across every layer, so the UI can be honest instead
 *  of walking the candidate into a silent dead end. */
export function companyCoverage(name: string): {
  name: string; gfgTotal: number; lcTotal: number; lcRecent: number; rich: boolean;
  profile: 'company' | 'sector' | 'none'; sector?: string;
} {
  const display = canonical(name);
  const key = display.toLowerCase();
  const src = sourceByName.get(key);
  const exact = byName.get(key);
  const sector = sectorOf.get(key);
  const gfgTotal = src?.gfgTotal ?? 0;
  const lc = companyProblems(display);
  return {
    name: display,
    gfgTotal,
    lcTotal: lc.length,
    // Asked within three months. The number that says whether a round will feel current.
    lcRecent: lc.filter((p) => p.recency <= 2).length,
    // Either source having enough is enough; they are drawn from independently.
    rich: gfgTotal >= RICH_ENOUGH || lc.length >= LC_RICH_ENOUGH,
    profile: exact ? 'company' : sector ? 'sector' : 'none',
    sector: sector?.label,
  };
}

export function companyProfile(name: string): CompanyProfile | null {
  const display = canonical(name);
  const key = display.toLowerCase();
  const exact = byName.get(key);
  if (exact) return exact;
  // Fall back to the sector. Marked `viaSector` so the brief can say "companies of this kind"
  // rather than asserting a house style we do not actually have for this employer.
  const s = sectorOf.get(key);
  if (!s) return null;
  const src = sourceByName.get(key);
  return {
    name: display,
    gfgTag: src?.gfgTag,
    topics: s.topics, rounds: s.rounds, followUp: s.followUp, viaSector: s.label,
  };
}

/** GfG's tag spelling for a company. Not cosmetic: company=Meta returns 0 while company=Facebook
 *  returns 51, and company=tcs returns 15 while company=TCS returns 0. */
export function gfgTagFor(name: string): string {
  const display = canonical(name);
  const key = display.toLowerCase();
  return byName.get(key)?.gfgTag ?? sourceByName.get(key)?.gfgTag ?? display;
}

/**
 * The house style handed to the live INTERVIEWER, so its follow-ups sound like that company's loop
 * rather than a generic probe. Deliberately not `companyStyleBrief`: that one instructs the model to
 * WRITE a problem, which is the wrong verb mid-round and did leak as "here's a problem for you".
 *
 * Scoped on purpose. It biases WHICH follow-up gets chosen among the ones the phase already allows;
 * it must never license leaving the phase, re-raising a settled topic, or revealing anything. The
 * topics are the company's emphasis, not a hint about this problem's solution.
 */
export function companyProbeStyle(name: string): string {
  const p = companyProfile(name);
  if (!p) return '';
  return [
    `\n[HOUSE STYLE — ${p.name}${p.viaSector ? `, inferred from ${p.viaSector} rather than confirmed for this employer` : ''}]`,
    `They tend to press on: ${p.topics.join(', ')}.`,
    `Their follow-ups characteristically: ${p.followUp}`,
    'Use this ONLY to choose between follow-ups the current phase already allows. It never justifies',
    'skipping a phase, re-opening a settled topic, or revealing any part of the solution.',
  ].join('\n');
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
    p.viaSector
      ? `We have no company-specific profile for ${p.name}. What follows is the observed pattern for ${p.viaSector} — treat it as the sector's norm, not as this employer's confirmed process.`
      : '',
    `Topics they actually favour: ${p.topics.join(', ')}.`,
    `Loop structure: ${p.rounds}`,
    `Follow-up style: ${p.followUp}`,
    'Write a problem that would be unremarkable in THAT loop — match the topic emphasis and the',
    'depth, not the branding. Never mention the company inside the problem statement.',
  ].filter(Boolean).join('\n');
}
