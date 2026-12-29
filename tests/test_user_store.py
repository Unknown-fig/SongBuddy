import json
import logging
import os
import pytest
from user_store import UserStore


@pytest.fixture
def isolated_store(tmp_path, monkeypatch):
    """UserStore pointing at an empty temp file with no KV/remote persistence."""
    for var in (
        "KV_REST_API_URL",
        "UPSTASH_REDIS_REST_URL",
        "KV_REST_API_TOKEN",
        "UPSTASH_REDIS_REST_TOKEN",
        "VERCEL",
    ):
        monkeypatch.delenv(var, raising=False)
    store = UserStore()
    store.file_path = tmp_path / "users.json"
    return store


@pytest.mark.unit
@pytest.mark.parametrize("env_name", ["production", "development", "test"])
def test_demo_account_disabled_by_default_in_every_environment(isolated_store, monkeypatch, env_name):
    """Demo seeding is off by default regardless of ENVIRONMENT."""
    monkeypatch.setenv("ENVIRONMENT", env_name)
    monkeypatch.delenv("ENABLE_DEMO_ACCOUNT", raising=False)
    monkeypatch.delenv("DEMO_ACCOUNT_PASSWORD", raising=False)

    assert isolated_store.is_demo_account_enabled() is False
    assert "dave" not in isolated_store.load_users()


@pytest.mark.unit
@pytest.mark.parametrize("flag_value", ["false", "0", "no", "off", "random"])
def test_demo_account_untruthy_flag_stays_disabled(isolated_store, monkeypatch, flag_value):
    monkeypatch.setenv("ENABLE_DEMO_ACCOUNT", flag_value)
    monkeypatch.setenv("DEMO_ACCOUNT_PASSWORD", "ShouldNotSeed!2026")

    assert isolated_store.is_demo_account_enabled() is False
    assert "dave" not in isolated_store.load_users()


@pytest.mark.unit
@pytest.mark.parametrize("password_value", [None, "", "   "])
def test_demo_account_flag_without_password_warns_once_and_skips_seed(
    isolated_store, monkeypatch, caplog, password_value
):
    """ENABLE_DEMO_ACCOUNT alone must never seed a demo user or emit repeated warnings."""
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("ENABLE_DEMO_ACCOUNT", "true")
    if password_value is None:
        monkeypatch.delenv("DEMO_ACCOUNT_PASSWORD", raising=False)
    else:
        monkeypatch.setenv("DEMO_ACCOUNT_PASSWORD", password_value)

    assert isolated_store.is_demo_account_enabled() is False
    with caplog.at_level(logging.WARNING, logger="songbuddy.user_store"):
        first = isolated_store.load_users()
        second = isolated_store.load_users()

    assert "dave" not in first
    assert "dave" not in second
    warnings = [
        record for record in caplog.records
        if "DEMO_ACCOUNT_PASSWORD" in record.getMessage()
    ]
    assert len(warnings) == 1


@pytest.mark.unit
def test_demo_account_enabled_only_with_flag_and_explicit_password(isolated_store, monkeypatch):
    """Seeding requires both the opt-in flag and a non-empty password; no default password exists."""
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("ENABLE_DEMO_ACCOUNT", "true")
    monkeypatch.setenv("DEMO_ACCOUNT_PASSWORD", "OptInSecret!2026")

    assert isolated_store.is_demo_account_enabled() is True
    users = isolated_store.load_users()
    assert "dave" in users

    from auth import auth_manager
    assert auth_manager.verify_password("OptInSecret!2026", users["dave"]["password_hash"])
    assert not auth_manager.verify_password("SongBuddy2026!", users["dave"]["password_hash"])


@pytest.mark.unit
@pytest.mark.parametrize("flag_value", ["1", "true", "yes", "on", "TRUE"])
def test_demo_account_flag_accepts_truthy_values(isolated_store, monkeypatch, flag_value):
    monkeypatch.setenv("ENABLE_DEMO_ACCOUNT", flag_value)
    monkeypatch.setenv("DEMO_ACCOUNT_PASSWORD", "OptInSecret!2026")

    assert isolated_store.is_demo_account_enabled() is True
    assert "dave" in isolated_store.load_users()


@pytest.mark.unit
def test_persisted_users_are_never_deleted_when_demo_disabled(isolated_store, monkeypatch):
    """Toggling demo seeding never removes already-persisted users."""
    existing = {
        "alice": {
            "password_hash": "hash_abc",
            "name": "Alice Tester",
            "email": "alice@test.com",
        }
    }
    isolated_store.file_path.write_text(json.dumps(existing), encoding="utf-8")
    monkeypatch.delenv("ENABLE_DEMO_ACCOUNT", raising=False)
    monkeypatch.delenv("DEMO_ACCOUNT_PASSWORD", raising=False)

    users = isolated_store.load_users()
    assert set(users) == {"alice"}
    assert users["alice"]["name"] == "Alice Tester"
    assert "dave" not in users


@pytest.mark.unit
def test_user_store_save_and_retrieve(tmp_path):
    """Verify UserStore can save and get users locally"""
    store = UserStore()
    store.file_path = tmp_path / "test_users.json"
    
    test_user = {
        "password_hash": "hash_abc",
        "name": "Alice Tester",
        "email": "alice@test.com"
    }
    store.save_user("alice", test_user)
    
    loaded = store.get_user("alice")
    assert loaded is not None
    assert loaded["name"] == "Alice Tester"
    assert loaded["email"] == "alice@test.com"

@pytest.mark.unit
def test_config_stable_secret_in_production(monkeypatch):
    """Verify get_or_create_secret_key does not return ephemeral random keys when metadata exists"""
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.delenv("SECRET_KEY", raising=False)
    monkeypatch.setenv("VERCEL_PROJECT_ID", "prj_test123")
    
    from config import get_or_create_secret_key
    k1 = get_or_create_secret_key()
    k2 = get_or_create_secret_key()
    assert k1 == k2
    assert len(k1) >= 32

@pytest.mark.unit
def test_placeholder_secret_key_rejected(monkeypatch):
    """Verify placeholder template string is rejected and not treated as valid key."""
    from config import is_valid_secret_key, get_or_create_secret_key
    
    # 39-char placeholder from .env.example
    assert is_valid_secret_key("generate-with-secrets.token_urlsafe(32)") is False
    assert is_valid_secret_key("your-secret-key-here-must-be-at-least-32-chars") is False
    assert is_valid_secret_key("change-me-to-a-secure-random-secret-key-32-chars") is False
    assert is_valid_secret_key("short_key") is False
    assert is_valid_secret_key("a" * 32) is True

    # When placeholder is in env, get_or_create_secret_key generates or derives secure key
    monkeypatch.setenv("SECRET_KEY", "generate-with-secrets.token_urlsafe(32)")
    key = get_or_create_secret_key()
    assert key != "generate-with-secrets.token_urlsafe(32)"
    assert len(key) >= 32

@pytest.mark.unit
def test_validate_environment_optional_spotify(monkeypatch):
    """Verify validate_environment does not raise error when Spotify credentials are not set."""
    from config import validate_environment
    monkeypatch.delenv("SPOTIPY_CLIENT_ID", raising=False)
    monkeypatch.delenv("SPOTIPY_CLIENT_SECRET", raising=False)
    
    # Should complete without EnvironmentError
    validate_environment()
