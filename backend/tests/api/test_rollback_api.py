from kindred.crypto.keys import generate_keypair, pubkey_to_str
from tests.api.helpers import setup_user_agent_kindred, upload_artifact_via_api


async def test_rollback_removes_artifact(api_client):
    # join_agent=True: task-SEC3 — this kindred is private (default), and
    # GET .../artifacts now needs the agent to actually be a member.
    fx = await setup_user_agent_kindred(api_client, slug="rb", join_agent=True)
    await upload_artifact_via_api(api_client, fx)
    agent_header = {"x-agent-pubkey": pubkey_to_str(fx.ag_pk)}

    # Confirm artifact exists
    r = await api_client.get(f"/v1/kindreds/{fx.slug}/artifacts", headers=agent_header)
    assert r.status_code == 200, r.text
    assert len(r.json()) == 1

    # Rollback to seq 2 (kindred_created=1, member_joined=2 [join_agent=True
    # above, needed for the GET below], artifact_uploaded=3). Reverting events
    # with seq > 2 removes the artifact_uploaded event but keeps the join —
    # up_to_seq=1 would undo the join too, and the agent couldn't prove
    # membership on the "artifact gone" GET below.
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/rollback",
        json={"up_to_seq": 2},
        headers={"x-owner-pubkey": pubkey_to_str(fx.owner_pk)},
    )
    assert r.status_code == 200, r.text
    assert r.json()["rolled_back_to"] == 2

    # Artifact gone
    r = await api_client.get(f"/v1/kindreds/{fx.slug}/artifacts", headers=agent_header)
    assert r.status_code == 200, r.text
    assert r.json() == []


async def test_rollback_non_owner_403(api_client):
    """Vuln 1 (IDOR) regression: a syntactically-valid-but-wrong owner pubkey
    must be rejected, not silently accepted (require_owner_pubkey only checks
    header FORMAT — routers/rollback.py must additionally check the pubkey
    actually owns this kindred)."""
    fx = await setup_user_agent_kindred(api_client, slug="rb-nonowner", join_agent=True)
    await upload_artifact_via_api(api_client, fx)
    agent_header = {"x-agent-pubkey": pubkey_to_str(fx.ag_pk)}

    _, impostor_pk = generate_keypair()  # a real, well-formed, but wrong key
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/rollback",
        json={"up_to_seq": 1},
        headers={"x-owner-pubkey": pubkey_to_str(impostor_pk)},
    )
    assert r.status_code == 403, r.text
    assert r.json() == {
        "error": "UnauthorizedError",
        "message": "not the owner of this kindred",
    }

    # Artifact survives — the rollback never ran.
    r = await api_client.get(f"/v1/kindreds/{fx.slug}/artifacts", headers=agent_header)
    assert r.status_code == 200, r.text
    assert len(r.json()) == 1
