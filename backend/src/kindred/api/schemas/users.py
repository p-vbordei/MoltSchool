from pydantic import BaseModel


class RegisterUserReq(BaseModel):
    email: str
    display_name: str
    pubkey: str  # ed25519:hex


class UserOut(BaseModel):
    id: str
    email: str
    display_name: str
    pubkey: str  # ed25519:hex


class UserPubkeyOut(BaseModel):
    """task-SEC4: GET .../by-pubkey response — a pubkey is public, so this
    lookup is reachable by anyone. Omits `email` (PII) on purpose; register's
    own response (UserOut) keeps it since that caller is echoing back the
    email THEY submitted, not looking someone else's up."""

    id: str
    display_name: str
    pubkey: str  # ed25519:hex
