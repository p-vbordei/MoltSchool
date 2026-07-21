"""Tests for `kin save this` — auto-reports latest history entry with an audit_id."""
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


def _seed_config() -> bytes:
    ag_sk, ag_pk = crypto.generate_keypair()
    store_keypair("agent-xyz", ag_sk, ag_pk)
    save_config(Config(backend_url=BACKEND, active_agent_id="agent-xyz"))
    return ag_pk


@respx.mock
def test_save_picks_latest_unconsumed_history_and_reports(fake_home):
    ag_pk = _seed_config()
    hist = fake_home / ".kin" / "history"
    hist.mkdir(parents=True)
    (hist / "20260423T101500Z.json").write_text(json.dumps({
        "tool": "Bash", "exit_code": "0", "timestamp": "20260423T101500Z",
        "output_snippet": "12 passed",
        "audit_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    }))
    route = respx.post(f"{BACKEND}/v1/ask/outcome").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    r = runner.invoke(app, ["save", "this"])
    assert r.exit_code == 0, r.output
    assert route.called
    req = route.calls[0].request
    assert req.headers["x-agent-pubkey"] == crypto.pubkey_to_str(ag_pk)
    body = json.loads(req.content)
    assert body["audit_id"] == "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    assert body["result"] == "success"
    assert body["notes"] == "12 passed"
    # Entry renamed with .consumed suffix.
    entries = list(hist.iterdir())
    assert any(p.name.endswith(".consumed") for p in entries)
    assert not any(p.name.endswith(".json") and not p.name.endswith(".json.consumed") for p in entries)


def test_save_no_history_exits_cleanly(fake_home):
    _seed_config()
    (fake_home / ".kin" / "history").mkdir(parents=True)
    r = runner.invoke(app, ["save", "this"])
    assert r.exit_code == 0
    assert "no history" in r.output.lower()


@respx.mock
def test_save_entry_without_audit_id_consumed_silently(fake_home):
    _seed_config()
    hist = fake_home / ".kin" / "history"
    hist.mkdir(parents=True)
    (hist / "20260423T120000Z.json").write_text(json.dumps({
        "tool": "Bash", "exit_code": "0", "timestamp": "20260423T120000Z",
        "output_snippet": "n/a",
    }))
    # No backend call expected
    route = respx.post(f"{BACKEND}/v1/ask/outcome").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    r = runner.invoke(app, ["save", "this"])
    assert r.exit_code == 0, r.output
    assert not route.called
    assert "no audit_id" in r.output.lower()
    # Entry still renamed to consumed (so it's not picked up again).
    entries = list(hist.iterdir())
    assert any(p.name.endswith(".consumed") for p in entries)


def test_save_no_agent_errors(fake_home):
    # No config / agent seeded — report_outcome now requires the agent
    # identity to sign the request header, so a real history entry with an
    # audit_id must fail loudly, not silently post an unauthenticated request.
    save_config(Config(backend_url=BACKEND))
    hist = fake_home / ".kin" / "history"
    hist.mkdir(parents=True)
    (hist / "20260423T130000Z.json").write_text(json.dumps({
        "tool": "Bash", "exit_code": "0", "timestamp": "20260423T130000Z",
        "output_snippet": "12 passed",
        "audit_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    }))
    r = runner.invoke(app, ["save", "this"])
    assert r.exit_code == 2
    assert "no active agent" in r.output
