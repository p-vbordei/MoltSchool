from kindred.crypto.keys import pubkey_to_str, sign
from tests.api.helpers import (
    register_and_join_second_agent,
    register_bare_agent,
    register_second_agent_same_owner_and_join,
    setup_user_agent_kindred,
    upload_artifact_via_api,
)


async def test_bless_artifact_flips_tier(api_client):
    # threshold=1 so a single blessing upgrades the tier. join_agent=True:
    # task-SEC3 — this kindred is private (default), and GET .../artifacts
    # needs the agent to actually be a member, not just registered.
    fx = await setup_user_agent_kindred(
        api_client, slug="bk", bless_threshold=1, join_agent=True,
    )
    cid = await upload_artifact_via_api(api_client, fx)

    # Before blessing: peer-shared
    r = await api_client.get(
        f"/v1/kindreds/{fx.slug}/artifacts",
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.json()[0]["tier"] == "peer-shared"

    # task-SEC4(b): same-account self-blessing is now forbidden — a
    # DIFFERENT user's agent (joined, since this kindred is private —
    # task-SEC4(a)) blesses instead.
    blesser = await register_and_join_second_agent(api_client, fx)
    sig = sign(blesser.ag_sk, cid.encode()).hex()
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(blesser.ag_pk), "sig": sig},
    )
    assert r.status_code == 201, r.text
    assert r.json()["blessing_id"]

    # After blessing: class-blessed
    r = await api_client.get(
        f"/v1/kindreds/{fx.slug}/artifacts",
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.json()[0]["tier"] == "class-blessed"


# --- task-SEC4(b): no same-account self-blessing, on all kindreds ---


async def test_bless_self_bless_is_409(api_client):
    """The artifact's own author (same agent) blessing it is rejected."""
    fx = await setup_user_agent_kindred(
        api_client, slug="bk-self", bless_threshold=1, join_agent=True,
    )
    cid = await upload_artifact_via_api(api_client, fx)

    sig = sign(fx.ag_sk, cid.encode()).hex()
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(fx.ag_pk), "sig": sig},
    )
    assert r.status_code == 409, r.text
    assert r.json() == {
        "error": "ConflictError",
        "message": "cannot bless your own artifact",
    }


async def test_bless_same_owner_second_agent_is_409(api_client):
    """A pubkey-only check would miss this: a SECOND agent under the SAME
    owning user as the artifact's author is also rejected."""
    fx = await setup_user_agent_kindred(
        api_client, slug="bk-same-owner", bless_threshold=1, join_agent=True,
    )
    cid = await upload_artifact_via_api(api_client, fx)
    second = await register_second_agent_same_owner_and_join(api_client, fx)

    sig = sign(second.ag_sk, cid.encode()).hex()
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(second.ag_pk), "sig": sig},
    )
    assert r.status_code == 409, r.text
    assert r.json() == {
        "error": "ConflictError",
        "message": "cannot bless your own artifact",
    }


# --- task-SEC4(a): membership required to bless a PRIVATE kindred ---


async def test_bless_private_kindred_non_member_signer_is_403(api_client):
    fx = await setup_user_agent_kindred(
        api_client, slug="bk-nonmember", bless_threshold=1, join_agent=True,
    )
    cid = await upload_artifact_via_api(api_client, fx)
    _, _, _, stranger_sk, stranger_pk = await register_bare_agent(api_client, "stranger@x")

    sig = sign(stranger_sk, cid.encode()).hex()
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(stranger_pk), "sig": sig},
    )
    assert r.status_code == 403, r.text
    assert r.json() == {
        "error": "UnauthorizedError",
        "message": "agent is not a member of this kindred",
    }


async def test_bless_public_kindred_non_member_signer_still_works(api_client):
    # Public kindreds: unchanged — no membership required to bless, only the
    # (unaffected) self-bless rule still applies, so the signer must still be
    # a genuinely different owning user than the author.
    fx = await setup_user_agent_kindred(
        api_client, slug="bk-public", bless_threshold=1, is_public=True,
    )
    cid = await upload_artifact_via_api(api_client, fx)
    _, _, _, signer_sk, signer_pk = await register_bare_agent(api_client, "public-signer@x")

    sig = sign(signer_sk, cid.encode()).hex()
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(signer_pk), "sig": sig},
    )
    assert r.status_code == 201, r.text
    assert r.json()["blessing_id"]
