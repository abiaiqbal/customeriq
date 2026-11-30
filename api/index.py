"""Vercel Function entry: the public, read-only synthetic demo, and nothing else.

vercel.json rewrites every /api/* request here; the React app is static files on Vercel's CDN.
This file always runs demo mode (never the local or accounts app), whatever CUSTOMERIQ_MODE says.
Vercel has no persistent disk and only /tmp is writable, so each cold start generates the demo
database from the fixed synthetic seed into a fresh temp dir (deterministic: every instance serves
the same data), and demo.build_app then verifies it and serves a working copy of it.
"""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # the project root, for src/ and scripts/

from scripts.build_demo_db import build  # noqa: E402
from src.api.demo import VercelClientIP, build_app  # noqa: E402

_db = Path(tempfile.mkdtemp(prefix="customeriq-demo-src-")) / "customeriq-demo.db"
build(_db)
os.environ["CUSTOMERIQ_MODE"] = "demo"
os.environ["CUSTOMERIQ_DEMO_DB"] = str(_db)
app = VercelClientIP(build_app(web_dist=None))  # pages and assets come from the CDN (vercel.json)
