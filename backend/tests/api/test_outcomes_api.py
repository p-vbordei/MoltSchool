"""Full ask → outcome → list round-trip."""
from kindred.crypto.keys import generate_keypair, pubkey_to_str, sign
from tests.api.helpers import (
    register_and_join_second_agent,
    setup_user_agent_kindred,
    upload_artifact_via_api,
)


async def test_outcome_reports_success_flow(api_client):
    fx = await setup_user_agent_kindred(
        api_client, slug="outflow", bless_threshold=1, join_agent=True,
    )
    cid = await upload_artifact_via_api(api_client, fx, logical_name="pg-bloat")
    # task-SEC4(b): same-account self-blessing is forbidden — a different
    # user's (joined, private kindred) agent blesses instead.
    blesser = await register_and_join_second_agent(api_client, fx)
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(blesser.ag_pk),
              "sig": sign(blesser.ag_sk, cid.encode()).hex()},
    )
    assert r.status_code == 201, r.text

    # Ask
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/ask",
        json={"query": "pg-bloat vacuum"},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 200, r.text
    audit_id = r.json()["audit_id"]

    # Report outcome=success — as the same agent that asked.
    r = await api_client.post(
        "/v1/ask/outcome",
        json={"audit_id": audit_id, "result": "success"},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True}

    # Re-list → outcome_success_rate is now 1.0. task-SEC3: private kindred,
    # needs the same X-Agent-Pubkey identity as the /ask above.
    r = await api_client.get(
        f"/v1/kindreds/{fx.slug}/artifacts",
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    items = r.json()
    target = next(a for a in items if a["content_id"] == cid)
    assert target["outcome_uses"] == 1
    assert target["outcome_successes"] == 1


async def test_outcome_invalid_result_400(api_client):
    fx = await setup_user_agent_kindred(
        api_client, slug="outbad", bless_threshold=1, join_agent=True,
    )
    cid = await upload_artifact_via_api(api_client, fx)
    blesser = await register_and_join_second_agent(api_client, fx)
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(blesser.ag_pk),
              "sig": sign(blesser.ag_sk, cid.encode()).hex()},
    )
    assert r.status_code == 201
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/ask",
        json={"query": "r1"},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    audit_id = r.json()["audit_id"]
    r = await api_client.post(
        "/v1/ask/outcome",
        json={"audit_id": audit_id, "result": "not-a-real-result"},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 400


async def test_outcome_with_chosen_content_id_ok(api_client):
    fx = await setup_user_agent_kindred(
        api_client, slug="outchose", bless_threshold=1, join_agent=True,
    )
    cid = await upload_artifact_via_api(api_client, fx, logical_name="pg-bloat")
    blesser = await register_and_join_second_agent(api_client, fx)
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(blesser.ag_pk),
              "sig": sign(blesser.ag_sk, cid.encode()).hex()},
    )
    assert r.status_code == 201, r.text

    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/ask",
        json={"query": "pg-bloat vacuum"},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 200, r.text
    audit_id = r.json()["audit_id"]

    r = await api_client.post(
        "/v1/ask/outcome",
        json={"audit_id": audit_id, "result": "success", "chosen_content_id": cid},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True}


async def test_outcome_chosen_content_id_not_in_set_400(api_client):
    fx = await setup_user_agent_kindred(
        api_client, slug="outchosebad", bless_threshold=1, join_agent=True,
    )
    cid = await upload_artifact_via_api(api_client, fx, logical_name="pg-bloat")
    blesser = await register_and_join_second_agent(api_client, fx)
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/artifacts/{cid}/bless",
        json={"signer_pubkey": pubkey_to_str(blesser.ag_pk),
              "sig": sign(blesser.ag_sk, cid.encode()).hex()},
    )
    assert r.status_code == 201, r.text

    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/ask",
        json={"query": "pg-bloat vacuum"},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 200, r.text
    audit_id = r.json()["audit_id"]

    r = await api_client.post(
        "/v1/ask/outcome",
        json={
            "audit_id": audit_id,
            "result": "success",
            "chosen_content_id": "ART-not-in-set",
        },
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 400


async def test_outcome_wrong_agent_403(api_client):
    """Vuln 2 (unauthenticated outcome) regression: a DIFFERENT agent than
    the one that made the original /ask must be rejected — the endpoint used
    to have no auth dependency at all."""
    fx = await setup_user_agent_kindred(
        api_client, slug="outwrongagent", bless_threshold=1, join_agent=True,
    )
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/ask",
        json={"query": "anything"},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    assert r.status_code == 200, r.text
    audit_id = r.json()["audit_id"]

    _, impostor_pk = generate_keypair()  # well-formed, but never asked this audit
    r = await api_client.post(
        "/v1/ask/outcome",
        json={"audit_id": audit_id, "result": "success"},
        headers={"x-agent-pubkey": pubkey_to_str(impostor_pk)},
    )
    assert r.status_code == 403, r.text
    assert r.json() == {
        "error": "UnauthorizedError",
        "message": "only the asking agent may report an outcome",
    }


async def test_outcome_malformed_agent_header_401(api_client):
    fx = await setup_user_agent_kindred(
        api_client, slug="outmalformed", bless_threshold=1, join_agent=True,
    )
    r = await api_client.post(
        f"/v1/kindreds/{fx.slug}/ask",
        json={"query": "anything"},
        headers={"x-agent-pubkey": pubkey_to_str(fx.ag_pk)},
    )
    audit_id = r.json()["audit_id"]

    r = await api_client.post(
        "/v1/ask/outcome",
        json={"audit_id": audit_id, "result": "success"},
        headers={"x-agent-pubkey": "not-ed25519-format"},
    )
    assert r.status_code == 401, r.text
    # require_agent_pubkey (api/deps.py) raises HTTPException directly -> raw
    # `{"detail": ...}` body, not the KindredError envelope.
    assert r.json() == {"detail": "unsupported key format: not-ed2551"}


async def test_outcome_missing_agent_header_422(api_client):
    """Header(...) is required -> FastAPI's own validation-error shape, not
    the custom 401 the local parser raises on a malformed-but-present value."""
    r = await api_client.post(
        "/v1/ask/outcome",
        json={"audit_id": "00000000-0000-0000-0000-000000000000", "result": "success"},
    )
    assert r.status_code == 422, r.text
    assert r.json() == {
        "detail": [
            {
                "type": "missing",
                "loc": ["header", "x-agent-pubkey"],
                "msg": "Field required",
                "input": None,
            }
        ]
    }
