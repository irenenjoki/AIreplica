import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class ProfileStore:
    def __init__(self, path: Path):
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        with self._connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                PRAGMA foreign_keys=ON;
                CREATE TABLE IF NOT EXISTS consents (
                    id TEXT PRIMARY KEY,
                    subject_reference TEXT NOT NULL,
                    purpose TEXT NOT NULL,
                    notice_version TEXT NOT NULL,
                    consented_at TEXT NOT NULL,
                    withdrawn_at TEXT
                );
                CREATE TABLE IF NOT EXISTS profiles (
                    id TEXT PRIMARY KEY,
                    subject_reference TEXT NOT NULL,
                    consent_id TEXT NOT NULL REFERENCES consents(id),
                    encrypted_template BLOB NOT NULL,
                    model_version TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_profiles_consent ON profiles(consent_id);
            """)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def record_consent(self, consent_id: str, subject_reference: str, purpose: str, notice_version: str) -> None:
        with self._lock, self._connect() as db:
            db.execute(
                "INSERT INTO consents(id, subject_reference, purpose, notice_version, consented_at) VALUES (?, ?, ?, ?, ?)",
                (consent_id, subject_reference, purpose, notice_version, utc_now()),
            )

    def active_consent(self, consent_id: str, subject_reference: str) -> bool:
        with self._lock, self._connect() as db:
            return db.execute(
                "SELECT 1 FROM consents WHERE id=? AND subject_reference=? AND withdrawn_at IS NULL",
                (consent_id, subject_reference),
            ).fetchone() is not None

    def add_profile(self, profile_id: str, subject_reference: str, consent_id: str, encrypted_template: bytes, model_version: str) -> None:
        with self._lock, self._connect() as db:
            db.execute(
                "INSERT INTO profiles(id, subject_reference, consent_id, encrypted_template, model_version, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (profile_id, subject_reference, consent_id, encrypted_template, model_version, utc_now()),
            )

    def profiles(self, profile_id: str | None = None) -> list[dict[str, Any]]:
        with self._lock, self._connect() as db:
            if profile_id:
                rows = db.execute("""
                    SELECT p.id, p.subject_reference, p.consent_id, p.encrypted_template, p.model_version
                    FROM profiles p JOIN consents c ON c.id=p.consent_id
                    WHERE p.id=? AND c.withdrawn_at IS NULL
                """, (profile_id,)).fetchall()
            else:
                rows = db.execute("""
                    SELECT p.id, p.subject_reference, p.consent_id, p.encrypted_template, p.model_version
                    FROM profiles p JOIN consents c ON c.id=p.consent_id
                    WHERE c.withdrawn_at IS NULL
                """).fetchall()
            return [dict(row) for row in rows]

    def withdraw_consent(self, consent_id: str) -> bool:
        with self._lock, self._connect() as db:
            result = db.execute("UPDATE consents SET withdrawn_at=? WHERE id=? AND withdrawn_at IS NULL", (utc_now(), consent_id))
            if result.rowcount:
                db.execute("DELETE FROM profiles WHERE consent_id=?", (consent_id,))
                return True
            return False
