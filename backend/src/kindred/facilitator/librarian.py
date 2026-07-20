"""Librarian — RAG retrieval scoring + top-k/validity tail.

Two scoring modes, selected by which of `provider` / `store` the caller passes:

  - lexical (default, `provider=None`): deterministic, integer-only scoring
    computed in application code — see `tokenize`/`_lexical_score`. No AI, no
    API cost, runs identically on SQLite and Postgres.
  - cosine (opt-in, `provider=<EmbeddingProvider>`): cosine similarity between
    the query embedding and each artefact's stored embedding (float).

Both modes share the same top-k/validity/expired-shadow tail (`_tail`) — only
the SCORE SOURCE differs. At <1000 artefacte per kindred, a full scan is fine
for either mode. TODO: once a single kindred's corpus outgrows this, the
cosine path could switch to pgvector HNSW; the lexical path would need
Postgres FTS or similar. See plan 02 §Task 5 and plan 07 follow-ups.
"""
from __future__ import annotations

import math
import re
import unicodedata
from datetime import UTC, datetime
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from kindred.embeddings.provider import EmbeddingProvider
from kindred.models.artifact import Artifact
from kindred.storage.object_store import ObjectNotFoundError, ObjectStore

# Field weights for lexical scoring (highest field wins per distinct query token).
_LOGICAL_NAME_WEIGHT = 3
_TAGS_WEIGHT = 2
_BODY_WEIGHT = 1

# Python `\w` is already Unicode-aware (letters/digits/underscore in any
# script). The TS port MUST use `/[\p{L}\p{N}_]+/gu` — JS `\w` is ASCII-only
# and would silently diverge (see docs/superpowers/specs/
# 2026-07-20-workers-parity-findings.md, findings C3/C5).
_TOKEN_RE = re.compile(r"\w+", re.UNICODE)


def tokenize(text: str) -> list[str]:
    """NFKC-normalize, lowercase, extract Unicode word tokens.

    Shared tokenization spec for lexical scoring — must stay byte-identical
    to the TS port (`backend-workers/src/librarian.ts`); pinned by a
    cross-language golden-vector test in both test suites.
    """
    normalized = unicodedata.normalize("NFKC", text).lower()
    return _TOKEN_RE.findall(normalized)


def _cosine(a: list[float], b: list[float]) -> float:
    """Cosine similarity. Returns 0.0 if either vector is zero/length mismatched."""
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b, strict=True):
        dot += x * y
        na += x * x
        nb += y * y
    if na == 0.0 or nb == 0.0:
        return 0.0
    return dot / (math.sqrt(na) * math.sqrt(nb))


def _lexical_score(
    query_tokens: set[str], *, logical_name: str, tags: list[str], body_text: str
) -> int:
    """Integer score: for each DISTINCT query token, add the highest field
    weight it appears in (3 logical_name / 2 tags / 1 body / 0 none). No
    division, no floats, no length normalization — see task-F1 brief."""
    logical_tokens = set(tokenize(logical_name))
    tags_tokens = set(tokenize(" ".join(tags)))
    body_tokens = set(tokenize(body_text))
    score = 0
    for tok in query_tokens:
        if tok in logical_tokens:
            score += _LOGICAL_NAME_WEIGHT
        elif tok in tags_tokens:
            score += _TAGS_WEIGHT
        elif tok in body_tokens:
            score += _BODY_WEIGHT
    return score


async def _load_artifacts(session: AsyncSession, kindred_id: UUID) -> list[Artifact]:
    stmt = select(Artifact).where(Artifact.kindred_id == kindred_id)
    return list((await session.execute(stmt)).scalars())


async def _score_cosine(
    session: AsyncSession, *, kindred_id: UUID, query: str, provider: EmbeddingProvider
) -> list[tuple[Artifact, float]]:
    query_vec = await provider.embed(query)
    artifacts = await _load_artifacts(session, kindred_id)
    scored = [
        (a, _cosine(query_vec, a.embedding)) for a in artifacts if a.embedding is not None
    ]
    # Same deterministic tiebreak as _score_lexical (equal scores order by
    # content_id ascending) — without it, ties could order differently
    # across backends on this opt-in path too.
    scored.sort(key=lambda p: (-p[1], p[0].content_id))
    return scored


async def _score_lexical(
    session: AsyncSession, *, kindred_id: UUID, query: str, store: ObjectStore | None
) -> list[tuple[Artifact, int]]:
    artifacts = await _load_artifacts(session, kindred_id)
    query_tokens = set(tokenize(query))
    scored: list[tuple[Artifact, int]] = []
    for art in artifacts:
        body_text = ""
        if store is not None and art.body_content_id:
            try:
                body_bytes = await store.get(art.body_content_id)
            except ObjectNotFoundError:
                body_bytes = b""
            # Same truncation the embedding path used: first 1024 bytes, decoded
            # leniently so non-utf8 body bytes never fail the query.
            body_text = body_bytes[:1024].decode("utf-8", errors="replace")
        score = _lexical_score(
            query_tokens, logical_name=art.logical_name, tags=art.tags or [], body_text=body_text,
        )
        if score > 0:
            scored.append((art, score))
    # Deterministic tiebreak: equal scores order by content_id ascending, or
    # the two backends could order ties differently.
    scored.sort(key=lambda p: (-p[1], p[0].content_id))
    return scored


def _tail(
    scored_all: list[tuple[Artifact, float]], *, k: int, include_expired: bool
) -> tuple[list[tuple[Artifact, float]], int]:
    """Shared top-k/validity/expired-shadow tail — identical for both scoring
    modes; only `scored_all` (already sorted by score) differs.

    expired_shadow_count: count of artefacts that WOULD have been in the
    top-K if the expiry filter were disabled. Zero when include_expired=True.
    Powers the staleness-cost telemetry.

    Applies validity-window filter (I6) so expired artefacts never bubble up
    to the caller unless explicitly requested (e.g. rollback tooling).
    """
    if include_expired:
        return scored_all[:k], 0

    now = datetime.now(UTC)

    def _expired(a: Artifact) -> bool:
        # SQLite in tests drops tzinfo even for timezone=True columns — treat
        # naive datetimes as UTC so comparison with tz-aware `now` works.
        vu = a.valid_until
        if vu.tzinfo is None:
            vu = vu.replace(tzinfo=UTC)
        return vu <= now

    top_k_with_expired = scored_all[:k]
    expired_shadow = sum(1 for a, _ in top_k_with_expired if _expired(a))
    scored_fresh = [(a, s) for a, s in scored_all if not _expired(a)][:k]
    return scored_fresh, expired_shadow


async def retrieve_top_k(
    session: AsyncSession,
    *,
    kindred_id: UUID,
    query: str,
    provider: EmbeddingProvider | None = None,
    store: ObjectStore | None = None,
    k: int = 5,
    include_expired: bool = False,
) -> tuple[list[tuple[Artifact, float]], int]:
    """Return ((artifact, score) top-K, expired_shadow_count).

    Scoring is swappable: pass `provider` for the opt-in embedding-cosine path
    (float scores), or leave it `None` (default) for lexical scoring (integer
    scores) — pass `store` in that case so body text can be read back for
    scoring. Either way, the top-k/validity/expired-shadow tail below is the
    same shared logic — see `_tail`.
    """
    if provider is not None:
        scored_all = await _score_cosine(
            session, kindred_id=kindred_id, query=query, provider=provider
        )
    else:
        scored_all = await _score_lexical(
            session, kindred_id=kindred_id, query=query, store=store
        )

    return _tail(scored_all, k=k, include_expired=include_expired)
