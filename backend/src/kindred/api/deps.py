from collections.abc import AsyncIterator

from fastapi import Depends, Header, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from kindred.config import Settings
from kindred.crypto.keys import str_to_pubkey
from kindred.db import make_engine, make_session_factory
from kindred.embeddings.provider import EmbeddingProvider, get_provider
from kindred.storage.object_store import (
    InMemoryObjectStore,
    MinioObjectStore,
    ObjectStore,
    PostgresObjectStore,
)

_settings: Settings | None = None
_engine = None
_session_factory = None
_store: ObjectStore | None = None
_provider: EmbeddingProvider | None = None


def get_settings() -> Settings:
    global _settings
    if _settings is None:
        _settings = Settings()
    return _settings


def get_session_factory():
    global _engine, _session_factory
    if _session_factory is None:
        _engine = make_engine(get_settings())
        _session_factory = make_session_factory(_engine)
    return _session_factory


def get_object_store() -> ObjectStore:
    global _store
    if _store is None:
        s = get_settings()
        # Three backends, selected by endpoint value:
        #   memory / "" / ":0"  → InMemory (dev, lost on restart)
        #   postgres / pg       → PostgresObjectStore (bodies in same DB, no extra service)
        #   anything else       → MinioObjectStore (S3-compatible: MinIO, R2, S3, B2…)
        if s.object_store_endpoint in {"memory", ""} or s.object_store_endpoint.endswith(":0"):
            _store = InMemoryObjectStore()
        elif s.object_store_endpoint in {"postgres", "pg"}:
            _store = PostgresObjectStore(get_session_factory())
        else:
            _store = MinioObjectStore(
                s.object_store_endpoint,
                s.object_store_access_key,
                s.object_store_secret_key.get_secret_value(),
                s.object_store_bucket,
            )
    return _store


async def db_session() -> AsyncIterator[AsyncSession]:
    factory = get_session_factory()
    async with factory() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


def get_embedding_provider() -> EmbeddingProvider | None:
    """None in lexical mode (the default) — no embedding computed, no API call.

    `"openai"`/`"fake"` still resolve to a real provider via `get_provider`.
    """
    global _provider
    settings = get_settings()
    if settings.embedding_provider == "lexical":
        return None
    if _provider is None:
        _provider = get_provider(settings)
    return _provider


async def require_owner_pubkey(x_owner_pubkey: str = Header(...)) -> bytes:
    """Dev-mode auth: owner sends pubkey in header. Plan 06 replaces with OAuth tokens.

    Only validates the header's FORMAT — callers still need to check the
    parsed pubkey actually owns whatever it's being used to act on (see
    routers/rollback.py).
    """
    if not x_owner_pubkey.startswith("ed25519:"):
        raise HTTPException(status_code=401, detail="expected ed25519:hex prefix")
    try:
        return bytes.fromhex(x_owner_pubkey[len("ed25519:"):])
    except ValueError as e:
        raise HTTPException(status_code=401, detail=str(e)) from e


async def require_agent_pubkey(x_agent_pubkey: str = Header(...)) -> bytes:
    """Same shape as ask.py/network_health.py/memberships.py's local parser
    (kept here as the canonical copy for new call sites): missing header ->
    FastAPI's own 422 (Header(...) is required); malformed -> 401.
    """
    try:
        return str_to_pubkey(x_agent_pubkey)
    except ValueError as e:
        raise HTTPException(status_code=401, detail=str(e)) from e


__all__ = [
    "Depends",
    "db_session",
    "get_embedding_provider",
    "get_object_store",
    "get_session_factory",
    "get_settings",
    "require_agent_pubkey",
    "require_owner_pubkey",
]
