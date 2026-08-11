/**
 * Problem-statement HTML → Markdown.
 *
 * Platforms ship statements as HTML. The old strippers collapsed every tag to a space and then
 * ran `\s+ → ' '`, which produced one endless line: "… Example 1: Input: nums = [1,-2,3,-2]
 * Output: 3 Explanation: … Constraints: …". That was tolerable while the statement was only
 * LLM grounding, but the interview room now RENDERS it to the candidate, and a wall of text is
 * unreadable exactly where reading matters most.
 *
 * Markdown is the right target: the web reader already renders it (headings, lists, fenced code),
 * and models read it at least as well as flat prose — so one representation serves both.
 */

/** Decode the handful of entities that actually appear in statement HTML. */
function decode(s: string): string {
  return s
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&hellip;/g, '…').replace(/&mdash;/g, '—').replace(/&ndash;/g, '–')
    .replace(/&le;/g, '≤').replace(/&ge;/g, '≥').replace(/&ne;/g, '≠').replace(/&times;/g, '×')
    // Ampersand LAST, so "&amp;lt;" does not become "<".
    .replace(/&amp;/g, '&');
}

/** Inline markup only — safe to run on the contents of a single block. */
function inline(html: string): string {
  return decode(
    html
      .replace(/<br\s*\/?>/gi, ' ')
      // sup/sub FIRST: they are usually nested inside <code>, and the <code> rule strips its own
      // inner tags — so anything left until after it silently loses the exponent ("10^4" → "104").
      .replace(/<sup[^>]*>([\s\S]*?)<\/sup>/gi, (_m, c) => '^' + String(c).replace(/<[^>]+>/g, '').trim())
      .replace(/<sub[^>]*>([\s\S]*?)<\/sub>/gi, (_m, c) => '_' + String(c).replace(/<[^>]+>/g, '').trim())
      .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, c) => '`' + String(c).replace(/<[^>]+>/g, '').trim() + '`')
      // Attribute-tolerant: LeetCode ships <strong class="example">, and an opening tag that did
      // not match here fell through to the generic strip — leaving a stray closing "**".
      .replace(/<(strong|b)(\s[^>]*)?>/gi, '**').replace(/<\/(strong|b)\s*>/gi, '**')
      .replace(/<(em|i)(\s[^>]*)?>/gi, '*').replace(/<\/(em|i)\s*>/gi, '*')
      .replace(/<img[^>]*alt=["']([^"']+)["'][^>]*>/gi, '$1')
      .replace(/<[^>]+>/g, ''),
  )
    // Collapse runs of spaces/tabs but NOT newlines — block structure is already decided.
    .replace(/[^\S\n]+/g, ' ')
    // `** text **` does not render as bold; move the padding outside the markers.
    .replace(/\*\*\s+/g, '** ').replace(/\s+\*\*/g, ' **')
    .replace(/(^|\s)\*\*(\s|$)/g, '$1$2')
    // An empty pair left by markup like <strong></strong>.
    .replace(/\*\*\*\*/g, '')
    .trim();
}

/**
 * Convert a statement to Markdown, preserving the blocks that carry the meaning:
 * `<pre>` (worked examples / IO samples) → fenced code, `<li>` → bullets, `<p>` → paragraphs.
 */
export function htmlToMarkdown(html: string): string {
  // Pull <pre> blocks out FIRST and park them behind placeholders: their whitespace is
  // significant, and every later normalisation would destroy it.
  const pres: string[] = [];
  let s = String(html ?? '').replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, body) => {
    const text = decode(String(body).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
      .replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    pres.push(text);
    return `\n\n@@PRE${pres.length - 1}@@\n\n`;
  });

  s = s
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, t) => `\n\n${'#'.repeat(Math.min(6, Number(lvl) + 2))} ${inline(t)}\n\n`)
    // Consume the whitespace that follows </li> too. Left in place, the source's newline between
    // items became a blank line, the block splitter tore the list apart, and every bullet rendered
    // as its own loose paragraph.
    .replace(/<li[^>]*>([\s\S]*?)<\/li>\s*/gi, (_m, t) => `\n- ${inline(t)}`)
    .replace(/<(ul|ol)[^>]*>\s*/gi, '\n\n')
    .replace(/<\/(ul|ol)>/gi, '\n\n')
    .replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
    .replace(/<\/(p|div|blockquote|table|tr)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n');

  // Split on the blank lines the step above inserted, clean each block, drop the empties.
  const blocks = s.split(/\n{2,}/).map((b) => {
    const pre = /^\s*@@PRE(\d+)@@\s*$/.exec(b);
    if (pre) {
      const body = pres[Number(pre[1])] ?? '';
      return body ? '```text\n' + body + '\n```' : '';
    }
    // Keep the newlines that start list items; tidy everything else.
    return b.split('\n').map((ln) => inline(ln)).filter((ln) => ln).join('\n');
  }).filter((b) => b);

  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Truncate Markdown without cutting a line, a bullet, or a fenced block in half — a statement
 * that stops mid-`Constraints:` reads as a bug, and an unclosed ``` swallows the rest of the page.
 */
export function clipMarkdown(md: string, max: number): string {
  if (md.length <= max) return md;
  const out: string[] = [];
  let used = 0;
  for (const block of md.split('\n\n')) {
    if (used + block.length + 2 > max) break;
    out.push(block);
    used += block.length + 2;
  }
  // Nothing fit (one enormous block): fall back to a word boundary.
  if (!out.length) return md.slice(0, max).replace(/\s+\S*$/, '') + ' …';
  const text = out.join('\n\n');
  // A fence count that is odd means we kept an opening ``` without its closer.
  const fences = (text.match(/^```/gm) ?? []).length;
  return (fences % 2 ? text + '\n```' : text) + '\n\n…';
}
