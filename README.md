# CustomerIQ

[![Tests](https://github.com/herchapter190-sketch/customeriq/actions/workflows/tests.yml/badge.svg)](https://github.com/herchapter190-sketch/customeriq/actions/workflows/tests.yml)

**Customer revenue, retention and behaviour analytics for online sellers.** Import a sales file, then see who your best customers are, who is drifting away and where the revenue comes from.

**[Live demo: customeriq.abiaiqbal.workers.dev](https://customeriq.abiaiqbal.workers.dev)** · [Architecture](ARCHITECTURE.md) · [SQL guide](SQL_ANALYSIS_GUIDE.md) · [Data dictionary](DATA_DICTIONARY.md)

> **About the public demo:** open the link and go, with no sign-up or login. It is **read-only** and runs on **synthetic data** (seed `20240101`), labelled as such on every page and export. It never touches a local database, personal datasets or user accounts. Hosted on Vercel; the first request after a quiet spell can take a few seconds while the demo data is generated.

![Executive Overview](docs/screenshots/web/standard-overview.png)

## Features

| | |
|---|---|
| **Import** | CSV / Excel, automatic column mapping, validation, returns handling, rejected-row audit, verified backup before every change |
| **Overview** | 8 KPIs vs the previous period, trends, rule-based findings |
| **Segments** | Configurable RFM scoring, 7 segments, R×F grid, customer drill-down |
| **Cohorts** | Monthly retention heatmap and curve |
| **Revenue** | Trend, Pareto concentration, products, categories, countries |
| **Behaviour** | Purchase frequency, gaps, order values, weekday × hour |
| **Inactive** | Active / Cooling / At Risk / Lapsed, overdue flags, win-back list |
| **SQL Library** | 24 documented read-only queries, run with the current filters |
| **Exports** | PDF report, Excel workbook, formula-safe CSV |

## How it works

A FastAPI back end runs the analytics as SQL on SQLite (with pandas for the heavier transforms) and serves the built React + TypeScript front end. PDF reports are generated with ReportLab. The 3D views use three.js and load only when you switch them on. See [ARCHITECTURE.md](ARCHITECTURE.md) and [ANALYTICAL_METHODOLOGY.md](ANALYTICAL_METHODOLOGY.md) for the details.

## Standard

![Revenue Analytics](docs/screenshots/web/standard-revenue.png)

| Cohort Retention | Customer Behaviour |
|---|---|
| ![Cohort Retention](docs/screenshots/web/standard-cohorts.png) | ![Customer Behaviour](docs/screenshots/web/standard-behaviour.png) |

## 3D Exploration

| | |
|---|---|
| ![Overview, 3D](docs/screenshots/web/3d-overview.png) | ![Segments, 3D](docs/screenshots/web/3d-segments.png) |
| ![Cohorts, 3D](docs/screenshots/web/3d-cohorts.png) | ![Behaviour, 3D](docs/screenshots/web/3d-behaviour.png) |

3D Exploration is a six-stop guided tour (three.js, loaded only when switched on; 2D fallback without WebGL).

## On a phone

| Phone · Standard | Phone · 3D | Import guide |
|---|---|---|
| ![Phone, Standard](docs/screenshots/web/standard-mobile.png) | ![Phone, 3D](docs/screenshots/web/3d-mobile.png) | ![Data Management](docs/screenshots/web/standard-data-import.png) |

## Setup

Python 3.15 and Node.js 26 (Windows 11 tested).

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
cd web; npm install; npm run build; cd ..
```

## Run

```powershell
.\.venv\Scripts\python.exe -m src.api
```

Open the **single-use login link** it prints (valid 10 minutes; new one: `python -m src.api login-link`). On an empty database, load the demo or import a file in **Data Management**.

- **Dev (hot reload):** run the API, then `cd web; npm run dev` and paste the login link at <http://127.0.0.1:5173>.
- **Streamlit fallback:** `python -m streamlit run app.py --server.port 8517`
- **Data:** `data/customeriq.db`. Every import, demo load or clear first writes a verified copy to `backups\` (10 newest kept). To restore, stop the server and copy a backup over `data\customeriq.db`.

## Tests

```powershell
.\.venv\Scripts\python.exe -m pytest
cd web; npm run typecheck; npm run build; npm run test:e2e
```

Tests use temporary databases and never touch `data/customeriq.db`. Browser tests for the other modes: `npx playwright test -c playwright.demo.config.ts` and `-c playwright.accounts.config.ts`.

## Deploy and security

Three modes: local (above), the public read-only demo (live on Vercel via `vercel.json`, see [docs/VERCEL.md](docs/VERCEL.md); `render.yaml` also works) and multi-user accounts (`deploy/render.accounts.yaml`, operator guide in [docs/ACCOUNTS.md](docs/ACCOUNTS.md)). Every setting is an environment variable, listed in [.env.example](.env.example). Secrets (SMTP password, API token) go in the host's environment, never in git or the frontend.

- Sessions are `HttpOnly; SameSite=Strict` cookies (`Secure` on HTTPS); every write also needs a CSRF token plus a same-origin check. Passwords are hashed (scrypt), never stored.
- Host allowlist, no CORS, strict CSP and security headers on every response; HSTS on HTTPS deployments. Unexpected errors return a generic 500 and are only logged server side.
- Per-IP rate limits, sign-in throttling, request body limits and upload type/size checks. Each account reads only its own datasets; authorization is enforced in the API.
- Responses over 1 KB are gzip-compressed; hashed `/assets/` files are cached for a year, everything else is `no-store`.

## Stack

Python · FastAPI · SQLite · Pandas · ReportLab · React · TypeScript · Vite · three.js. No paid services or API keys; runs locally on `127.0.0.1`.

## Known limitations

- The public demo is read-only. Importing your own data needs a local install.
- The demo is serverless, so the first request after a pause takes a few seconds (cold start).
- Setup and tests are verified on Windows 11.

## Docs

[Architecture](ARCHITECTURE.md) · [SQL guide](SQL_ANALYSIS_GUIDE.md) · [Data dictionary](DATA_DICTIONARY.md) · [Methodology](ANALYTICAL_METHODOLOGY.md) · [Contributing](CONTRIBUTING.md)

## License

MIT © 2026 Abia Iqbal. See [LICENSE](LICENSE).
