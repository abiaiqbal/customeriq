# CustomerIQ multi-user app (accounts mode)

Three ways to run the same code. The first two are unchanged.

| Mode | Command | Who it is for |
|---|---|---|
| local | `python -m src.api` | one person on their own computer (terminal login link) |
| demo | `python -m src.api.demo` | the public read-only demo on Render (`render.yaml`) |
| **accounts** | `python -m src.api.server` | the multi-user app: sign-up, personal workspaces, uploads |

## How it works

- **Accounts** live in `accounts.db` under `CUSTOMERIQ_DATA_ROOT`: users, sessions, one-time email tokens and dataset records. Schema changes are numbered migrations (`MIGRATIONS` in `src/accounts/store.py`, tracked by `PRAGMA user_version`). Each migration is applied in one transaction, and the server refuses a database newer than its code.
- **Each dataset is its own SQLite file**, stored at `users/<user id>/datasets/<dataset id>.db`. The existing analytics, SQL library, reports and exports run unchanged: `require_user` (`src/api/accounts.py`) points each request at the signed-in user's active dataset. Paths come only from server-generated ids, and every lookup is filtered by the owner, so a request cannot name another user's data. With no dataset selected, reads see an empty in-memory database.
- **Passwords** use scrypt (stdlib; N=2^15, r=8, p=3) with a per-user salt. Unknown emails cost the same work, so timing does not reveal which accounts exist.
- **Sessions** use a random id in an `HttpOnly; SameSite=Strict; Path=/api` cookie, marked `Secure` when the public URL is https. Only the id's SHA-256 is stored, and sessions expire after 7 days. Writes need the CSRF token, an allowed Origin and same-origin `Sec-Fetch-Site`. A password change ends other sessions; a reset ends all of them.
- **Email**: there is no session before email verification. Registration, resend and forgot-password give the same answer whether or not an address exists. Re-registering an *unverified* address replaces its password, so whoever owns the inbox wins. Links carry the token in the URL fragment, which never reaches server or proxy logs. Tokens are single-use, expire (24 h verify, 1 h reset) and are stored hashed.
- **Limits**:
  - 8 failed logins per account per 15 minutes
  - 30 auth form posts per IP per 10 minutes
  - 4 account emails per address per hour
  - 10 datasets per user
  - upload size `CUSTOMERIQ_MAX_UPLOAD_MB` (default 50)
  - the per-IP rate limit and concurrency cap from the demo
- **Uploads**: previews are kept on disk in the owner's `uploads/` folder: at most 2 per user, expiring after 30 minutes. Replacing a dataset takes a verified backup first (3 kept per dataset). Deleting a dataset or the account removes its files and backups.

## Run it locally

```powershell
cd web; npm run build; cd ..
$env:CUSTOMERIQ_MODE = 'accounts'
$env:CUSTOMERIQ_DATA_ROOT = "$HOME\customeriq-accounts"     # any folder outside the project
$env:CUSTOMERIQ_PUBLIC_URL = 'http://127.0.0.1:8600'
$env:CUSTOMERIQ_MAIL_OUTBOX = "$HOME\customeriq-outbox"     # emails are written here as JSON, not sent
$env:PORT = '8600'
.\.venv\Scripts\python.exe -m src.api.server
```

The outbox is accepted only for a loopback public URL. On any other address the server refuses to start until SMTP is configured.

## Deploy (what you must set up)

1. **SMTP provider** (Postmark, Amazon SES, Mailgun, Resend, Brevo …). Verify a sending domain, then set `CUSTOMERIQ_SMTP_HOST`, `_PORT`, `_USER`, `_PASSWORD`, `_SECURITY` (starttls or ssl) and `CUSTOMERIQ_MAIL_FROM`.
2. **Hosting**: Vercel is the intended platform for accounts mode, but Vercel compatibility is not complete yet, so there are no hosting steps here. Accounts mode needs `CUSTOMERIQ_PUBLIC_URL` and the SMTP values set wherever it runs. The public demo stays on Render, and `render.yaml` is unchanged.
3. **Backups**: run `python -m src.api.server backup <dest dir>`. It writes verified online copies of `accounts.db` and every dataset.

## Tests

- `pytest tests/test_accounts.py` covers registration, verification, login throttling, reset, account deletion, workspaces, cross-user isolation, migrations, the operator backup and the launcher's refusals.
- `cd web; npx playwright test -c playwright.accounts.config.ts` (after `npm run build`) drives a real browser through the full user journey against the real launcher.

## Known limits (deliberate, for now)

- One server instance: SQLite files on one disk, plus in-memory throttles. Scaling out needs Postgres (the analytics SQL is SQLite-specific) and a shared rate-limit store.
- Not built yet: changing the account email address, breached-password checks, 2FA, OAuth sign-in, and an admin console.
