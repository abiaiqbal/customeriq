"""Accounts database: users, sessions, one-time email tokens and dataset records.

Layout under the data root (a persistent disk in production, never the app checkout):

    accounts.db                                  this module's tables
    users/<user id>/datasets/<dataset id>.db     one CustomerIQ database per dataset
    users/<user id>/backups/                     verified backups taken before a dataset is replaced
    users/<user id>/uploads/                     pending import previews (expire after 30 minutes)

Each dataset is an ordinary CustomerIQ SQLite database, so the existing analytics run unchanged
against exactly one user's data. Paths are built only from server-generated hex ids, and every
dataset lookup is filtered by the owner's id. Only hashes of session ids and email tokens are stored.
Schema changes are numbered migrations (PRAGMA user_version), each applied in one transaction.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import re
import secrets
import shutil
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from src.database.backup import backup_database

log = logging.getLogger("customeriq.accounts")

MIGRATIONS = (
    """
    CREATE TABLE users (
        id                TEXT PRIMARY KEY,
        email             TEXT NOT NULL UNIQUE COLLATE NOCASE,
        name              TEXT NOT NULL DEFAULT '',
        password_hash     TEXT NOT NULL,
        email_verified_at REAL,
        active_dataset_id TEXT,
        created_at        REAL NOT NULL,
        updated_at        REAL NOT NULL
    );
    CREATE TABLE sessions (
        id_hash    TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf       TEXT NOT NULL,
        created_at REAL NOT NULL,
        expires_at REAL NOT NULL
    );
    CREATE INDEX ix_sessions_user ON sessions (user_id);
    CREATE TABLE tokens (
        token_hash TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose    TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
        expires_at REAL NOT NULL
    );
    CREATE INDEX ix_tokens_user ON tokens (user_id, purpose);
    CREATE TABLE datasets (
        id          TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        source_name TEXT NOT NULL DEFAULT '',
        rows        INTEGER NOT NULL DEFAULT 0,
        created_at  REAL NOT NULL,
        updated_at  REAL NOT NULL
    );
    CREATE INDEX ix_datasets_user ON datasets (user_id, updated_at);
    """,
)

SESSION_TTL_S = 7 * 24 * 3600
MAX_SESSIONS_PER_USER = 10
MAX_DATASETS_PER_USER = 10
BACKUPS_PER_DATASET = 3
_ID = re.compile(r"^[0-9a-f]{32}$")

# --------------------------------------------------------------------------- passwords
# scrypt (stdlib). N=2^15, r=8, p=3 is one of OWASP's listed scrypt settings; 32 MiB per hash.
_N, _R, _P = 2 ** 15, 8, 3
_HASHING = threading.BoundedSemaphore(2)  # bounds peak memory/CPU when many logins arrive at once


def _b64(b: bytes) -> str:
    return base64.b64encode(b).decode()


def _scrypt(password: str, salt: bytes, n: int, r: int, p: int) -> bytes:
    with _HASHING:
        return hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, maxmem=2 ** 27, dklen=32)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    return f"scrypt${_N}${_R}${_P}${_b64(salt)}${_b64(_scrypt(password, salt, _N, _R, _P))}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, digest = stored.split("$")
        if algo != "scrypt":
            return False
        actual = _scrypt(password, base64.b64decode(salt), int(n), int(r), int(p))
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(actual, base64.b64decode(digest))


_DUMMY_HASH = hash_password(secrets.token_urlsafe(16))


def burn_password_check(password: str) -> None:
    """Same work as a real check, for unknown emails, so timing does not reveal which accounts exist."""
    verify_password(password, _DUMMY_HASH)


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _remove_tree(folder: Path) -> bool:
    """True once ``folder`` is gone. Failures (e.g. a file another request still has open) are logged."""
    shutil.rmtree(folder, ignore_errors=True)
    if folder.exists():
        log.error("Could not remove all files of a deleted account yet: %s", folder.name)
        return False
    return True


# --------------------------------------------------------------------------- store
class AccountStore:
    def __init__(self, root: str | Path) -> None:
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.db_path = self.root / "accounts.db"
        self.migrate()
        self.purge_deleted_users()

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=10, isolation_level=None, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 10000")
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        with self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            conn.execute("COMMIT")

    def migrate(self) -> int:
        """Apply pending migrations, each atomically with its version bump. Returns the schema version."""
        with self._conn() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            if version > len(MIGRATIONS):
                raise RuntimeError("accounts.db is newer than this CustomerIQ version")
            for number, sql in enumerate(MIGRATIONS[version:], start=version + 1):
                try:
                    conn.executescript(f"BEGIN IMMEDIATE;\n{sql}\nPRAGMA user_version = {number};\nCOMMIT;")
                except sqlite3.Error:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise
            return conn.execute("PRAGMA user_version").fetchone()[0]

    # ----------------------------------------------------------------- paths
    def user_dir(self, user_id: str) -> Path:
        if not _ID.match(user_id):
            raise ValueError("invalid user id")
        return self.root / "users" / user_id

    def dataset_path(self, user_id: str, dataset_id: str) -> Path:
        if not _ID.match(dataset_id):
            raise ValueError("invalid dataset id")
        return self.user_dir(user_id) / "datasets" / f"{dataset_id}.db"

    # ----------------------------------------------------------------- users
    def register(self, email: str, name: str, password_hash: str) -> tuple[str, str]:
        """Returns (user id, status): 'created', 'replaced' (an unverified account's password and name are
        replaced, so whoever owns the inbox wins), or 'exists' (verified: nothing changes)."""
        now = time.time()
        with self._tx() as conn:
            row = conn.execute("SELECT id, email_verified_at FROM users WHERE email = ?", (email,)).fetchone()
            if row is None:
                uid = secrets.token_hex(16)
                conn.execute("INSERT INTO users (id, email, name, password_hash, created_at, updated_at) "
                             "VALUES (?, ?, ?, ?, ?, ?)", (uid, email, name, password_hash, now, now))
                return uid, "created"
            if row["email_verified_at"] is None:
                conn.execute("UPDATE users SET name = ?, password_hash = ?, updated_at = ? WHERE id = ?",
                             (name, password_hash, now, row["id"]))
                conn.execute("DELETE FROM sessions WHERE user_id = ?", (row["id"],))
                return row["id"], "replaced"
            return row["id"], "exists"

    def user_by_email(self, email: str) -> sqlite3.Row | None:
        with self._conn() as conn:
            return conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()

    def user(self, user_id: str) -> sqlite3.Row | None:
        with self._conn() as conn:
            return conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

    def mark_verified(self, user_id: str) -> None:
        with self._tx() as conn:
            conn.execute("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? "
                         "WHERE id = ?", (time.time(), time.time(), user_id))

    def set_name(self, user_id: str, name: str) -> None:
        with self._tx() as conn:
            conn.execute("UPDATE users SET name = ?, updated_at = ? WHERE id = ?", (name, time.time(), user_id))

    def set_password(self, user_id: str, password_hash: str, keep_session: str | None = None) -> None:
        """New password; every other session of the user ends."""
        with self._tx() as conn:
            conn.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                         (password_hash, time.time(), user_id))
            conn.execute("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?",
                         (user_id, _digest(keep_session) if keep_session else ""))
            conn.execute("DELETE FROM tokens WHERE user_id = ? AND purpose = 'reset'", (user_id,))

    def delete_user(self, user_id: str) -> bool:
        """Removes the account, its sessions, tokens, datasets, backups and pending uploads. The account ends
        at once; returns False if some of its files could not be removed yet (purge_deleted_users retries)."""
        folder = self.user_dir(user_id)
        marker = self.root / "deleted" / user_id  # recorded first, so even a crash mid-way is retried
        marker.parent.mkdir(exist_ok=True)
        marker.touch()
        with self._tx() as conn:
            conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        self.purge_deleted_users()  # this account's files, plus leftovers of earlier deletions
        return not folder.exists()

    def purge_deleted_users(self) -> int:
        """Remove the folders of deleted accounts. Runs at startup and on every account deletion. Only ids
        recorded under deleted/ are touched, so a lost or restored accounts.db never removes a live user's data.
        Markers are kept (ids are never reused), so a folder recreated by an in-flight request is caught later.
        Returns how many folders still could not be removed."""
        marks = self.root / "deleted"
        ids = [p.name for p in marks.iterdir() if _ID.match(p.name)] if marks.is_dir() else []
        with self._conn() as conn:
            gone = [i for i in ids if conn.execute("SELECT 1 FROM users WHERE id = ?", (i,)).fetchone() is None]
        return sum(not _remove_tree(self.user_dir(i)) for i in gone if self.user_dir(i).exists())

    # ----------------------------------------------------------------- email tokens
    def issue_token(self, user_id: str, purpose: str, ttl_s: int) -> str:
        """A fresh single-use token; any earlier one for the same purpose stops working."""
        raw = secrets.token_urlsafe(32)
        now = time.time()
        with self._tx() as conn:
            conn.execute("DELETE FROM tokens WHERE expires_at <= ?", (now,))
            conn.execute("DELETE FROM tokens WHERE user_id = ? AND purpose = ?", (user_id, purpose))
            conn.execute("INSERT INTO tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)",
                         (_digest(raw), user_id, purpose, now + ttl_s))
        return raw

    def consume_token(self, raw: str, purpose: str) -> str | None:
        """Use a token once; returns its user id, or None if unknown, expired or already used."""
        with self._tx() as conn:
            row = conn.execute("DELETE FROM tokens WHERE token_hash = ? AND purpose = ? RETURNING user_id, expires_at",
                               (_digest(raw), purpose)).fetchone()
        return row["user_id"] if row and row["expires_at"] > time.time() else None

    # ----------------------------------------------------------------- sessions
    def create_session(self, user_id: str, ttl_s: int = SESSION_TTL_S) -> tuple[str, str]:
        """Returns (session id, csrf token). Always a new id, so a planted cookie is never upgraded."""
        sid, csrf, now = secrets.token_urlsafe(32), secrets.token_urlsafe(32), time.time()
        with self._tx() as conn:
            conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
            conn.execute("DELETE FROM sessions WHERE id_hash IN (SELECT id_hash FROM sessions WHERE user_id = ? "
                         "ORDER BY created_at DESC LIMIT -1 OFFSET ?)", (user_id, MAX_SESSIONS_PER_USER - 1))
            conn.execute("INSERT INTO sessions (id_hash, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
                         (_digest(sid), user_id, csrf, now, now + ttl_s))
        return sid, csrf

    def session(self, sid: str | None) -> dict | None:
        """The signed-in user for a session id, with its CSRF token and active dataset (only if it is theirs)."""
        if not sid or len(sid) > 128:
            return None
        with self._conn() as conn:
            row = conn.execute(
                "SELECT u.id, u.email, u.name, u.email_verified_at, s.csrf, d.id AS dataset_id "
                "FROM sessions s JOIN users u ON u.id = s.user_id "
                "LEFT JOIN datasets d ON d.id = u.active_dataset_id AND d.user_id = u.id "
                "WHERE s.id_hash = ? AND s.expires_at > ?", (_digest(sid), time.time())).fetchone()
        return dict(row) if row else None

    def revoke_session(self, sid: str | None) -> None:
        if sid:
            with self._tx() as conn:
                conn.execute("DELETE FROM sessions WHERE id_hash = ?", (_digest(sid),))

    def revoke_other_sessions(self, user_id: str, keep: str) -> None:
        with self._tx() as conn:
            conn.execute("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?", (user_id, _digest(keep)))

    # ----------------------------------------------------------------- datasets
    _DATASET_COLS = "id, name, source_name, rows, created_at, updated_at"

    def datasets(self, user_id: str) -> list[dict]:
        with self._conn() as conn:
            return [dict(r) for r in conn.execute(
                f"SELECT {self._DATASET_COLS} FROM datasets WHERE user_id = ? ORDER BY updated_at DESC", (user_id,))]

    def dataset(self, user_id: str, dataset_id: str) -> dict | None:
        if not _ID.match(dataset_id):
            return None
        with self._conn() as conn:
            row = conn.execute(f"SELECT {self._DATASET_COLS} FROM datasets WHERE id = ? AND user_id = ?",
                               (dataset_id, user_id)).fetchone()
        return dict(row) if row else None

    def create_dataset(self, user_id: str, name: str, source_name: str) -> str:
        now = time.time()
        with self._tx() as conn:
            if conn.execute("SELECT 1 FROM users WHERE id = ?", (user_id,)).fetchone() is None:
                raise LookupError("account deleted")  # deleted while the request waited; the FK would also refuse it
            count = conn.execute("SELECT COUNT(*) FROM datasets WHERE user_id = ?", (user_id,)).fetchone()[0]
            if count >= MAX_DATASETS_PER_USER:
                raise ValueError(f"A workspace holds at most {MAX_DATASETS_PER_USER} datasets; delete one first")
            did = secrets.token_hex(16)
            conn.execute("INSERT INTO datasets (id, user_id, name, source_name, created_at, updated_at) "
                         "VALUES (?, ?, ?, ?, ?, ?)", (did, user_id, name, source_name, now, now))
        self.dataset_path(user_id, did).parent.mkdir(parents=True, exist_ok=True)
        return did

    def dataset_loaded(self, user_id: str, dataset_id: str, source_name: str, rows: int) -> None:
        """Record a finished import into the dataset and make it the active one."""
        with self._tx() as conn:
            conn.execute("UPDATE datasets SET source_name = ?, rows = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                         (source_name, rows, time.time(), dataset_id, user_id))
            conn.execute("UPDATE users SET active_dataset_id = ? WHERE id = ?", (dataset_id, user_id))

    def rename_dataset(self, user_id: str, dataset_id: str, name: str) -> bool:
        with self._tx() as conn:
            return conn.execute("UPDATE datasets SET name = ? WHERE id = ? AND user_id = ?",
                                (name, dataset_id, user_id)).rowcount == 1

    def select_dataset(self, user_id: str, dataset_id: str) -> bool:
        with self._tx() as conn:
            if conn.execute("SELECT 1 FROM datasets WHERE id = ? AND user_id = ?", (dataset_id, user_id)).fetchone() is None:
                return False
            conn.execute("UPDATE users SET active_dataset_id = ? WHERE id = ?", (dataset_id, user_id))
        return True

    def delete_dataset(self, user_id: str, dataset_id: str) -> bool:
        """Removes the record, its database file and its backups. The newest remaining dataset becomes active."""
        if not _ID.match(dataset_id):
            return False
        with self._tx() as conn:
            if conn.execute("DELETE FROM datasets WHERE id = ? AND user_id = ?", (dataset_id, user_id)).rowcount != 1:
                return False
            conn.execute("UPDATE users SET active_dataset_id = (SELECT id FROM datasets WHERE user_id = ? "
                         "ORDER BY updated_at DESC LIMIT 1) WHERE id = ? AND active_dataset_id = ?",
                         (user_id, user_id, dataset_id))
        path = self.dataset_path(user_id, dataset_id)
        files = [path, path.with_name(path.name + "-wal"), path.with_name(path.name + "-shm"),
                 *(self.user_dir(user_id) / "backups").glob(f"auto-{dataset_id}-*.db")]
        for p in files:
            try:
                p.unlink(missing_ok=True)
            except OSError:  # Windows: a reader still has it open. The record is gone, so nothing can reach it.
                log.warning("Could not remove %s yet", p.name)
        return True

    def backup_dataset(self, user_id: str, dataset_id: str) -> Path | None:
        """Verified copy of a dataset before it is replaced (see src/database/backup.py)."""
        return backup_database(self.dataset_path(user_id, dataset_id), self.user_dir(user_id) / "backups",
                               keep=BACKUPS_PER_DATASET)

    # ----------------------------------------------------------------- operations
    def backup_all(self, dest: str | Path) -> list[Path]:
        """Verified online copies of accounts.db and every dataset into ``dest`` (an operator backup)."""
        dest = Path(dest).resolve()
        if dest == self.root or self.root in dest.parents:
            raise ValueError("Write backups outside the data root")
        written = [backup_database(self.db_path, dest, keep=10_000)]
        for db in sorted((self.root / "users").glob("*/datasets/*.db")):
            written.append(backup_database(db, dest / "users" / db.parent.parent.name, keep=10_000))
        return [p for p in written if p]
