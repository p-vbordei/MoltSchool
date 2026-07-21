from datetime import UTC, datetime, timedelta

import pytest

from kindred.crypto.content_id import compute_content_id
from kindred.crypto.keys import sign
from kindred.embeddings.provider import FakeEmbeddingProvider
from kindred.facilitator.librarian import _cosine, retrieve_top_k, tokenize
from kindred.models.artifact import Artifact
from kindred.services.artifacts import upload_artifact
from kindred.storage.object_store import InMemoryObjectStore
from tests.helpers import make_full_setup


async def _add_artifact(
    setup, *, logical_name, tags, body, valid_until=None, provider=None,
):
    store = InMemoryObjectStore()
    vu = valid_until or datetime.now(UTC) + timedelta(days=30)
    meta = {
        "kaf_version": "0.1", "type": "routine", "logical_name": logical_name,
        "kindred_id": str(setup["kindred"].id),
        "valid_from": "2026-04-18T00:00:00+00:00",
        "valid_until": vu.isoformat(),
        "tags": tags,
        "body_sha256": compute_content_id(body),
    }
    from kindred.db import make_engine  # noqa: F401 - just checking import ok
    cid = compute_content_id(meta)
    sig = sign(setup["ag_sk"], cid.encode())
    return await upload_artifact(
        setup["db"], store=store, kindred_id=setup["kindred"].id, metadata=meta, body=body,
        author_pubkey=setup["ag_pk"], author_sig=sig, embedding_provider=provider,
    )


def test_cosine_orthogonal_is_zero():
    assert abs(_cosine([1.0, 0.0], [0.0, 1.0])) < 1e-9


def test_cosine_identical_is_one():
    assert abs(_cosine([0.6, 0.8], [0.6, 0.8]) - 1.0) < 1e-9


def test_cosine_handles_zero_vector():
    assert _cosine([0.0, 0.0], [1.0, 0.0]) == 0.0


@pytest.mark.asyncio
async def test_retrieve_top_k_finds_relevant(db_session):
    provider = FakeEmbeddingProvider()
    setup = await make_full_setup(db_session, slug="rag1", embedding_provider=provider)
    setup["db"] = db_session
    # Add two more artefacts with distinct logical names & bodies
    await _add_artifact(
        setup, logical_name="postgres-bloat", tags=["database"],
        body=b"VACUUM FULL on bloated tables", provider=provider,
    )
    await _add_artifact(
        setup, logical_name="react-hooks", tags=["frontend"],
        body=b"useEffect cleanup patterns", provider=provider,
    )
    # Query that should match the first artefact closely
    results, _ = await retrieve_top_k(
        db_session, kindred_id=setup["kindred"].id,
        query="postgres-bloat database VACUUM FULL on bloated tables",
        provider=provider, k=2,
    )
    assert len(results) >= 1
    top = results[0][0]
    assert top.logical_name == "postgres-bloat"
    # Score is a float in [-1, 1]
    assert -1.0 <= results[0][1] <= 1.0


@pytest.mark.asyncio
async def test_retrieve_filters_expired(db_session):
    provider = FakeEmbeddingProvider()
    setup = await make_full_setup(db_session, slug="rag2", embedding_provider=provider)
    setup["db"] = db_session
    expired = datetime.now(UTC) - timedelta(days=1)
    await _add_artifact(
        setup, logical_name="stale-doc", tags=[],
        body=b"old content here", valid_until=expired, provider=provider,
    )
    hits_default, _ = await retrieve_top_k(
        db_session, kindred_id=setup["kindred"].id,
        query="stale-doc old content here", provider=provider, k=10,
    )
    names = {a.logical_name for a, _ in hits_default}
    assert "stale-doc" not in names

    hits_include, _ = await retrieve_top_k(
        db_session, kindred_id=setup["kindred"].id,
        query="stale-doc old content here", provider=provider, k=10,
        include_expired=True,
    )
    names_inc = {a.logical_name for a, _ in hits_include}
    assert "stale-doc" in names_inc


@pytest.mark.asyncio
async def test_retrieve_skips_null_embedding(db_session):
    provider = FakeEmbeddingProvider()
    setup = await make_full_setup(db_session, slug="rag3")  # NO provider → no embedding
    setup["db"] = db_session
    # Seed artefact has no embedding — should be excluded
    results, _ = await retrieve_top_k(
        db_session, kindred_id=setup["kindred"].id,
        query="anything", provider=provider, k=10,
    )
    assert results == []


@pytest.mark.asyncio
async def test_retrieve_top_k_returns_expired_shadow_count(db_session):
    """retrieve_top_k returns (scored, expired_shadow_count) — the number of
    top-K matches that would have surfaced if expiry filter were disabled."""
    provider = FakeEmbeddingProvider()
    setup = await make_full_setup(db_session, slug="rag-shadow", embedding_provider=provider)
    setup["db"] = db_session
    # Expired artefact whose body matches the query text exactly — would have
    # been the top hit without the expiry filter.
    expired_when = datetime.now(UTC) - timedelta(days=1)
    await _add_artifact(
        setup, logical_name="stale-topic", tags=[],
        body=b"stale topic exact match body",
        valid_until=expired_when, provider=provider,
    )
    # Fresh artefact with unrelated body — lower similarity than expired.
    await _add_artifact(
        setup, logical_name="fresh-unrelated", tags=[],
        body=b"totally different content about cats",
        provider=provider,
    )

    # Query matches the expired artefact's body text — expired would be top-1
    # without the filter. With filter, fresh should surface and shadow == 1.
    scored, expired_shadow = await retrieve_top_k(
        db_session, kindred_id=setup["kindred"].id,
        query="stale topic exact match body",
        provider=provider, k=5,
    )
    returned_names = [a.logical_name for a, _ in scored]
    assert "stale-topic" not in returned_names  # expired filtered out
    assert "fresh-unrelated" in returned_names
    assert expired_shadow == 1  # expired would have been in top-K
    # And sanity: include_expired=True returns zero shadow count.
    scored_all, shadow_all = await retrieve_top_k(
        db_session, kindred_id=setup["kindred"].id,
        query="stale topic exact match body",
        provider=provider, k=5, include_expired=True,
    )
    all_names = [a.logical_name for a, _ in scored_all]
    assert "stale-topic" in all_names
    assert shadow_all == 0


# --- Lexical scorer (Task F1) ---------------------------------------------
# Golden vectors below are ported verbatim into
# backend-workers/test/librarian.test.ts — keep both sides in sync.


def test_tokenize_golden_vector():
    """Pins the \\p{L}\\p{N}_ vs \\w trap: NFKC-normalize, lowercase, extract
    unicode word tokens (underscore-joined café_x stays one token)."""
    assert tokenize("How do we structure commits? café_x") == [
        "how", "do", "we", "structure", "commits", "café_x",
    ]


async def _add_raw_artifact(
    session, store, *, kindred_id, content_id, logical_name, tags, body,
    valid_until=None,
):
    """Construct an Artifact row directly (bypassing upload_artifact's sig
    checks) so the golden fixture can pin exact content_id strings for the
    tiebreak assertion instead of leaving it to hash coincidence."""
    body_cid = f"sha256:body-of-{content_id}"
    await store.put(body_cid, body)
    vu = valid_until or (datetime.now(UTC) + timedelta(days=30))
    art = Artifact(
        content_id=content_id, kindred_id=kindred_id, type="routine",
        logical_name=logical_name, author_pubkey=b"\x00" * 32, author_sig=b"\x00" * 64,
        valid_from=datetime.now(UTC) - timedelta(days=1), valid_until=vu,
        tags=tags, embedding=None, body_content_id=body_cid,
    )
    session.add(art)
    await session.flush()
    return art


@pytest.mark.asyncio
async def test_lexical_scoring_golden_vector_and_tiebreak(db_session):
    """3-artifact fixture, query='postgres bloat vacuum':
      - artifact-a:      logical_name + body both hit → score 7 (3+3+1)
      - artifact-b-tie:  three distinct body-only hits → score 3 (1+1+1)
      - artifact-c-tie:  one logical_name hit          → score 3 (3+0+0)
    b-tie and c-tie land on an equal score by construction — the tiebreak
    (content_id ascending) must put artifact-b-tie before artifact-c-tie.
    These exact scores/order are the golden vector ported to the TS test.
    """
    setup = await make_full_setup(db_session, slug="lex1")  # default: no embedding
    store = InMemoryObjectStore()
    kid = setup["kindred"].id

    await _add_raw_artifact(
        db_session, store, kindred_id=kid, content_id="sha256:artifact-a",
        logical_name="postgres-bloat", tags=["database", "tuning"],
        body=b"VACUUM FULL removes bloat from tables",
    )
    await _add_raw_artifact(
        db_session, store, kindred_id=kid, content_id="sha256:artifact-c-tie",
        logical_name="vacuum-basics", tags=["cleanup"],
        body=b"general cleanup guidance for busy teams",
    )
    await _add_raw_artifact(
        db_session, store, kindred_id=kid, content_id="sha256:artifact-b-tie",
        logical_name="pgvector-notes", tags=["database"],
        body=b"postgres bloat notes and vacuum tips",
    )

    scored, shadow = await retrieve_top_k(
        db_session, kindred_id=kid, query="postgres bloat vacuum",
        provider=None, store=store, k=10,
    )
    assert [(a.content_id, s) for a, s in scored] == [
        ("sha256:artifact-a", 7),
        ("sha256:artifact-b-tie", 3),
        ("sha256:artifact-c-tie", 3),
    ]
    assert all(isinstance(s, int) for _, s in scored)
    assert shadow == 0


@pytest.mark.asyncio
async def test_lexical_scoring_excludes_zero_score(db_session):
    setup = await make_full_setup(db_session, slug="lex-zero")
    store = InMemoryObjectStore()
    kid = setup["kindred"].id
    await _add_raw_artifact(
        db_session, store, kindred_id=kid, content_id="sha256:unrelated",
        logical_name="react-hooks", tags=["frontend"], body=b"useEffect cleanup patterns",
    )
    scored, _ = await retrieve_top_k(
        db_session, kindred_id=kid, query="postgres bloat vacuum",
        provider=None, store=store, k=10,
    )
    names = [a.content_id for a, _ in scored]
    assert "sha256:unrelated" not in names


@pytest.mark.asyncio
async def test_lexical_scoring_respects_expired_shadow_tail(db_session):
    """Same shared tail as cosine mode: expired shadow counted over the
    naive pre-filter top-k; returned list is fresh rows re-sliced to k."""
    setup = await make_full_setup(db_session, slug="lex-shadow")
    store = InMemoryObjectStore()
    kid = setup["kindred"].id
    expired = datetime.now(UTC) - timedelta(days=1)
    await _add_raw_artifact(
        db_session, store, kindred_id=kid, content_id="sha256:expired-best",
        logical_name="postgres-bloat", tags=[], body=b"postgres bloat vacuum",
        valid_until=expired,
    )
    await _add_raw_artifact(
        db_session, store, kindred_id=kid, content_id="sha256:fresh-lower",
        logical_name="misc", tags=[], body=b"postgres notes",
    )
    scored, shadow = await retrieve_top_k(
        db_session, kindred_id=kid, query="postgres bloat vacuum",
        provider=None, store=store, k=1,
    )
    names = [a.content_id for a, _ in scored]
    assert "sha256:expired-best" not in names
    assert "sha256:fresh-lower" in names
    assert shadow == 1


@pytest.mark.asyncio
async def test_lexical_scoring_missing_body_scores_from_name_and_tags(db_session):
    """If body_content_id is unset (or missing from the store), body text is
    treated as empty — score still comes from logical_name/tags, no failure."""
    setup = await make_full_setup(db_session, slug="lex-nobody")
    kid = setup["kindred"].id
    art = Artifact(
        content_id="sha256:no-body", kindred_id=kid, type="routine",
        logical_name="postgres-bloat", author_pubkey=b"\x00" * 32,
        author_sig=b"\x00" * 64,
        valid_from=datetime.now(UTC) - timedelta(days=1),
        valid_until=datetime.now(UTC) + timedelta(days=30),
        tags=[], embedding=None, body_content_id=None,
    )
    db_session.add(art)
    await db_session.flush()

    scored, _ = await retrieve_top_k(
        db_session, kindred_id=kid, query="postgres bloat", provider=None,
        store=InMemoryObjectStore(), k=10,
    )
    results = {a.content_id: s for a, s in scored}
    assert results["sha256:no-body"] == 6  # postgres(3) + bloat(3), no body
