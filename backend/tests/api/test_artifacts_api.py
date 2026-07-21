import base64
from datetime import UTC, datetime, timedelta

from kindred.crypto.canonical import canonical_json
from kindred.crypto.content_id import compute_content_id
from kindred.crypto.keys import generate_keypair, pubkey_to_str, sign
from tests.api.helpers import (
    register_bare_agent,
    setup_user_agent_kindred,
    upload_artifact_via_api,
)


async def test_upload_artifact_flow(api_client):
    # Register owner user
    owner_sk, owner_pk = generate_keypair()
    r = await api_client.post(
        "/v1/users",
        json={"email": "a@x", "display_name": "A", "pubkey": pubkey_to_str(owner_pk)},
    )
    assert r.status_code == 201, r.text

    r = await api_client.get(f"/v1/users/by-pubkey/{pubkey_to_str(owner_pk)}")
    assert r.status_code == 200
    user_id = r.json()["id"]

    # Register agent
    ag_sk, ag_pk = generate_keypair()
    expires = (datetime.now(UTC) + timedelta(days=30)).isoformat()
    scope = {"kindreds": ["*"], "actions": ["contribute"]}
    att_payload = canonical_json(
        {
            "agent_pubkey": pubkey_to_str(ag_pk),
            "scope": scope,
            "expires_at": expires,
        }
    )
    att_sig = sign(owner_sk, att_payload).hex()
    r = await api_client.post(
        f"/v1/users/{user_id}/agents",
        json={
            "agent_pubkey": pubkey_to_str(ag_pk),
            "display_name": "bot",
            "scope": scope,
            "expires_at": expires,
            "sig": att_sig,
        },
    )
    assert r.status_code == 201, r.text

    # Create kindred. Public: this test is the plain upload/list round trip,
    # not the private-kindred read-auth check (see test_list_artifacts_*
    # below) — is_public=True keeps the unauthenticated GET at the bottom
    # working, matching the "public + no auth -> 200" case task-SEC3 leaves
    # unchanged.
    r = await api_client.post(
        "/v1/kindreds",
        json={"slug": "k1", "display_name": "K1", "is_public": True},
        headers={"x-owner-pubkey": pubkey_to_str(owner_pk)},
    )
    assert r.status_code == 201, r.text

    r = await api_client.get("/v1/kindreds/k1")
    kid = r.json()["id"]

    # Upload artifact
    body = b"# R\n1. step"
    meta = {
        "kaf_version": "0.1",
        "type": "routine",
        "logical_name": "r1",
        "kindred_id": kid,
        "valid_from": "2026-04-18T00:00:00+00:00",
        "valid_until": "2026-10-18T00:00:00+00:00",
        "tags": [],
        "body_sha256": compute_content_id(body),
    }
    cid = compute_content_id(meta)
    sig = sign(ag_sk, cid.encode()).hex()
    r = await api_client.post(
        "/v1/kindreds/k1/artifacts",
        json={
            "metadata": meta,
            "body_b64": base64.b64encode(body).decode(),
            "author_pubkey": pubkey_to_str(ag_pk),
            "author_sig": sig,
        },
    )
    assert r.status_code == 201, r.text
    assert r.json()["tier"] == "peer-shared"  # 0 blessings, default threshold 2
    assert r.json()["content_id"] == cid

    # List artifacts
    r = await api_client.get("/v1/kindreds/k1/artifacts")
    assert r.status_code == 200
    assert len(r.json()) == 1
    assert r.json()[0]["content_id"] == cid


async def test_upload_artifact_bad_body_b64_is_400(api_client):
    # Setup a kindred first (minimal fixture)
    _, pk = generate_keypair()
    await api_client.post(
        "/v1/users",
        json={"email": "a@x", "display_name": "A", "pubkey": pubkey_to_str(pk)},
    )
    await api_client.post(
        "/v1/kindreds",
        json={"slug": "k", "display_name": "K"},
        headers={"x-owner-pubkey": pubkey_to_str(pk)},
    )
    r = await api_client.post(
        "/v1/kindreds/k/artifacts",
        json={
            "metadata": {
                "type": "routine",
                "logical_name": "r",
                "valid_from": "2026-04-18T00:00:00+00:00",
                "valid_until": "2026-10-18T00:00:00+00:00",
                "tags": [],
                "body_sha256": "sha256:" + "0" * 64,
            },
            "body_b64": "not!base64!!!",
            "author_pubkey": "ed25519:" + "0" * 64,
            "author_sig": "deadbeef",
        },
    )
    assert r.status_code == 400


# --- task-SEC3: GET .../artifacts on a PRIVATE kindred now requires agent auth ---


async def test_list_artifacts_private_kindred_no_header_is_422(api_client):
    fx = await setup_user_agent_kindred(api_client, slug="privk1", is_public=False)
    r = await api_client.get(f"/v1/kindreds/{fx.slug}/artifacts")
    assert r.status_code == 422, r.text
    # Same FastAPI-shaped body a genuinely required Header(...) dependency
    # produces (ground-truthed for /ask and /health's identical parsers).
    assert r.json() == {
        "detail": [{
            "type": "missing", "loc": ["header", "x-agent-pubkey"],
            "msg": "Field required", "input": None,
        }]
    }


async def test_list_artifacts_private_kindred_malformed_header_is_401(api_client):
    fx = await setup_user_agent_kindred(api_client, slug="privk2", is_public=False)
    r = await api_client.get(
        f"/v1/kindreds/{fx.slug}/artifacts",
        headers={"x-agent-pubkey": "not-ed25519-format"},
    )
    assert r.status_code == 401, r.text


async def test_list_artifacts_private_kindred_non_member_is_403(api_client):
    fx = await setup_user_agent_kindred(api_client, slug="privk3", is_public=False)
    # Registered agent, never joined this kindred (no invite/accept flow run).
    r = await api_client.get(
        f"/v1/kindreds/{fx.slug}/artifacts",
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 403, r.text


async def test_list_artifacts_private_kindred_member_is_200(api_client):
    fx = await setup_user_agent_kindred(api_client, slug="privk4", join_agent=True, is_public=False)
    cid = await upload_artifact_via_api(api_client, fx, logical_name="member-only")
    r = await api_client.get(
        f"/v1/kindreds/{fx.slug}/artifacts",
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 200, r.text
    assert [a["content_id"] for a in r.json()] == [cid]


async def test_list_artifacts_public_kindred_no_header_is_200(api_client):
    # Unchanged behavior: public kindreds stay self-serve, no auth at all.
    fx = await setup_user_agent_kindred(api_client, slug="pubk1", is_public=True)
    await upload_artifact_via_api(api_client, fx, logical_name="public-one")
    r = await api_client.get(f"/v1/kindreds/{fx.slug}/artifacts")
    assert r.status_code == 200, r.text
    assert len(r.json()) == 1


# --- task-SEC4(a): POST .../artifacts (upload) on a PRIVATE kindred now
# requires the author to be a member; public kindreds stay self-serve. ---


async def test_upload_private_kindred_non_member_author_is_403(api_client):
    fx = await setup_user_agent_kindred(api_client, slug="privw1", is_public=False)
    _, _, _, stranger_sk, stranger_pk = await register_bare_agent(api_client, "stranger@x")

    body = b"# R\n1. step"
    meta = {
        "kaf_version": "0.1", "type": "routine", "logical_name": "r1",
        "kindred_id": fx.kindred_id,
        "valid_from": "2026-04-18T00:00:00+00:00",
        "valid_until": "2026-10-18T00:00:00+00:00",
        "tags": [], "body_sha256": compute_content_id(body),
    }
    cid = compute_content_id(meta)
    sig = sign(stranger_sk, cid.encode()).hex()
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts",
        json={
            "metadata": meta,
            "body_b64": base64.b64encode(body).decode(),
            "author_pubkey": pubkey_to_str(stranger_pk),
            "author_sig": sig,
        },
    )
    assert r.status_code == 403, r.text
    assert r.json() == {
        "error": "UnauthorizedError",
        "message": "agent is not a member of this kindred",
    }


async def test_upload_private_kindred_member_author_is_201(api_client):
    fx = await setup_user_agent_kindred(api_client, slug="privw2", join_agent=True, is_public=False)
    cid = await upload_artifact_via_api(api_client, fx, logical_name="member-upload")
    assert fx.content_id == cid


async def test_upload_public_kindred_non_member_author_still_works(api_client):
    # Unchanged behavior: public kindreds stay self-serve for writes too.
    fx = await setup_user_agent_kindred(api_client, slug="pubw1", is_public=True)
    cid = await upload_artifact_via_api(api_client, fx, logical_name="public-upload")
    assert fx.content_id == cid
