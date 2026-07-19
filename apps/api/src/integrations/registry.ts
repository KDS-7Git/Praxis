import type { PlatformAdapter } from './adapter.js';
import { codeforcesAdapter } from './codeforces.js';
import { atcoderAdapter } from './atcoder.js';
import { leetcodeAdapter } from './leetcode.js';
import { githubAdapter } from './github.js';
import { gfgAdapter } from './gfg.js';
import { codechefAdapter } from './codechef.js';
import { ctftimeAdapter } from './ctftime.js';
import { tryhackmeAdapter } from './tryhackme.js';
import { hacktheboxAdapter } from './hackthebox.js';

/** Every supported platform. Adding one = import + one line here. */
export const adapters: Record<string, PlatformAdapter> = {
  codeforces: codeforcesAdapter,
  atcoder: atcoderAdapter,
  leetcode: leetcodeAdapter,
  codechef: codechefAdapter,
  github: githubAdapter,
  gfg: gfgAdapter,
  ctftime: ctftimeAdapter,
  tryhackme: tryhackmeAdapter,
  hackthebox: hacktheboxAdapter,
};

export type CookieNeed = 'no' | 'optional' | 'recommended' | 'required';
export interface PlatformInfo {
  label: string;
  category: 'coding' | 'cyber';
  cookie: CookieNeed;
  handleLabel: string;
  handleHint?: string;
  cookieHelp?: string;
  /** Secret type: 'cookie' = paste a session cookie/token; 'login' = email + password. */
  auth?: 'cookie' | 'login';
  /** Optional: paste several named cookie values in separate boxes (e.g. CF cf_clearance + JSESSIONID). */
  cookieFields?: { key: string; label: string; placeholder?: string }[];
}

/** Per-platform capabilities → drives the Settings UI (only show cookie where needed). */
export const platformInfo: Record<string, PlatformInfo> = {
  codeforces: { label: 'Codeforces', category: 'coding', cookie: 'optional', handleLabel: 'Handle', auth: 'cookie',
    cookieFields: [
      { key: 'cf_clearance', label: 'cf_clearance', placeholder: 'cf_clearance cookie value' },
      { key: 'JSESSIONID', label: 'JSESSIONID', placeholder: 'JSESSIONID cookie value' },
    ],
    handleHint: 'Handle alone syncs everything public: submissions (verdict/tags/rating), rating graph, contests. No cookie needed for any of that.',
    cookieHelp: 'OPTIONAL — only to import your submission SOURCE CODE (for the AI mentor). CF source is behind Cloudflare, so paste two cookies from a logged-in Codeforces tab in CHROME (DevTools → Application → Cookies → codeforces.com): the "cf_clearance" and "JSESSIONID" values into the two boxes above. Note: cf_clearance expires every ~30–60 min, so re-paste when code stops importing.' },
  atcoder: { label: 'AtCoder', category: 'coding', cookie: 'no', handleLabel: 'Username',
    handleHint: 'Username alone syncs everything, incl. submission source code (AtCoder makes it public). No cookie needed.' },
  leetcode: { label: 'LeetCode', category: 'coding', cookie: 'optional', handleLabel: 'Username',
    handleHint: 'Username alone syncs your COMPLETE history: full activity heatmap (every year), solved counts, contest ratings, and your latest submissions in detail. No cookie needed for any of that.',
    cookieHelp: 'OPTIONAL — only needed if you also want every individual past submission imported with its source code (used by the AI mentor for L4 bug-spotting). Paste your LEETCODE_SESSION cookie from DevTools → Application → Cookies → leetcode.com.' },
  codechef: { label: 'CodeChef', category: 'coding', cookie: 'no', handleLabel: 'Username' },
  github: { label: 'GitHub', category: 'coding', cookie: 'no', handleLabel: 'Username' },
  gfg: { label: 'GeeksforGeeks', category: 'coding', cookie: 'optional', handleLabel: 'Username', auth: 'login',
    handleHint: 'Username alone syncs everything public: full heatmap (every year), complete solved-problem history with dates, coding score. No login needed at all.',
    cookieHelp: 'OPTIONAL — log in to import your submission SOURCE CODE (for the AI mentor). Enter the email + password you use on GeeksforGeeks. Without login, your solved-problem history, heatmap and score still sync fully from the username alone. Stored encrypted; used only to fetch your own submissions.' },
  ctftime: { label: 'CTFtime', category: 'cyber', cookie: 'no', handleLabel: 'Team ID',
    handleHint: 'The number in your CTFtime team URL, e.g. ctftime.org/team/12345 → 12345.' },
  tryhackme: { label: 'TryHackMe', category: 'cyber', cookie: 'optional', handleLabel: 'Username',
    cookieHelp: 'Public profile stats work by username; a session cookie enables richer detail.' },
  hackthebox: { label: 'Hack The Box', category: 'cyber', cookie: 'recommended', handleLabel: 'User ID',
    cookieHelp: 'HTB needs an App Token (Profile → App Tokens on the HTB site) to read your machines/rank.' },
};

export function getAdapter(platform: string): PlatformAdapter {
  const a = adapters[platform];
  if (!a) throw new Error(`Unknown platform: ${platform}`);
  return a;
}

export const supportedPlatforms = Object.keys(adapters);
