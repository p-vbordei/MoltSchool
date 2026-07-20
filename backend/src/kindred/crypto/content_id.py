import hashlib
from typing import Any

from kindred.crypto.canonical import canonical_json
from kindred.errors import ValidationError


def _reject_non_integer_floats(obj: Any) -> None:
    """Walk the payload and reject any non-integer float.

    content_id is the cross-backend-critical path: artifact metadata is signed
    by the Python client and must verify identically on the TS backend, so
    payloads must be integer-only (float formatting legitimately diverges
    between JS/Python — see canonical_json). `bool` is a subclass of `int` in
    Python and is allowed; a whole-valued `float` like `1.0` is still a float
    and is rejected.
    """
    if isinstance(obj, bool):
        return
    if isinstance(obj, float):
        raise ValidationError("compute_content_id: non-integer numbers are not allowed")
    if isinstance(obj, dict):
        for k, v in obj.items():
            _reject_non_integer_floats(k)
            _reject_non_integer_floats(v)
    elif isinstance(obj, (list, tuple)):
        for item in obj:
            _reject_non_integer_floats(item)


def compute_content_id(payload: Any) -> str:
    """Return sha256:<hex> for the given payload.

    Bytes are hashed directly; all other payloads are canonicalized to JSON first.
    """
    if isinstance(payload, (bytes, bytearray)):
        digest = hashlib.sha256(bytes(payload)).hexdigest()
    else:
        _reject_non_integer_floats(payload)
        digest = hashlib.sha256(canonical_json(payload)).hexdigest()
    return f"sha256:{digest}"
