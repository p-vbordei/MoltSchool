import math

import pytest

from kindred.crypto.canonical import canonical_json
from kindred.errors import ValidationError


def test_canonical_sorts_keys():
    a = canonical_json({"b": 1, "a": 2})
    b = canonical_json({"a": 2, "b": 1})
    assert a == b


def test_canonical_no_whitespace():
    assert b" " not in canonical_json({"x": 1})


def test_canonical_utf8_no_ascii_escape():
    assert "ă".encode() in canonical_json({"name": "ănă"})


def test_canonical_nested():
    assert canonical_json({"x": [3, 1, 2]}) == b'{"x":[3,1,2]}'


# --- H1 hardening: reject unrepresentable values, symmetrically with TS ---


def test_canonical_rejects_nan():
    """A3: NaN must be rejected, not silently emitted as `NaN` (invalid JSON)."""
    with pytest.raises(ValueError):
        canonical_json({"score": math.nan})


def test_canonical_rejects_infinity():
    with pytest.raises(ValueError):
        canonical_json({"score": math.inf})
    with pytest.raises(ValueError):
        canonical_json({"score": -math.inf})


def test_canonical_rejects_huge_int():
    """A4: integers whose magnitude exceeds 2^53 can't round-trip through a JS double."""
    with pytest.raises(ValueError):
        canonical_json({"nonce": 9007199254740993})


def test_canonical_still_serializes_finite_floats():
    """Non-integer floats (e.g. audit scores) still serialize — only rejected
    in compute_content_id, not here."""
    assert canonical_json({"score": 0.8}) == b'{"score":0.8}'


def test_canonical_sorts_keys_by_code_point():
    """B1: astral-plane keys sort by code point, matching TS's comparator."""
    a = canonical_json({"\U00010000": 2, "￿": 1})
    b = canonical_json({"￿": 1, "\U00010000": 2})
    assert a == b
    assert a == '{"￿":1,"\U00010000":2}'.encode("utf-8")


def test_canonical_rejects_lone_surrogate_cleanly():
    """B2: a lone high surrogate must raise the project's ValidationError
    (→ HTTP 400), not UnicodeEncodeError (→ HTTP 500)."""
    with pytest.raises(ValidationError):
        canonical_json({"text": "\ud800"})
