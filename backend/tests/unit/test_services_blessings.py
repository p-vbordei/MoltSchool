from datetime import UTC, datetime, timedelta

import pytest

from kindred.crypto.canonical import canonical_json
from kindred.crypto.content_id import compute_content_id
from kindred.crypto.keys import generate_keypair, pubkey_to_str, sign
from kindred.errors import ConflictError, NotFoundError, SignatureError
from kindred.models.artifact import Artifact, Blessing
from kindred.services.agents import register_agent
from kindred.services.blessings import add_blessing, compute_tier
from tests.helpers import make_full_setup, register_second_agent


async def test_add_blessing_ok(db_session, artifact_and_agent):
    art, _, _, _ = artifact_and_agent
    # task-SEC4(b): same-account self-blessing is forbidden — bless with a
    # second agent under a DIFFERENT owning user than the artifact's author.
    signer_sk, signer_pk, signer_agent_id = await register_second_agent(db_session)
    sig = sign(signer_sk, art.content_id.encode())
    b = await add_blessing(db_session, artifact=art, signer_agent_id=signer_agent_id,
                           signer_pubkey=signer_pk, sig=sig)
    assert b.id


async def test_blessing_bad_sig(db_session, artifact_and_agent):
    art, _, _, _ = artifact_and_agent
    signer_sk, signer_pk, signer_agent_id = await register_second_agent(db_session)
    with pytest.raises(SignatureError):
        await add_blessing(db_session, artifact=art, signer_agent_id=signer_agent_id,
                           signer_pubkey=signer_pk, sig=b"\x00"*64)


async def test_blessing_dedup(db_session, artifact_and_agent):
    art, _, _, _ = artifact_and_agent
    signer_sk, signer_pk, signer_agent_id = await register_second_agent(db_session)
    sig = sign(signer_sk, art.content_id.encode())
    await add_blessing(db_session, artifact=art, signer_agent_id=signer_agent_id,
                       signer_pubkey=signer_pk, sig=sig)
    with pytest.raises(ConflictError):
        await add_blessing(db_session, artifact=art, signer_agent_id=signer_agent_id,
                           signer_pubkey=signer_pk, sig=sig)


async def test_tier_peer_vs_blessed(db_session, artifact_and_agent):
    art, _, _, agent_id = artifact_and_agent
    tier = await compute_tier(db_session, artifact=art, threshold=2)
    assert tier == "peer-shared"
    signer_sk, signer_pk, signer_agent_id = await register_second_agent(db_session)
    sig = sign(signer_sk, art.content_id.encode())
    await add_blessing(db_session, artifact=art, signer_agent_id=signer_agent_id,
                       signer_pubkey=signer_pk, sig=sig)
    db_session.add(Blessing(
        artifact_id=art.id, signer_pubkey=b"\x09"*32, signer_agent_id=agent_id, sig=b"\x08"*64,
    ))
    await db_session.flush()
    tier = await compute_tier(db_session, artifact=art, threshold=2)
    assert tier == "class-blessed"


# --- task-SEC4(b): same-account self-blessing is forbidden, on all kindreds ---


async def test_add_blessing_rejects_self_bless(db_session, artifact_and_agent):
    """The artifact's own author (same agent) blessing it is rejected."""
    art, ag_sk, ag_pk, agent_id = artifact_and_agent
    sig = sign(ag_sk, art.content_id.encode())
    with pytest.raises(ConflictError, match="cannot bless your own artifact"):
        await add_blessing(db_session, artifact=art, signer_agent_id=agent_id,
                           signer_pubkey=ag_pk, sig=sig)


async def test_add_blessing_rejects_same_owner_second_agent(db_session):
    """A pubkey-only check would miss this: a SECOND agent under the SAME
    owning user as the artifact's author must also be rejected — the whole
    point of comparing owner_id instead of raw pubkeys."""
    setup = await make_full_setup(db_session, slug="same-owner-2nd-agent")
    art = setup["art"]

    # Second agent, same owner as the artifact's author (setup["user_sk"]
    # attests it, just like make_full_setup's own first agent).
    second_ag_sk, second_ag_pk = generate_keypair()
    expires = datetime.now(UTC) + timedelta(days=30)
    scope = {"kindreds": ["*"], "actions": ["contribute", "read"]}
    att = canonical_json(
        {"agent_pubkey": pubkey_to_str(second_ag_pk), "scope": scope,
         "expires_at": expires.isoformat()}
    )
    att_sig = sign(setup["user_sk"], att)
    second_agent = await register_agent(
        db_session, owner_id=setup["user"].id, agent_pubkey=second_ag_pk,
        display_name="second", scope=scope, expires_at=expires, sig=att_sig,
    )

    sig = sign(second_ag_sk, art.content_id.encode())
    with pytest.raises(ConflictError, match="cannot bless your own artifact"):
        await add_blessing(db_session, artifact=art, signer_agent_id=second_agent.id,
                           signer_pubkey=second_ag_pk, sig=sig)


async def test_add_blessing_author_not_a_registered_agent_is_404(db_session):
    """If the artifact's author was never registered as an agent (e.g. a raw/
    legacy row), add_blessing must not crash — it propagates
    get_agent_by_pubkey's own NotFoundError, same 404 an unresolvable signer
    would get."""
    setup = await make_full_setup(db_session, slug="unregistered-author")
    kindred = setup["kindred"]
    _, unregistered_author_pk = generate_keypair()
    now = datetime.now(UTC)
    art = Artifact(
        content_id=compute_content_id({"unregistered-author-fixture": True}),
        kindred_id=kindred.id,
        type="routine",
        logical_name="orphan",
        author_pubkey=unregistered_author_pk,
        author_sig=b"x" * 64,
        valid_from=now,
        valid_until=now + timedelta(days=1),
        tags=[],
    )
    db_session.add(art)
    await db_session.flush()

    signer_sk, signer_pk, signer_agent_id = await register_second_agent(
        db_session, email="signer-for-orphan@x",
    )
    sig = sign(signer_sk, art.content_id.encode())
    with pytest.raises(NotFoundError):
        await add_blessing(db_session, artifact=art, signer_agent_id=signer_agent_id,
                           signer_pubkey=signer_pk, sig=sig)
