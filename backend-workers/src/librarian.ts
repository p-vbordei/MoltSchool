// Librarian — RAG retrieval scoring + top-k/validity tail.
//
// Two scoring modes, matching `backend/src/kindred/facilitator/librarian.py`:
//   - lexical (default, `retrieveTopKLexical`): deterministic, integer-only
//     scoring computed in application code — no AI, no API cost, dialect-free.
//   - cosine (opt-in, `retrieveTopK`): cosine similarity between the query
//     embedding and each row's stored embedding (float).
//
// Both share the same top-k/validity/expired-shadow tail (`tail`) — only the
// SCORE SOURCE differs. Pure functions — no DB. The caller loads rows (and,
// for lexical scoring, resolves body text) and passes them in.

export interface ArtifactRow {
  contentId: string;
  embedding: number[] | null;
  validUntil: string;
  [key: string]: unknown;
}

// Row shape for lexical scoring — body text is already resolved by the caller
// (truncated to 1024 bytes, decoded leniently), same as the Python port.
export interface LexicalRow {
  contentId: string;
  logicalName: string;
  tags: string[];
  bodyText: string;
  validUntil: string;
  [key: string]: unknown;
}

export interface ScoredRow<T = ArtifactRow> {
  row: T;
  score: number;
}

export interface RetrieveResult<T = ArtifactRow> {
  scored: ScoredRow<T>[];
  expiredShadow: number;
}

/** Cosine similarity. Returns 0 if either vector is empty, zero-norm, or length-mismatched. */
export function cosine(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// Field weights for lexical scoring (highest field wins per distinct query token).
const LOGICAL_NAME_WEIGHT = 3;
const TAGS_WEIGHT = 2;
const BODY_WEIGHT = 1;

// MUST use `\p{L}\p{N}_` with the `u` flag — plain `\w` is ASCII-only in JS
// and would silently diverge from Python's Unicode-aware `\w` (see
// docs/superpowers/specs/2026-07-20-workers-parity-findings.md, C3/C5).
const TOKEN_RE = /[\p{L}\p{N}_]+/gu;

/**
 * NFKC-normalize, lowercase, extract Unicode word tokens.
 *
 * Shared tokenization spec for lexical scoring — must stay byte-identical to
 * the Python port (`backend/src/kindred/facilitator/librarian.py::tokenize`);
 * pinned by a cross-language golden-vector test in both test suites.
 */
export function tokenize(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  return normalized.match(TOKEN_RE) ?? [];
}

/**
 * Integer score: for each DISTINCT query token, add the highest field weight
 * it appears in (3 logicalName / 2 tags / 1 body / 0 none). No division, no
 * floats, no length normalization.
 */
export function lexicalScore(
  queryTokens: Set<string>,
  row: Pick<LexicalRow, "logicalName" | "tags" | "bodyText">
): number {
  const logicalTokens = new Set(tokenize(row.logicalName));
  const tagsTokens = new Set(tokenize(row.tags.join(" ")));
  const bodyTokens = new Set(tokenize(row.bodyText));
  let score = 0;
  for (const tok of queryTokens) {
    if (logicalTokens.has(tok)) score += LOGICAL_NAME_WEIGHT;
    else if (tagsTokens.has(tok)) score += TAGS_WEIGHT;
    else if (bodyTokens.has(tok)) score += BODY_WEIGHT;
  }
  return score;
}

function isExpired(validUntil: string, nowMs: number): boolean {
  return Date.parse(validUntil) <= nowMs;
}

/**
 * Shared top-k/validity/expired-shadow tail — identical for both scoring
 * modes; only `scoredAll` (already sorted by score) differs.
 *
 * expiredShadow: count of rows that WOULD have been in the top-K if the
 * expiry filter were disabled. Zero when includeExpired=true. The returned
 * `scored` list is the fresh rows re-sliced to k, computed independently.
 */
function tail<T>(
  scoredAll: ScoredRow<T & { validUntil: string }>[],
  k: number,
  nowISO: string,
  includeExpired: boolean
): RetrieveResult<T & { validUntil: string }> {
  if (includeExpired) {
    return { scored: scoredAll.slice(0, k), expiredShadow: 0 };
  }
  const nowMs = Date.parse(nowISO);
  const topKWithExpired = scoredAll.slice(0, k);
  const expiredShadow = topKWithExpired.filter((s) => isExpired(s.row.validUntil, nowMs)).length;
  const scoredFresh = scoredAll.filter((s) => !isExpired(s.row.validUntil, nowMs)).slice(0, k);
  return { scored: scoredFresh, expiredShadow };
}

// ponytail: O(n) scan, matches Python (<1000 artifacts per kindred); pgvector
// HNSW is the upgrade path if a kindred's corpus outgrows it.
export function retrieveTopK<T extends ArtifactRow>(
  rows: T[],
  queryVec: number[],
  k: number,
  nowISO: string,
  includeExpired: boolean
): RetrieveResult<T> {
  const scoredAll: ScoredRow<T>[] = [];
  for (const row of rows) {
    if (row.embedding == null) continue;
    scoredAll.push({ row, score: cosine(queryVec, row.embedding) });
  }
  scoredAll.sort((p, q) => q.score - p.score);
  return tail(scoredAll, k, nowISO, includeExpired);
}

/** Lexical counterpart of `retrieveTopK` — default (no AI, no cost) scoring path. */
export function retrieveTopKLexical<T extends LexicalRow>(
  rows: T[],
  query: string,
  k: number,
  nowISO: string,
  includeExpired: boolean
): RetrieveResult<T> {
  const queryTokens = new Set(tokenize(query));
  const scoredAll: ScoredRow<T>[] = [];
  for (const row of rows) {
    const score = lexicalScore(queryTokens, row);
    if (score > 0) scoredAll.push({ row, score });
  }
  // Deterministic tiebreak: equal scores order by contentId ascending, or the
  // two backends could order ties differently. Ordinal (codepoint) comparison,
  // NOT localeCompare() — ICU collation isn't guaranteed stable across
  // Node/ICU builds, and this must match Python's plain `<` string ordering.
  const cidAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  scoredAll.sort((p, q) => q.score - p.score || cidAsc(p.row.contentId, q.row.contentId));
  return tail(scoredAll, k, nowISO, includeExpired);
}
