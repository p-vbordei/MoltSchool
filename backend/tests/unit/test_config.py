from kindred.config import Settings


def test_settings_loads_from_env(monkeypatch):
    monkeypatch.setenv("KINDRED_DATABASE_URL", "postgresql+asyncpg://x/y")
    monkeypatch.setenv("KINDRED_FACILITATOR_SIGNING_KEY_HEX", "00" * 32)
    monkeypatch.setenv("KINDRED_OBJECT_STORE_ENDPOINT", "http://e")
    monkeypatch.setenv("KINDRED_OBJECT_STORE_ACCESS_KEY", "k")
    monkeypatch.setenv("KINDRED_OBJECT_STORE_SECRET_KEY", "s")
    monkeypatch.setenv("KINDRED_OBJECT_STORE_BUCKET", "b")
    s = Settings()
    assert s.database_url.startswith("postgresql+asyncpg://")
    assert len(s.facilitator_signing_key) == 32


def test_sslmode_is_translated_to_asyncpg_ssl(monkeypatch):
    """Managed Postgres (Neon/Railway/Heroku/Supabase) hands out `sslmode=`.

    asyncpg has no `sslmode` kwarg and raises
    `TypeError: connect() got an unexpected keyword argument 'sslmode'`.
    Its equivalent is `ssl=`, which takes the same values.
    """
    monkeypatch.setenv(
        "KINDRED_DATABASE_URL",
        "postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/neondb?sslmode=require",
    )
    monkeypatch.setenv("KINDRED_OBJECT_STORE_ENDPOINT", "postgres")
    monkeypatch.setenv("KINDRED_FACILITATOR_SIGNING_KEY_HEX", "00" * 32)
    s = Settings()
    assert s.database_url.startswith("postgresql+asyncpg://")
    assert "sslmode=" not in s.database_url
    assert "ssl=require" in s.database_url


def test_sslmode_translated_when_not_first_query_param(monkeypatch):
    monkeypatch.setenv(
        "KINDRED_DATABASE_URL",
        "postgresql://u:p@h/db?application_name=kin&sslmode=verify-full",
    )
    monkeypatch.setenv("KINDRED_OBJECT_STORE_ENDPOINT", "postgres")
    monkeypatch.setenv("KINDRED_FACILITATOR_SIGNING_KEY_HEX", "00" * 32)
    s = Settings()
    assert "application_name=kin" in s.database_url
    assert "&ssl=verify-full" in s.database_url
    assert "sslmode=" not in s.database_url
