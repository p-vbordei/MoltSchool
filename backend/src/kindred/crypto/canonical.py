import json
from typing import Any

from kindred.errors import ValidationError

_MAX_SAFE_INT = 2**53


def _reject_huge_ints(obj: Any) -> None:
    """Walk the payload and reject integers whose magnitude exceeds 2^53 —
    unrepresentable as a JS double, so the two backends cannot agree.

    NaN/Infinity are rejected separately by `json.dumps(..., allow_nan=False)`.
    Finite floats (e.g. audit scores) are left alone — they still serialize,
    just possibly with different formatting across backends (accepted).
    """
    if isinstance(obj, bool):
        return
    if isinstance(obj, int) and abs(obj) > _MAX_SAFE_INT:
        raise ValueError("canonical_json: integer magnitude exceeds 2^53")
    if isinstance(obj, dict):
        for k, v in obj.items():
            _reject_huge_ints(k)
            _reject_huge_ints(v)
    elif isinstance(obj, (list, tuple)):
        for item in obj:
            _reject_huge_ints(item)


def canonical_json(obj: Any) -> bytes:
    """Deterministic JSON: sorted keys, no whitespace, UTF-8, no ascii escape."""
    _reject_huge_ints(obj)
    text = json.dumps(
        obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    )
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError as e:
        # A lone (unpaired) UTF-16 surrogate in a string value/key — reject
        # cleanly (→ HTTP 400) instead of leaking a 500 from the encode step.
        raise ValidationError(
            "canonical_json: string contains a lone surrogate"
        ) from e
