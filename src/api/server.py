"""Multi-user CustomerIQ server (accounts mode): CUSTOMERIQ_MODE=accounts python -m src.api.server

The local app (python -m src.api) and the public demo (python -m src.api.demo) are unchanged.
Configuration is environment only; the server refuses to start on any missing or unsafe setting.

  CUSTOMERIQ_MODE             must be "accounts" (explicit opt-in)
  CUSTOMERIQ_DATA_ROOT        persistent directory for accounts.db and every user's datasets, e.g. a Render
                              persistent disk mounted at /var/data/customeriq. Never inside the app checkout or the
                              temp folder (both are wiped on redeploy), unless the server is loopback-only
  CUSTOMERIQ_PUBLIC_URL       the address users open, e.g. https://app.example.com (used in email links;
                              https is required unless it is a loopback address for local development)
  CUSTOMERIQ_ALLOWED_HOSTS    optional extra host names; the PUBLIC_URL host and RENDER_EXTERNAL_HOSTNAME are added
  SMTP (see src/accounts/mailer.py): CUSTOMERIQ_SMTP_HOST, _PORT, _USER, _PASSWORD, _SECURITY, CUSTOMERIQ_MAIL_FROM
  CUSTOMERIQ_MAIL_OUTBOX      local development only (loopback PUBLIC_URL): write emails to files instead of sending
  CUSTOMERIQ_MAX_UPLOAD_MB    optional upload limit (default 50, at most 200)
  CUSTOMERIQ_RATE_LIMIT       optional requests per minute per client IP (default 600)
  CUSTOMERIQ_MAX_CONCURRENT   optional concurrent expensive requests (default 4)
  CUSTOMERIQ_FORWARDED_ALLOW_IPS  proxy IPs/CIDRs whose X-Forwarded-For is trusted (see src/api/demo.py)
  PORT                        listen port (default 10000)

Operator backup (verified online copies of every database):  python -m src.api.server backup <dest dir>
"""
from __future__ import annotations

import logging
import os
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

import uvicorn

from src.accounts.mailer import OutboxMailer, mailer_from_env
from src.accounts.store import AccountStore
from src.config import PROJECT_ROOT

from .app import WEB_DIST, create_app
from .demo import _int, _list, proxy_trust

LOOPBACK = ("127.0.0.1", "localhost")


def _data_root(loopback: bool) -> Path:
    raw = os.environ.get("CUSTOMERIQ_DATA_ROOT", "").strip()
    if not raw:
        raise ValueError("CUSTOMERIQ_DATA_ROOT is required (a persistent directory)")
    root = Path(raw).resolve()
    if not loopback:
        for temporary in (PROJECT_ROOT, Path(tempfile.gettempdir()).resolve()):
            if root == temporary or temporary in root.parents:
                raise ValueError(f"CUSTOMERIQ_DATA_ROOT must be on persistent storage, not under {temporary}")
    return root


def build_app():
    if os.environ.get("CUSTOMERIQ_MODE", "").strip().lower() != "accounts":
        raise ValueError("Set CUSTOMERIQ_MODE=accounts to run the multi-user server")
    public_url = os.environ.get("CUSTOMERIQ_PUBLIC_URL", "").strip().rstrip("/")
    parts = urlsplit(public_url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.path or parts.query:
        raise ValueError("CUSTOMERIQ_PUBLIC_URL must be an origin such as https://app.example.com")
    loopback = parts.hostname in LOOPBACK
    if parts.scheme != "https" and not loopback:
        raise ValueError("CUSTOMERIQ_PUBLIC_URL must use https (session cookies are Secure)")
    mailer = mailer_from_env()
    if mailer is None:
        raise ValueError("Email is not configured: set CUSTOMERIQ_SMTP_HOST and related settings")
    if isinstance(mailer, OutboxMailer) and not loopback:
        raise ValueError("CUSTOMERIQ_MAIL_OUTBOX is for local development only; configure SMTP")
    hosts = tuple(dict.fromkeys((parts.hostname,) + _list("CUSTOMERIQ_ALLOWED_HOSTS") + _list("RENDER_EXTERNAL_HOSTNAME")))
    origins = (public_url,) + tuple(f"https://{h}" for h in hosts if h != parts.hostname)
    return create_app(mode="accounts", data_root=_data_root(loopback), mailer=mailer, public_url=public_url,
                      allowed_hosts=hosts, allowed_origins=origins, web_dist=WEB_DIST,
                      max_upload_bytes=_int("CUSTOMERIQ_MAX_UPLOAD_MB", 50, 1, 200) * 1024 * 1024,
                      rate_per_minute=_int("CUSTOMERIQ_RATE_LIMIT", 600, 1, 10_000),
                      max_expensive=_int("CUSTOMERIQ_MAX_CONCURRENT", 4, 1, 32)), loopback


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    if sys.argv[1:2] == ["backup"]:
        if len(sys.argv) != 3:
            sys.exit("usage: python -m src.api.server backup <dest dir>")
        written = AccountStore(_data_root(loopback=False)).backup_all(sys.argv[2])
        print(f"{len(written)} verified database backups written to {Path(sys.argv[2]).resolve()}")
        return
    try:
        port = _int("PORT", 10000, 1, 65535)
        proxies = proxy_trust()
        app, loopback = build_app()
    except ValueError as exc:
        sys.exit(f"CustomerIQ server: {exc}")
    uvicorn.run(app, host="127.0.0.1" if loopback else "0.0.0.0", port=port, server_header=False,
                proxy_headers=bool(proxies), forwarded_allow_ips=proxies or "", log_level="info", access_log=False)


if __name__ == "__main__":
    main()
