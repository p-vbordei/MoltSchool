// Librarian — RAG retrieval over artifact embeddings.
//
// Ports `backend/src/kindred/facilitator/librarian.py` semantics: cosine
// similarity, null-embedding skip, expiry-window filter, and the
// expired-shadow telemetry count. Pure function — no DB. The /ask endpoint
// loads rows and passes them in.

export interface ArtifactRow {
  contentId: string;
  embedding: number[] | null;
  validUntil: string;
  [key: string]: unknown;
}

export interface ScoredRow<T extends ArtifactRow = ArtifactRow> {
  row: T;
  score: number;
}

export interface RetrieveResult<T extends ArtifactRow = ArtifactRow> {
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

function isExpired(validUntil: string, nowMs: number): boolean {
  return Date.parse(validUntil) <= nowMs;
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

  if (includeExpired) {
    return { scored: scoredAll.slice(0, k), expiredShadow: 0 };
  }

  const nowMs = Date.parse(nowISO);
  const topKWithExpired = scoredAll.slice(0, k);
  const expiredShadow = topKWithExpired.filter((s) => isExpired(s.row.validUntil, nowMs)).length;
  const scoredFresh = scoredAll.filter((s) => !isExpired(s.row.validUntil, nowMs)).slice(0, k);
  return { scored: scoredFresh, expiredShadow };
}
