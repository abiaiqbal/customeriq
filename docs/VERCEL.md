# Public demo on Vercel

**Production:** <https://customeriq-three.vercel.app>

The read-only synthetic demo runs on Vercel. Only the demo is deployed: the local app (`python -m src.api`),
its SQLite database, backups, personal datasets and the accounts mode stay local and are never uploaded.
Visitors need no login; every page and export is labelled as synthetic data.

## How it is laid out

| Part | Where it runs | Files |
|---|---|---|
| React app (pages, 3D, fonts) | Vercel CDN, static | `web/dist` from `npm run build --prefix web` |
| API (`/api/*`) | One Python Vercel Function | `api/index.py`, `api/requirements.txt` |
| Demo data | Generated per cold start into `/tmp` | `scripts/build_demo_db.py` (fixed seed, so every instance serves the same data) |
| Routing, headers, Python version | Vercel config | `vercel.json`, `.python-version` (3.14), `.vercelignore` |

- `api/index.py` always runs demo mode, whatever `CUSTOMERIQ_MODE` says: no login, no write routes, no uploads.
  It refuses the local database and backups, and it has no database to fall back to except the synthetic one it builds.
- `vercel.json` sets the framework to "Other" on purpose. The FastAPI preset would pick the Streamlit `app.py`
  and ignore `api/`.
- No external database, storage, or paid add-on is needed.

## Settings

None are required. The function trusts the hosts Vercel provides (`VERCEL_URL`, `VERCEL_BRANCH_URL`,
`VERCEL_PROJECT_PRODUCTION_URL`), so keep "Automatically expose System Environment Variables" on (the default).
For a custom domain, either add it in Vercel (it becomes the production URL) or set
`CUSTOMERIQ_ALLOWED_HOSTS=your.domain`. `CUSTOMERIQ_RATE_LIMIT` and `CUSTOMERIQ_MAX_CONCURRENT` work as on Render.

## Limits to know

- Cold start: about 3 s to import, then about 3 s to generate the demo data (measured locally). Warm
  instances answer in milliseconds.
- Rate limits and the analytics cache are kept per instance. Vercel's own firewall is the place for a global limit.
- Responses are capped at 4.5 MB. The largest, the raw synthetic CSV at the maximum 6,000 customers, is
  4.25 MB (0.54 MB gzipped).
- `maxDuration` is 60 s. The slowest call, that same raw CSV, takes about 5 s locally.

## Deploy

1. Import the GitHub repository in Vercel. The settings come from `vercel.json`, so leave the defaults.
2. Deploy, then open `/api/health` and a few pages on the new URL.

From a machine with the Vercel CLI, `vercel deploy` uploads only what `.vercelignore` allows.

## Status

Deployed to production at <https://customeriq-three.vercel.app>. Health check:

```
GET /api/health  →  {"status":"ok","api_version":"1"}
```

`render.yaml` still works as an alternative host for the same demo.
