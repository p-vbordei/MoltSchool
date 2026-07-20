"""Tests for `kin report <audit_id> <result>`."""
from __future__ import annotations

import json

import httpx
import respx
from typer.testing import CliRunner

from kindred_client import crypto
from kindred_client.cli import app
from kindred_client.config import Config, save_config
from kindred_client.keystore import store_keypair

BACKEND = "http://test.local"
runner = CliRunner()


def _seed_config(fake_home) -> bytes:
    ag_sk, ag_pk = crypto.generate_keypair()
    store_keypair("agent-xyz", ag_sk, ag_pk)
    save_config(Config(backend_url=BACKEND, active_agent_id="agent-xyz"))
    return ag_pk


@respx.mock
def test_report_success_posts_to_outcome_endpoint(fake_home):
    ag_pk = _seed_config(fake_home)
    route = respx.post(f"{BACKEND}/v1/ask/outcome").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    r = runner.invoke(app, [
        "report", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "success",
        "--chose", "ART-abc",
    ])
    assert r.exit_code == 0, r.output
    assert route.called
    req = route.calls[0].request
    assert req.headers["x-agent-pubkey"] == crypto.pubkey_to_str(ag_pk)
    body = json.loads(req.content)
    assert body["audit_id"] == "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    assert body["result"] == "success"
    assert body["chosen_content_id"] == "ART-abc"
    assert body["notes"] == ""


@respx.mock
def test_report_without_chose_sends_null(fake_home):
    _seed_config(fake_home)
    route = respx.post(f"{BACKEND}/v1/ask/outcome").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    r = runner.invoke(app, [
        "report", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "partial",
    ])
    assert r.exit_code == 0, r.output
    body = json.loads(route.calls[0].request.content)
    assert body["chosen_content_id"] is None
    assert body["result"] == "partial"


@respx.mock
def test_report_backend_error_exit_code_1(fake_home):
    _seed_config(fake_home)
    respx.post(f"{BACKEND}/v1/ask/outcome").mock(
        return_value=httpx.Response(400, json={"message": "bad audit"})
    )
    r = runner.invoke(app, [
        "report", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "success",
    ])
    assert r.exit_code == 1
    assert "Backend error" in r.output


def test_report_no_agent_errors(fake_home):
    # No config / agent seeded — report_outcome now requires the agent
    # identity to sign the request header, so this must fail loudly, not
    # silently post an unauthenticated request.
    save_config(Config(backend_url=BACKEND))
    r = runner.invoke(app, [
        "report", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "success",
    ])
    assert r.exit_code == 2
    assert "no active agent" in r.output
