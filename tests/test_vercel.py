"""Vercel deployment of the public demo: api/index.py, vercel.json and api/requirements.txt.

The entry builds its own synthetic database in a temp dir; the real database and backups are never opened.
"""
from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.app import PAGE_CSP
from src.api.demo import VercelClientIP
from src.api.security import HSTS, SECURITY_HEADERS, STATIC_CACHE, DemoLimitMiddleware
from src.config import DATA_DIR
from src.database.backup import BACKUP_DIR

ROOT = Path(__file__).resolve().parents[1]
PROD, DEPLOY = "customeriq.example.com", "customeriq-abc123.vercel.app"


@pytest.fixture(scope="module")
def entry():
    """Load api/index.py as Vercel does, with Vercel's system variables and a hostile CUSTOMERIQ_MODE."""
    mp = pytest.MonkeyPatch()
    for name in ("CUSTOMERIQ_ALLOWED_HOSTS", "CUSTOMERIQ_ALLOWED_ORIGINS", "RENDER_EXTERNAL_HOSTNAME", "VERCEL_BRANCH_URL"):
        mp.delenv(name, raising=False)
    mp.setenv("CUSTOMERIQ_MODE", "local")  # the entry must ignore this and still run the read-only demo
    mp.setenv("CUSTOMERIQ_DEMO_DB", str(DATA_DIR / "customeriq.db"))  # ...and never serve the local database
    mp.setenv("VERCEL_PROJECT_PRODUCTION_URL", PROD)
    mp.setenv("VERCEL_URL", DEPLOY)
    spec = importlib.util.spec_from_file_location("vercel_entry", ROOT / "api" / "index.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    yield module
    mp.undo()


def test_entry_serves_only_the_generated_read_only_demo(entry):
    inner = entry.app.app  # VercelClientIP wraps the FastAPI app
    db = Path(inner.state.db_path).resolve()
    assert inner.state.mode == "demo"
    assert Path(DATA_DIR).resolve() not in db.parents and Path(BACKUP_DIR).resolve() not in db.parents
    with TestClient(entry.app, base_url=f"https://{PROD}") as c:
        assert c.get("/api/session").json() == {"authenticated": True, "mode": "demo"}
        info = c.get("/api/dataset").json()
        assert info["meta"]["is_synthetic"] in (True, "true") and info["overview"]["total_rows"] > 10_000
        assert c.post("/api/analytics/kpis", json={}).status_code == 200
        for path in ("/api/dataset/clear", "/api/dataset/demo", "/api/import/commit"):
            assert c.post(path, json={"confirm": True}).status_code == 404, path
        assert c.get("/api/health", headers={"Host": DEPLOY}).status_code == 200
        assert c.get("/api/health", headers={"Host": "evil.example.com"}).status_code == 400
        assert c.get("/", headers={"Host": PROD}).status_code == 404  # pages come from the CDN, not the function


def test_vercel_client_ip_gives_each_visitor_a_bucket():
    async def ok(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"{}"})

    stack = VercelClientIP(DemoLimitMiddleware(ok, per_minute=1))

    async def call(header):
        sent = []

        async def send(m):
            sent.append(m)
        headers = [(b"x-vercel-forwarded-for", header.encode())] if header else []
        await stack({"type": "http", "method": "GET", "path": "/api/meta", "client": ("10.0.0.1", 1),
                     "headers": headers}, None, send)
        return sent[0]["status"]

    async def scenario():
        return [await call("203.0.113.7"), await call("198.51.100.9"), await call("203.0.113.7, 10.1.1.1"),
                await call(""), await call("")]

    # Two visitors each get their own minute; the same visitor is limited; no header falls back to the peer.
    assert asyncio.run(scenario()) == [200, 200, 429, 200, 429]


def test_vercel_json_mirrors_the_app_headers_and_routes():
    cfg = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))
    rules = {r["source"]: {h["key"]: h["value"] for h in r["headers"]} for r in cfg["headers"]}
    shared = {k.decode(): v.decode() for k, v in SECURITY_HEADERS + [HSTS]}
    for api_only in ("cache-control", "content-security-policy"):  # API values; pages get their own below
        shared.pop(api_only)
    assert rules["/(.*)"] == shared
    assert rules["/((?!api/).*)"] == {"content-security-policy": PAGE_CSP}
    for prefix, value in STATIC_CACHE.items():
        assert rules[f"{prefix}(.*)"] == {"cache-control": value.decode()}
    assert cfg["framework"] is None  # never the FastAPI preset: it would ignore api/ and pick the Streamlit app.py
    assert cfg["outputDirectory"] == "web/dist"
    assert cfg["rewrites"][0] == {"source": "/api/:path*", "destination": "/api/index"}
    excluded = cfg["functions"]["api/index.py"]["excludeFiles"]
    for private in ("data/**", "backups/**", "**/*.db", "portfolio/**"):
        assert private in excluded


def test_function_requirements_pin_the_same_versions():
    def pins(path):
        lines = (ROOT / path).read_text(encoding="utf-8").splitlines()
        return dict(line.split("==") for line in lines if "==" in line and not line.startswith("#"))

    function, root = pins("api/requirements.txt"), pins("requirements.txt")
    assert function and all(root.get(name) == version for name, version in function.items())
    assert not {"streamlit", "plotly", "pytest"} & set(function)
