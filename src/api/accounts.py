"""Multi-user accounts mode (``create_app(mode="accounts")``).

Registration with email verification, login/logout, password reset, account settings, and a personal
workspace of datasets per user. Every analytics, SQL, report and export route of the shared router runs
against the signed-in user's selected dataset: ``require_user`` resolves it from the server-side session
and sets ``request.state.db_path``. Nothing in a request can name another user's dataset or file.

Sessions: random id in an ``HttpOnly; SameSite=Strict; Path=/api`` cookie (``Secure`` behind HTTPS), only
its SHA-256 stored. Unsafe requests need the session's CSRF token, an allowed Origin and same-origin
Sec-Fetch-Site (the same check as the local app). Pre-login forms need an allowed Origin.
"""
from __future__ import annotations

import logging
import threading
import time
from types import SimpleNamespace
from typing import Annotated, Literal

from fastapi import APIRouter, BackgroundTasks, Depends, FastAPI, HTTPException, Request
from fastapi.responses import Response
from pydantic import StringConstraints

from src.accounts.store import (MAX_DATASETS_PER_USER, SESSION_TTL_S, AccountStore, burn_password_check,
                                hash_password, verify_password)
from src.config import CleaningOptions
from src.database.backup import BackupError
from src.database.connection import session
from src.etl.cleaner import detect_currency
from src.etl.loader import apply_mapping
from src.etl.pipeline import import_dataframe, load_demo_dataset

from . import schemas as s
from .app import _drop_upload, _json, _load_upload, _safe_msg, _summary_payload
from .security import SAFE_METHODS, SESSION_COOKIE, check_csrf

log = logging.getLogger("customeriq.accounts")

VERIFY_TTL_S = 24 * 3600
RESET_TTL_S = 3600

# --------------------------------------------------------------------------- request models
_PRINTABLE = r"^[^\x00-\x1f\x7f<>]*$"
Email = Annotated[str, StringConstraints(strip_whitespace=True, to_lower=True, min_length=3, max_length=254,
                                         pattern=r"^[^@\s<>\"'(),;:\\]+@[^@\s<>\"'(),;:\\]+\.[^@\s<>\"'(),;:\\]+$")]
NewPassword = Annotated[str, StringConstraints(min_length=10, max_length=128)]
AnyPassword = Annotated[str, StringConstraints(min_length=1, max_length=128)]
Name = Annotated[str, StringConstraints(strip_whitespace=True, max_length=80, pattern=_PRINTABLE)]
DatasetName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80, pattern=_PRINTABLE)]
Token = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{20,128}$")]
DatasetId = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]


class RegisterIn(s.Strict):
    email: Email
    password: NewPassword
    name: Name = ""


class LoginIn(s.Strict):
    email: Email
    password: AnyPassword


class EmailIn(s.Strict):
    email: Email


class TokenIn(s.Strict):
    token: Token


class ResetIn(s.Strict):
    token: Token
    password: NewPassword


class NameIn(s.Strict):
    name: Name


class PasswordChangeIn(s.Strict):
    current_password: AnyPassword
    new_password: NewPassword


class DeleteAccountIn(s.Strict):
    password: AnyPassword
    confirm: Literal[True]


class DatasetNameIn(s.Strict):
    name: DatasetName


class AccountImportCommit(s.ImportCommit):
    target: Literal["new"] | DatasetId = "new"   # a new dataset, or the id of one of the user's own to replace
    name: DatasetName | None = None


class AccountDemoRequest(s.DemoRequest):
    name: DatasetName | None = None


# --------------------------------------------------------------------------- throttling
class Throttle:
    """Fixed-window counters in memory.
    shortcut: per process; run one instance or move to Redis to scale out."""

    def __init__(self) -> None:
        self.hits: dict[tuple, tuple[float, int]] = {}
        self.lock = threading.Lock()

    def allow(self, key: tuple, limit: int, window_s: float) -> bool:
        now = time.monotonic()
        with self.lock:
            if len(self.hits) > 50_000:
                self.hits = {k: v for k, v in self.hits.items() if now - v[0] < 3600}
            start, n = self.hits.get(key, (now, 0))
            if now - start >= window_s:
                start, n = now, 0
            self.hits[key] = (start, n + 1)
            return n < limit

    def clear(self, key: tuple) -> None:
        with self.lock:
            self.hits.pop(key, None)


def _ip(request: Request) -> str:
    return (request.client.host if request.client else "") or "unknown"


def _limit(request: Request, key: tuple, limit: int, window_s: float, msg: str = "Too many attempts; try again later"):
    if not request.app.state.throttle.allow(key, limit, window_s):
        raise HTTPException(429, msg, headers={"Retry-After": str(int(window_s))})


# --------------------------------------------------------------------------- dependencies
def require_same_origin(request: Request) -> None:
    """Pre-login forms: refuse posts from other sites (login CSRF) and per-IP floods."""
    if request.method in SAFE_METHODS:
        return
    origin = request.headers.get("origin")
    if origin is None or origin not in request.app.state.allowed_origins:
        raise HTTPException(403, "Cross-origin request refused")
    if request.headers.get("sec-fetch-site") not in (None, "same-origin"):
        raise HTTPException(403, "Cross-origin request refused")
    _limit(request, ("auth-ip", _ip(request)), 30, 600)


def require_user(request: Request) -> None:
    """Every workspace route: a valid session, CSRF on writes, and the user's own active dataset."""
    store: AccountStore = request.app.state.accounts
    sid = request.cookies.get(SESSION_COOKIE)
    found = store.session(sid)
    if found is None:
        raise HTTPException(401, "Not signed in")
    if request.method not in SAFE_METHODS:
        check_csrf(request, SimpleNamespace(csrf=found["csrf"]))
    request.state.user = found
    request.state.sid = sid
    # ":memory:" = no dataset yet: reads see an empty database, never another user's or a shared one.
    request.state.db_path = (str(store.dataset_path(found["id"], found["dataset_id"])) if found["dataset_id"]
                             else ":memory:")


# --------------------------------------------------------------------------- helpers
def _user_payload(user) -> dict:
    return {"email": user["email"], "name": user["name"], "verified": user["email_verified_at"] is not None}


def _set_session_cookie(request: Request, response: Response, sid: str) -> None:
    response.set_cookie(SESSION_COOKIE, sid, max_age=SESSION_TTL_S, path="/api", httponly=True, samesite="strict",
                        secure=request.app.state.secure_cookies)


def _clear_session_cookie(request: Request, response: Response) -> None:
    response.delete_cookie(SESSION_COOKIE, path="/api", httponly=True, samesite="strict",
                           secure=request.app.state.secure_cookies)


def _mail(request: Request, tasks: BackgroundTasks, to: str, subject: str, body: str) -> None:
    # At most 4 account emails per address per hour, so the forms cannot be used to flood an inbox.
    if request.app.state.throttle.allow(("mail", to), 4, 3600):
        tasks.add_task(request.app.state.mailer.send, to, subject, body)


def _link(request: Request, page: str, token: str) -> str:
    # The token travels in the fragment, which browsers never send to a server or proxy log.
    return f"{request.app.state.public_url}/{page}#token={token}"


def _send_verification(request: Request, tasks: BackgroundTasks, user_id: str, email: str) -> None:
    token = request.app.state.accounts.issue_token(user_id, "verify", VERIFY_TTL_S)
    _mail(request, tasks, email, "Confirm your CustomerIQ email address",
          "Welcome to CustomerIQ.\n\nConfirm your email address to open your workspace (link valid for 24 hours):\n"
          f"{_link(request, 'verify-email', token)}\n\nIf you did not create an account, ignore this message.")


def _check_new_password(email: str, password: str) -> None:
    if (email and password.strip().lower() == email.lower()) or len(set(password)) < 4:
        raise HTTPException(422, "password: Choose a less predictable password")


def _user_lock(request: Request, user_id: str) -> threading.Lock:
    """One write at a time per user, so imports by different users never wait for each other."""
    state = request.app.state
    with state.user_locks_guard:
        return state.user_locks.setdefault(user_id, threading.Lock())


def _workspace(store: AccountStore, user_id: str) -> dict:
    user = store.user(user_id)
    return {"datasets": store.datasets(user_id), "active_id": user["active_dataset_id"] if user else None,
            "max_datasets": MAX_DATASETS_PER_USER}


def _default_name(filename: str) -> str:
    stem = filename.rsplit(".", 1)[0].strip() or "Imported data"
    return "".join(ch for ch in stem if ch.isprintable() and ch not in "<>")[:80] or "Imported data"


# --------------------------------------------------------------------------- routes
def install(app: FastAPI) -> None:
    """Session, auth, account and workspace routes. The caller adds the shared analytics router."""

    @app.get("/api/session")
    def session_info(request: Request) -> Response:
        found = request.app.state.accounts.session(request.cookies.get(SESSION_COOKIE))
        if found is None:  # 200, so the page knows to show sign-in for this mode
            return _json({"authenticated": False, "mode": "accounts"})
        return _json({"authenticated": True, "mode": "accounts", "csrf_token": found["csrf"],
                      "user": _user_payload(found)})

    auth = APIRouter(prefix="/api/auth", dependencies=[Depends(require_same_origin)])

    @auth.post("/register", status_code=202)
    def register(request: Request, req: RegisterIn, tasks: BackgroundTasks) -> dict:
        _check_new_password(req.email, req.password)
        store: AccountStore = request.app.state.accounts
        user_id, status = store.register(req.email, req.name, hash_password(req.password))
        if status == "exists":
            _mail(request, tasks, req.email, "Someone tried to register with your email",
                  "Someone tried to create a CustomerIQ account with this address, which already has one.\n\n"
                  f"Sign in: {request.app.state.public_url}/login\n"
                  f"Forgot your password? {request.app.state.public_url}/forgot-password\n\n"
                  "If this was not you, no action is needed.")
        else:
            _send_verification(request, tasks, user_id, req.email)
        # The same answer either way, so the form does not reveal which addresses have accounts.
        return {"status": "check-email"}

    @auth.post("/verify")
    def verify(request: Request, req: TokenIn) -> dict:
        store: AccountStore = request.app.state.accounts
        user_id = store.consume_token(req.token, "verify")
        if user_id is None:
            raise HTTPException(400, "This confirmation link is invalid, expired or already used")
        store.mark_verified(user_id)  # deliberately no automatic sign-in: the link proves the inbox, not the password
        return {"verified": True}

    @auth.post("/resend", status_code=202)
    def resend(request: Request, req: EmailIn, tasks: BackgroundTasks) -> dict:
        user = request.app.state.accounts.user_by_email(req.email)
        if user is not None and user["email_verified_at"] is None:
            _send_verification(request, tasks, user["id"], user["email"])
        return {"status": "check-email"}

    @auth.post("/login")
    def login(request: Request, req: LoginIn) -> Response:
        _limit(request, ("login", req.email), 8, 900, "Too many sign-in attempts for this account; try again in 15 minutes")
        store: AccountStore = request.app.state.accounts
        user = store.user_by_email(req.email)
        if user is None:
            burn_password_check(req.password)
            raise HTTPException(401, "Email or password is incorrect")
        if not verify_password(req.password, user["password_hash"]):
            raise HTTPException(401, "Email or password is incorrect")
        if user["email_verified_at"] is None:
            raise HTTPException(403, "Confirm your email address first: open the link we sent you")
        request.app.state.throttle.clear(("login", req.email))
        store.revoke_session(request.cookies.get(SESSION_COOKIE))
        sid, csrf = store.create_session(user["id"])
        response = _json({"authenticated": True, "mode": "accounts", "csrf_token": csrf, "user": _user_payload(user)})
        _set_session_cookie(request, response, sid)
        return response

    @auth.post("/forgot", status_code=202)
    def forgot(request: Request, req: EmailIn, tasks: BackgroundTasks) -> dict:
        store: AccountStore = request.app.state.accounts
        user = store.user_by_email(req.email)
        if user is not None:
            token = store.issue_token(user["id"], "reset", RESET_TTL_S)
            _mail(request, tasks, user["email"], "Reset your CustomerIQ password",
                  f"Choose a new password (link valid for 1 hour):\n{_link(request, 'reset-password', token)}\n\n"
                  "If you did not ask for this, ignore this message; your password stays the same.")
        return {"status": "check-email"}

    @auth.post("/reset")
    def reset(request: Request, req: ResetIn) -> dict:
        store: AccountStore = request.app.state.accounts
        _check_new_password("", req.password)  # before the single-use token is spent
        user_id = store.consume_token(req.token, "reset")
        if user_id is None:
            raise HTTPException(400, "This reset link is invalid, expired or already used")
        user = store.user(user_id)
        _check_new_password(user["email"], req.password)
        store.set_password(user_id, hash_password(req.password))  # signs out every session
        store.mark_verified(user_id)  # the link proved the inbox
        return {"reset": True}

    app.include_router(auth)

    me = APIRouter(prefix="/api", dependencies=[Depends(require_user)])

    @me.post("/session/logout")
    def logout(request: Request) -> Response:
        request.app.state.accounts.revoke_session(request.state.sid)
        response = _json({"logged_out": True})
        _clear_session_cookie(request, response)
        return response

    @me.get("/account")
    def account(request: Request) -> dict:
        return {"user": _user_payload(request.state.user), "datasets": len(
            request.app.state.accounts.datasets(request.state.user["id"]))}

    @me.patch("/account")
    def account_update(request: Request, req: NameIn) -> dict:
        request.app.state.accounts.set_name(request.state.user["id"], req.name)
        return {"user": _user_payload(request.app.state.accounts.user(request.state.user["id"]))}

    @me.post("/account/password")
    def account_password(request: Request, req: PasswordChangeIn) -> dict:
        store: AccountStore = request.app.state.accounts
        user = store.user(request.state.user["id"])
        _limit(request, ("password", user["id"]), 8, 900)
        if not verify_password(req.current_password, user["password_hash"]):
            raise HTTPException(403, "The current password is incorrect")
        _check_new_password(user["email"], req.new_password)
        store.set_password(user["id"], hash_password(req.new_password), keep_session=request.state.sid)
        return {"changed": True, "other_sessions_ended": True}

    @me.post("/account/logout-others")
    def logout_others(request: Request) -> dict:
        request.app.state.accounts.revoke_other_sessions(request.state.user["id"], request.state.sid)
        return {"other_sessions_ended": True}

    @me.post("/account/delete")
    def account_delete(request: Request, req: DeleteAccountIn) -> Response:
        store: AccountStore = request.app.state.accounts
        user = store.user(request.state.user["id"])
        _limit(request, ("password", user["id"]), 8, 900)
        if not verify_password(req.password, user["password_hash"]):
            raise HTTPException(403, "The password is incorrect")
        with _user_lock(request, user["id"]):
            files_removed = store.delete_user(user["id"])
        # The account itself is gone either way; leftover files are retried automatically.
        response = _json({"deleted": True, "files_removed": files_removed})
        _clear_session_cookie(request, response)
        return response

    # ----------------------------------------------------------------- workspace
    @me.get("/workspace")
    def workspace(request: Request) -> dict:
        return _workspace(request.app.state.accounts, request.state.user["id"])

    @me.post("/workspace/datasets/{dataset_id}/select")
    def dataset_select(request: Request, dataset_id: DatasetId) -> dict:
        store: AccountStore = request.app.state.accounts
        if not store.select_dataset(request.state.user["id"], dataset_id):
            raise HTTPException(404, "Dataset not found")
        return _workspace(store, request.state.user["id"])

    @me.patch("/workspace/datasets/{dataset_id}")
    def dataset_rename(request: Request, dataset_id: DatasetId, req: DatasetNameIn) -> dict:
        store: AccountStore = request.app.state.accounts
        if not store.rename_dataset(request.state.user["id"], dataset_id, req.name):
            raise HTTPException(404, "Dataset not found")
        return _workspace(store, request.state.user["id"])

    @me.post("/workspace/datasets/{dataset_id}/delete")
    def dataset_delete(request: Request, dataset_id: DatasetId, _: s.ConfirmRequest) -> dict:
        store: AccountStore = request.app.state.accounts
        uid = request.state.user["id"]
        with _user_lock(request, uid):
            if not store.delete_dataset(uid, dataset_id):
                raise HTTPException(404, "Dataset not found")
        return _workspace(store, uid)

    @me.post("/import/commit")
    def import_commit(request: Request, req: AccountImportCommit) -> Response:
        store: AccountStore = request.app.state.accounts
        uid = request.state.user["id"]
        entry = _load_upload(request, req.upload_id)
        if entry is None:
            raise HTTPException(404, "Upload not found or expired; upload the file again")
        filename, raw = entry
        options = CleaningOptions(**req.options.model_dump())
        with _user_lock(request, uid):
            try:  # validate first so a bad mapping never creates, backs up or changes a dataset
                detect_currency(apply_mapping(raw, req.mapping), req.currency)
            except ValueError as exc:
                raise HTTPException(422, _safe_msg(exc)) from None
            backup = False
            if req.target == "new":
                try:
                    dataset_id = store.create_dataset(uid, req.name or _default_name(filename), filename)
                except ValueError as exc:  # workspace full
                    raise HTTPException(409, str(exc)) from None
                except LookupError:  # the account was deleted meanwhile
                    raise HTTPException(401, "Not signed in") from None
            else:
                if store.dataset(uid, req.target) is None:
                    raise HTTPException(404, "Dataset not found")
                dataset_id = req.target
                backup = _backup_dataset(store, uid, dataset_id)
            created = req.target == "new"
            try:
                with session(store.dataset_path(uid, dataset_id)) as conn:
                    result = import_dataframe(conn, raw, req.mapping, source_name=filename, is_synthetic=False,
                                              options=options, currency=req.currency)
            except BaseException:
                if created:
                    store.delete_dataset(uid, dataset_id)
                raise
            payload = _summary_payload(result) | {"backup_created": backup, "imported": not result.clean.empty}
            if result.clean.empty:
                if created:
                    store.delete_dataset(uid, dataset_id)
                return _json(payload | {"detail": "No valid rows; nothing was imported"}, status=422)
            store.dataset_loaded(uid, dataset_id, filename, int(result.summary["clean_rows"]))
            if req.name and not created:
                store.rename_dataset(uid, dataset_id, req.name)
        _drop_upload(request, req.upload_id)
        return _json(payload | {"dataset_id": dataset_id})

    @me.post("/dataset/demo")
    def dataset_demo(request: Request, req: AccountDemoRequest) -> Response:
        store: AccountStore = request.app.state.accounts
        uid = request.state.user["id"]
        with _user_lock(request, uid):
            try:
                dataset_id = store.create_dataset(uid, req.name or "Sample shop (synthetic)", "Synthetic demo data")
            except ValueError as exc:
                raise HTTPException(409, str(exc)) from None
            except LookupError:  # the account was deleted meanwhile
                raise HTTPException(401, "Not signed in") from None
            try:
                with session(store.dataset_path(uid, dataset_id)) as conn:
                    result = load_demo_dataset(conn, seed=req.seed, n_customers=req.n_customers)
            except BaseException:
                store.delete_dataset(uid, dataset_id)
                raise
            store.dataset_loaded(uid, dataset_id, "Synthetic demo data", int(result.summary["clean_rows"]))
        return _json(_summary_payload(result) | {"backup_created": False, "dataset_id": dataset_id})

    app.include_router(me)


def _backup_dataset(store: AccountStore, user_id: str, dataset_id: str) -> bool:
    try:
        return store.backup_dataset(user_id, dataset_id) is not None
    except BackupError as exc:
        log.error("Dataset backup failed: %s", exc)
        raise HTTPException(503, "Could not create a verified backup; the dataset was not changed") from None
