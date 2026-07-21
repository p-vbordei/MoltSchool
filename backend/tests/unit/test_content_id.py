import pytest

from kindred.crypto.content_id import compute_content_id
from kindred.errors import ValidationError


def test_content_id_stable_for_equal_content():
    a = compute_content_id({"x": 1, "y": 2})
    b = compute_content_id({"y": 2, "x": 1})
    assert a == b
    assert a.startswith("sha256:")
    assert len(a) == len("sha256:") + 64


def test_content_id_differs_for_different_content():
    assert compute_content_id({"x": 1}) != compute_content_id({"x": 2})


def test_content_id_from_bytes():
    cid = compute_content_id(b"hello")
    assert cid == "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"


# --- H1 hardening: compute_content_id is integer-only (cross-backend path) ---


def test_content_id_rejects_float():
    """A1: a real Python float (even a whole-valued one like 1.0) must reject —
    it's the exact case that formats as '1' in JS vs '1.0' in Python."""
    with pytest.raises(ValidationError):
        compute_content_id({"weight": 1.0})


def test_content_id_rejects_non_integer_float():
    with pytest.raises(ValidationError):
        compute_content_id({"weight": 1.5})


def test_content_id_rejects_float_nested_in_list_and_dict():
    with pytest.raises(ValidationError):
        compute_content_id({"items": [1, 2, {"score": 0.5}]})


def test_content_id_allows_bools_ints_strings_arrays_nested():
    """bool is a subclass of int in Python — allowed, not treated as a reject case."""
    cid = compute_content_id(
        {"a": 1, "b": True, "c": "x", "d": [1, 2], "e": {"f": 3}}
    )
    assert cid.startswith("sha256:")


def test_content_id_accepts_boundary_2_53():
    """2^53 is exactly representable as a JS double — must be accepted,
    symmetric with the TS side (see test_canonical.py boundary tests)."""
    cid = compute_content_id({"nonce": 2**53})
    assert cid.startswith("sha256:")


def test_content_id_rejects_above_boundary():
    with pytest.raises(ValueError):
        compute_content_id({"nonce": 2**54})


def test_content_id_golden_vector_ab():
    assert compute_content_id({"a": 1, "b": 2}) == (
        "sha256:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777"
    )


def test_content_id_golden_vector_unicode_name():
    assert compute_content_id({"name": "ü"}) == (
        "sha256:6e960c8bc773c27b4395e01e392b618bb00fce3eee764361b9fb7d4da6ad4c66"
    )
