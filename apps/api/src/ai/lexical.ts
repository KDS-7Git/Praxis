/**
 * BM25 lexical scoring over the in-memory embedding cache, and the query-coverage signal the
 * relevance gate uses.
 *
 * Why a lexical index exists alongside the vectors: nomic-embed-text is strongly anisotropic on
 * this corpus. Every pair of unrelated chunks sits around 0.5 cosine, so the spread between "the
 * passage that answers the question" and "an arbitrary passage" is a few hundredths — smaller than
 * the noise between phrasings of the same question. Measured on the live library, pure vector
 * search put the right document first for 5 of 15 networking/security/DB questions; fusing these
 * lexical ranks with the vector ranks took that to 8 of 15 first and 14 of 15 inside the top five.
 * Exact terms are what save it: "CIDR", "SYN", "B-tree" and "XSS" are unambiguous, and cosine
 * alone throws that precision away.
 */

/** Words that carry no retrieval signal. Kept deliberately small — an aggressive stoplist strips
 *  the technical shape out of questions like "what is a race condition". */
const STOP = new Set(('a an the is are was were be been being do does did doing have has had having'
  + ' i you he she it we they this that these those and or but if then else when where why how of in'
  + ' on at to from by for with about into over after before between out during my your its our their'
  + ' me him them us can could should would may might must shall will just very some any all each'
  + ' explain tell show give difference work works working use using used good best recommend what'
  ).split(/\s+/));

export type Lexical = {
  /** BM25 score of `terms` against the chunk at `idx`. */
  score: (terms: string[], idx: number) => number;
  /** Fraction of the query's content words that appear anywhere in the corpus, in [0,1]. */
  coverage: (question: string) => number;
  terms: (text: string) => string[];
};

export function tokenize(text: string): string[] {
  return (String(text).toLowerCase().match(/[a-z0-9][a-z0-9+#.-]*/g) ?? [])
    .map((w) => w.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((w) => w.length > 1 && w.length < 40);
}

/** Content words of a question: the tokens whose presence or absence actually means something. */
export function contentTerms(text: string): string[] {
  return [...new Set(tokenize(text))].filter((w) => !STOP.has(w) && w.length > 2);
}

/**
 * Build a BM25 index over `texts`. Standard Okapi BM25 with the usual k1/b.
 */
export function buildLexical(texts: string[]): Lexical {
  const K1 = 1.5, B = 0.75;
  const tfs: Map<string, number>[] = [];
  const lens: number[] = [];
  const df = new Map<string, number>();
  for (const text of texts) {
    const tf = new Map<string, number>();
    const ws = tokenize(text);
    for (const w of ws) tf.set(w, (tf.get(w) ?? 0) + 1);
    for (const w of tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
    tfs.push(tf); lens.push(ws.length || 1);
  }
  const N = texts.length || 1;
  const avg = lens.reduce((a, b) => a + b, 0) / N;
  const idf = (w: string) => {
    const n = df.get(w) ?? 0;
    return n === 0 ? 0 : Math.log(1 + (N - n + 0.5) / (n + 0.5));
  };

  return {
    terms: contentTerms,
    score(terms, idx) {
      const tf = tfs[idx]; if (!tf) return 0;
      let s = 0;
      for (const w of terms) {
        const f = tf.get(w); if (!f) continue;
        s += idf(w) * (f * (K1 + 1)) / (f + K1 * (1 - B + B * (lens[idx] / avg)));
      }
      return s;
    },
    coverage(question) {
      const ts = contentTerms(question);
      if (!ts.length) return 1;
      return ts.filter((w) => (df.get(w) ?? 0) > 0).length / ts.length;
    },
  };
}

/**
 * Reciprocal rank fusion. Rank-based rather than score-based on purpose: BM25 scores and cosine
 * similarities have no common scale, and on this corpus the cosine range is so compressed that any
 * weighted sum is dominated by BM25. Ranks discard the magnitudes and keep the ordering, which is
 * the part each signal gets right.
 */
export const RRF_K = 60;
export function rrf(rank: number): number { return 1 / (RRF_K + rank); }
