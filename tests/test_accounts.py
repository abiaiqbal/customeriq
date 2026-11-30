"""Accounts mode: registration, verification, sessions, password reset, workspaces and cross-user isolation."""
from __future__ import annotations

import json
import re
import sqlite3

import pytest
from fastapi.testclient import TestClient

from src.accounts import store as store_mod
from src.accounts.mailer import OutboxMailer
from src.accounts.store import AccountStore, hash_password, verify_password
from src.api import app as app_mod
from src.api import server as server_mod
from src.api.app import create_app
from tests.conftest import KNOWN_MAPPING, known_frame

HOST = "ciq.test"
ORIGIN = f"http://{HOST}"
SAME = {"Origin": ORIGIN, "Sec-Fetch-Site": "same-origin"}
PASSWORD = "correct horse battery"
CSV = known_frame().to_csv(index=False).encode()


@pytest.fixture
def env(tmp_path):
    outbox = tmp_path / "outbox"
    app = create_app(mode="accounts", data_root=tmp_path / "data", mailer=OutboxMailer(outbox), public_url=ORIGIN,
                     allowed_hosts=(HOST,), allowed_origins=(ORIGIN,))
    return app, outbox, tmp_path / "data"


def _client(app) -> TestClient:
    return TestClient(app, base_url=ORIGIN)


def _mail_to(outbox, email: str) -> dict:
    messages = [json.loads(p.read_text()) for p in sorted(outbox.glob("*.json"))]
    return [m for m in messages if m["to"] == email][-1]


def _token(outbox, email: str) -> str:
    return re.search(r"#token=([A-Za-z0-9_-]+)", _mail_to(outbox, email)["body"]).group(1)


def _signed_in(app, outbox, email: str) -> tuple[TestClient, dict]:
    c = _client(app)
    assert c.post("/api/auth/register", json={"email": email, "password": PASSWORD, "name": "Ada"},
                  headers=SAME).status_code == 202
    assert c.post("/api/auth/verify", json={"token": _token(outbox, email)}, headers=SAME).status_code == 200
    r = c.post("/api/auth/login", json={"email": email, "password": PASSWORD}, headers=SAME)
    assert r.status_code == 200, r.text
    return c, SAME | {"X-CSRF-Token": r.json()["csrf_token"]}


def _import(c, h, target="new", name=None) -> dict:
    up = c.post("/api/import/preview", files={"file": ("shop.csv", CSV, "text/csv")}, headers=h)
    assert up.status_code == 200, up.text
    body = {"upload_id": up.json()["upload_id"], "mapping": KNOWN_MAPPING, "confirm": True, "target": target}
    r = c.post("/api/import/commit", json=body | ({"name": name} if name else {}), headers=h)
    assert r.status_code == 200, r.text
    return r.json()


# --------------------------------------------------------------------------- auth
def test_register_verify_login_logout(env):
    app, outbox, _ = env
    with _client(app) as c:
        assert c.get("/api/session").json() == {"authenticated": False, "mode": "accounts"}
        assert c.post("/api/auth/register", json={"email": "Ada@Example.com", "password": PASSWORD},
                      headers=SAME).json() == {"status": "check-email"}
        # Unverified: correct password, but no session yet.
        r = c.post("/api/auth/login", json={"email": "ada@example.com", "password": PASSWORD}, headers=SAME)
        assert r.status_code == 403 and "customeriq_session" not in r.cookies
        token = _token(outbox, "ada@example.com")
        assert c.post("/api/auth/verify", json={"token": token}, headers=SAME).status_code == 200
        assert c.post("/api/auth/verify", json={"token": token}, headers=SAME).status_code == 400  # single use
        assert c.post("/api/auth/login", json={"email": "ada@example.com", "password": "wrong password!"},
                      headers=SAME).status_code == 401
        r = c.post("/api/auth/login", json={"email": "ADA@example.com", "password": PASSWORD}, headers=SAME)
        assert r.status_code == 200
        cookie = r.headers["set-cookie"].lower()
        assert "httponly" in cookie and "samesite=strict" in cookie and "path=/api" in cookie
        info = c.get("/api/session").json()
        assert info["authenticated"] and info["user"]["email"] == "ada@example.com"
        h = SAME | {"X-CSRF-Token": info["csrf_token"]}
        assert c.post("/api/session/logout", json={}, headers=SAME).status_code == 403  # CSRF token required
        assert c.post("/api/session/logout", json={}, headers=h).status_code == 200
        assert c.get("/api/session").json()["authenticated"] is False
        assert c.get("/api/workspace").status_code == 401


def test_registration_does_not_reveal_existing_accounts_and_unverified_can_be_reclaimed(env):
    app, outbox, data = env
    with _client(app) as c:
        c.post("/api/auth/register", json={"email": "a@example.com", "password": "attacker pass 1"}, headers=SAME)
        # The real owner registers again: the unverified account's password is replaced.
        r = c.post("/api/auth/register", json={"email": "a@example.com", "password": PASSWORD}, headers=SAME)
        assert r.status_code == 202
        c.post("/api/auth/verify", json={"token": _token(outbox, "a@example.com")}, headers=SAME)
        assert c.post("/api/auth/login", json={"email": "a@example.com", "password": "attacker pass 1"},
                      headers=SAME).status_code == 401
        assert c.post("/api/auth/login", json={"email": "a@example.com", "password": PASSWORD},
                      headers=SAME).status_code == 200
        # Verified now: a new registration changes nothing and answers the same way.
        r = c.post("/api/auth/register", json={"email": "a@example.com", "password": "another pass 9"}, headers=SAME)
        assert r.status_code == 202 and r.json() == {"status": "check-email"}
        assert "already has one" in _mail_to(outbox, "a@example.com")["body"]


def test_password_rules_origin_and_throttle(env):
    app, _, _ = env
    with _client(app) as c:
        for pw in ("short", "aaaaaaaaaaaa", "x" * 129):
            assert c.post("/api/auth/register", json={"email": "p@example.com", "password": pw},
                          headers=SAME).status_code == 422
        body = {"email": "p@example.com", "password": PASSWORD}
        assert c.post("/api/auth/register", json=body).status_code == 403  # no Origin
        assert c.post("/api/auth/register", json=body, headers={"Origin": "https://evil.example"}).status_code == 403
        assert c.post("/api/auth/register", json=body, headers=SAME | {"Sec-Fetch-Site": "cross-site"}).status_code == 403
        codes = [c.post("/api/auth/login", json={"email": "nobody@example.com", "password": "guess guess"},
                        headers=SAME).status_code for _ in range(9)]
        assert codes[:8] == [401] * 8 and codes[8] == 429


def test_password_reset_ends_sessions_and_tokens_are_single_use(env):
    app, outbox, _ = env
    c, h = _signed_in(app, outbox, "r@example.com")
    with c, _client(app) as other:
        assert other.post("/api/auth/forgot", json={"email": "nobody@example.com"}, headers=SAME).status_code == 202
        assert other.post("/api/auth/forgot", json={"email": "r@example.com"}, headers=SAME).status_code == 202
        token = _token(outbox, "r@example.com")
        # A rejected password does not spend the link.
        assert other.post("/api/auth/reset", json={"token": token, "password": "aaaaaaaaaaaa"},
                          headers=SAME).status_code == 422
        assert other.post("/api/auth/reset", json={"token": token, "password": "brand new secret"},
                          headers=SAME).status_code == 200
        assert other.post("/api/auth/reset", json={"token": token, "password": "again new secret"},
                          headers=SAME).status_code == 400
        assert c.get("/api/workspace").status_code == 401  # the old session ended
        assert other.post("/api/auth/login", json={"email": "r@example.com", "password": "brand new secret"},
                          headers=SAME).status_code == 200


def test_account_settings_and_delete(env):
    app, outbox, data = env
    c, h = _signed_in(app, outbox, "s@example.com")
    with c:
        assert c.patch("/api/account", json={"name": "Grace"}, headers=h).json()["user"]["name"] == "Grace"
        assert c.post("/api/account/password", json={"current_password": "nope nope", "new_password": "new secret 42"},
                      headers=h).status_code == 403
        assert c.post("/api/account/password", json={"current_password": PASSWORD, "new_password": "new secret 42"},
                      headers=h).status_code == 200
        assert c.get("/api/account").status_code == 200  # this session stays signed in
        _import(c, h)
        uid = AccountStore(data).user_by_email("s@example.com")["id"]
        assert (data / "users" / uid).is_dir()
        assert c.post("/api/account/delete", json={"password": "new secret 42", "confirm": True}, headers=h).status_code == 200
        assert not (data / "users" / uid).exists()
        assert AccountStore(data).user_by_email("s@example.com") is None
        assert c.get("/api/account").status_code == 401


def test_upload_preview_cannot_recreate_a_deleted_accounts_files(env, monkeypatch):
    app, outbox, data = env
    c, h = _signed_in(app, outbox, "race@example.com")
    uid = AccountStore(data).user_by_email("race@example.com")["id"]

    def read_then_account_deleted(*args, **kwargs):  # the account is deleted while the file is being parsed
        app.state.accounts.delete_user(uid)
        return known_frame()

    monkeypatch.setattr(app_mod, "read_table", read_then_account_deleted)
    with c:
        r = c.post("/api/import/preview", files={"file": ("shop.csv", CSV, "text/csv")}, headers=h)
    assert r.status_code == 401
    assert not (data / "users" / uid).exists()


@pytest.mark.parametrize("route", ["/api/import/commit", "/api/dataset/demo"])
def test_dataset_creation_racing_account_deletion_is_401_not_500(env, monkeypatch, route):
    app, outbox, data = env
    c, h = _signed_in(app, outbox, "racer@example.com")
    store = app.state.accounts
    uid = store.user_by_email("racer@example.com")["id"]
    with c:
        body = {"confirm": True, "n_customers": 200}
        if route == "/api/import/commit":
            up = c.post("/api/import/preview", files={"file": ("shop.csv", CSV, "text/csv")}, headers=h).json()
            body = {"upload_id": up["upload_id"], "mapping": KNOWN_MAPPING, "confirm": True, "target": "new"}
        create = store.create_dataset

        def deleted_first(*args, **kwargs):  # the account is deleted after sign-in was checked
            store.delete_user(uid)
            return create(*args, **kwargs)

        monkeypatch.setattr(store, "create_dataset", deleted_first)
        assert c.post(route, json=body, headers=h).status_code == 401
    assert not (data / "users" / uid).exists()


def test_account_delete_reports_leftover_files_and_retries_them(env, monkeypatch):
    app, outbox, data = env
    keep, hk = _signed_in(app, outbox, "keep@example.com")
    c, h = _signed_in(app, outbox, "gone@example.com")
    with keep, c:
        _import(keep, hk)
        _import(c, h)
        store = AccountStore(data)
        kept, gone = (data / "users" / store.user_by_email(e)["id"] for e in ("keep@example.com", "gone@example.com"))
        monkeypatch.setattr(store_mod.shutil, "rmtree", lambda *a, **k: None)  # e.g. a file still open on Windows
        r = c.post("/api/account/delete", json={"password": PASSWORD, "confirm": True}, headers=h)
        assert r.status_code == 200 and r.json() == {"deleted": True, "files_removed": False}
        assert gone.is_dir() and store.user_by_email("gone@example.com") is None
        assert c.get("/api/account").status_code == 401
        monkeypatch.undo()
        unknown = data / "users" / ("f" * 32)  # e.g. accounts.db lost or restored: no row, never deleted
        unknown.mkdir()
        (data / "deleted" / kept.name).touch()  # a marker for a live account (e.g. its deletion failed) is ignored
        AccountStore(data)  # the next start (or the next deletion) removes the leftovers
        assert not gone.exists() and kept.is_dir() and unknown.is_dir()
        assert keep.get("/api/workspace").json()["datasets"]  # other accounts are untouched


# --------------------------------------------------------------------------- workspaces
def test_new_user_has_an_empty_workspace(env):
    app, outbox, _ = env
    c, h = _signed_in(app, outbox, "new@example.com")
    with c:
        assert c.get("/api/workspace").json()["datasets"] == []
        assert c.get("/api/dataset").json()["has_data"] is False
        assert c.post("/api/analytics/kpis", json={}, headers=h).status_code == 409
        assert c.post("/api/dataset/clear", json={"confirm": True}, headers=h).status_code in (404, 405)


def test_import_select_rename_replace_delete(env):
    app, outbox, data = env
    c, h = _signed_in(app, outbox, "w@example.com")
    with c:
        first = _import(c, h, name="Spring sales")
        assert first["imported"] and first["backup_created"] is False
        kpis = c.post("/api/analytics/kpis", json={}, headers=h).json()
        assert kpis["net_revenue"] == pytest.approx(465.0)
        demo = c.post("/api/dataset/demo", json={"confirm": True, "n_customers": 200}, headers=h).json()
        ws = c.get("/api/workspace").json()
        assert [d["name"] for d in ws["datasets"]] == ["Sample shop (synthetic)", "Spring sales"]
        assert ws["active_id"] == demo["dataset_id"]
        assert c.post("/api/analytics/kpis", json={}, headers=h).json()["net_revenue"] != pytest.approx(465.0)
        ws = c.post(f"/api/workspace/datasets/{first['dataset_id']}/select", json={}, headers=h).json()
        assert ws["active_id"] == first["dataset_id"]
        assert c.post("/api/analytics/kpis", json={}, headers=h).json()["net_revenue"] == pytest.approx(465.0)
        ws = c.patch(f"/api/workspace/datasets/{first['dataset_id']}", json={"name": "Renamed"}, headers=h).json()
        assert "Renamed" in [d["name"] for d in ws["datasets"]]
        replaced = _import(c, h, target=first["dataset_id"])
        assert replaced["backup_created"] is True and replaced["dataset_id"] == first["dataset_id"]
        assert len(c.get("/api/workspace").json()["datasets"]) == 2
        for csv in ("revenue_by_customer", "rfm_customers"):
            assert c.post(f"/api/reports/csv/{csv}", json={}, headers=h).status_code == 200
        assert c.post("/api/sql/kpi_summary", json={}, headers=h).status_code == 200
        ws = c.post(f"/api/workspace/datasets/{first['dataset_id']}/delete", json={"confirm": True}, headers=h).json()
        assert ws["active_id"] == demo["dataset_id"] and len(ws["datasets"]) == 1
        uid = AccountStore(data).user_by_email("w@example.com")["id"]
        assert not list((data / "users" / uid).rglob(f"*{first['dataset_id']}*"))


def test_users_cannot_reach_each_others_data(env):
    app, outbox, _ = env
    a, ha = _signed_in(app, outbox, "alice@example.com")
    b, hb = _signed_in(app, outbox, "bob@example.com")
    with a, b:
        alice = _import(a, ha)["dataset_id"]
        up = a.post("/api/import/preview", files={"file": ("x.csv", CSV, "text/csv")}, headers=ha).json()["upload_id"]
        # Bob sees nothing of Alice's: no datasets, no data, no analytics, no exports.
        assert b.get("/api/workspace").json()["datasets"] == []
        assert b.get("/api/dataset").json()["has_data"] is False
        assert b.post("/api/analytics/kpis", json={}, headers=hb).status_code == 409
        assert b.post("/api/reports/csv/revenue_by_customer", json={}, headers=hb).status_code == 409
        # Naming Alice's ids does not help.
        assert b.post(f"/api/workspace/datasets/{alice}/select", json={}, headers=hb).status_code == 404
        assert b.patch(f"/api/workspace/datasets/{alice}", json={"name": "mine"}, headers=hb).status_code == 404
        assert b.post(f"/api/workspace/datasets/{alice}/delete", json={"confirm": True}, headers=hb).status_code == 404
        body = {"upload_id": up, "mapping": KNOWN_MAPPING, "confirm": True}
        assert b.post("/api/import/commit", json=body, headers=hb).status_code == 404
        assert b.post("/api/import/commit", json=body | {"target": alice}, headers=hb).status_code == 404
        # Alice's CSRF token is useless with Bob's cookie.
        assert b.post("/api/dataset/demo", json={"confirm": True}, headers=ha).status_code == 403
        # And Alice still has her data, untouched.
        assert a.post("/api/analytics/kpis", json={}, headers=ha).json()["net_revenue"] == pytest.approx(465.0)
        assert [d["name"] for d in a.get("/api/workspace").json()["datasets"]] == ["shop"]


def test_workspace_limit_and_invalid_ids(env, monkeypatch):
    monkeypatch.setattr(store_mod, "MAX_DATASETS_PER_USER", 1)
    app, outbox, _ = env
    c, h = _signed_in(app, outbox, "l@example.com")
    with c:
        _import(c, h)
        assert c.post("/api/dataset/demo", json={"confirm": True, "n_customers": 200}, headers=h).status_code == 409
        assert c.post("/api/workspace/datasets/..%2F..%2Fx/select", json={}, headers=h).status_code in (404, 422)
        assert c.post("/api/workspace/datasets/ZZZ/select", json={}, headers=h).status_code == 422


# --------------------------------------------------------------------------- store and launcher
def test_passwords_and_migrations(tmp_path):
    stored = hash_password(PASSWORD)
    assert stored.startswith("scrypt$") and PASSWORD not in stored
    assert verify_password(PASSWORD, stored) and not verify_password("other", stored)
    assert not verify_password(PASSWORD, "garbage")
    s1 = AccountStore(tmp_path)
    assert s1.migrate() == len(store_mod.MIGRATIONS)
    assert AccountStore(tmp_path).migrate() == len(store_mod.MIGRATIONS)  # idempotent
    with sqlite3.connect(tmp_path / "accounts.db") as conn:
        conn.execute("PRAGMA user_version = 99")
    with pytest.raises(RuntimeError):
        AccountStore(tmp_path)


def test_operator_backup(tmp_path, env):
    app, outbox, data = env
    c, h = _signed_in(app, outbox, "b@example.com")
    with c:
        _import(c, h)
    written = AccountStore(data).backup_all(tmp_path / "ops-backup")
    assert len(written) == 2 and all(p.is_file() for p in written)
    with pytest.raises(ValueError):
        AccountStore(data).backup_all(data / "inside")


def test_launcher_refuses_unsafe_settings(monkeypatch, tmp_path):
    for k in ("CUSTOMERIQ_SMTP_HOST", "CUSTOMERIQ_MAIL_OUTBOX", "CUSTOMERIQ_ALLOWED_HOSTS", "RENDER_EXTERNAL_HOSTNAME"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("CUSTOMERIQ_MODE", "accounts")
    monkeypatch.setenv("CUSTOMERIQ_DATA_ROOT", str(tmp_path / "d"))
    monkeypatch.setenv("CUSTOMERIQ_PUBLIC_URL", "http://app.example.com")
    with pytest.raises(ValueError, match="https"):
        server_mod.build_app()
    monkeypatch.setenv("CUSTOMERIQ_PUBLIC_URL", "https://app.example.com")
    with pytest.raises(ValueError, match="Email is not configured"):
        server_mod.build_app()
    monkeypatch.setenv("CUSTOMERIQ_MAIL_OUTBOX", str(tmp_path / "o"))
    with pytest.raises(ValueError, match="development only"):
        server_mod.build_app()
    monkeypatch.delenv("CUSTOMERIQ_MAIL_OUTBOX")
    monkeypatch.setenv("CUSTOMERIQ_SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("CUSTOMERIQ_MAIL_FROM", "CustomerIQ <no-reply@example.com>")
    with pytest.raises(ValueError, match="persistent storage"):  # tmp_path is under the temp folder
        server_mod.build_app()
    monkeypatch.setenv("CUSTOMERIQ_PUBLIC_URL", "http://127.0.0.1:8600")
    monkeypatch.setenv("CUSTOMERIQ_SMTP_SECURITY", "none")
    with pytest.raises(ValueError, match="starttls or ssl"):
        server_mod.build_app()
    monkeypatch.setenv("CUSTOMERIQ_SMTP_SECURITY", "starttls")
    app, loopback = server_mod.build_app()
    assert loopback and app.state.mode == "accounts" and app.state.secure_cookies is False
