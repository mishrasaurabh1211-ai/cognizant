"""Small DB-API adapter for a durable local demo or the M3 PostgreSQL schema."""
from contextlib import contextmanager
from pathlib import Path
import sqlite3

from .config import ROOT, Settings


class Database:
    def __init__(self, settings: Settings):
        self.url = settings.database_url
        self.pg = not self.url.startswith("sqlite:///")
        self.auto_migrate = settings.auto_migrate
        if not self.pg:
            self.path = Path(self.url.removeprefix("sqlite:///")).expanduser().resolve()
            self.path.parent.mkdir(parents=True, exist_ok=True)

    def _connect(self):
        if self.pg:
            import psycopg
            from psycopg.rows import dict_row
            return psycopg.connect(self.url, row_factory=dict_row)
        conn = sqlite3.connect(self.path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    @contextmanager
    def transaction(self):
        conn = self._connect()
        try:
            if not self.pg:
                conn.execute("BEGIN IMMEDIATE")
            yield Session(conn, self.pg)
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    def initialize(self):
        if self.pg and not self.auto_migrate:
            # Run the reviewed SQL migrations separately in deployed environments.
            with self.transaction() as s:
                for name in ("users", "user_profiles", "consent_records", "notification_preferences",
                             "profile_audit_log", "monitored_sources", "staged_scheme_updates", "matching_results"):
                    s.execute(f"SELECT 1 FROM {name} LIMIT 1")
            return
        monitoring = (ROOT / "db/schema_monitoring.sql").read_text(encoding="utf-8")
        if self.pg:
            sql = (ROOT / "db/schema_profiles.sql").read_text(encoding="utf-8") + "\n" + monitoring
            with self.transaction() as s:
                # The migration files contain static SQL only, not request inputs.
                for statement in sql.split(";"):
                    if statement.strip():
                        s.execute(statement)
        else:
            conn = self._connect()
            try:
                conn.executescript((ROOT / "backend/schema_sqlite.sql").read_text(encoding="utf-8") + "\n" +
                                   monitoring.replace("user_id UUID", "user_id TEXT"))
                conn.commit()
            finally:
                conn.close()


class Session:
    def __init__(self, conn, pg: bool):
        self.conn = conn
        self.pg = pg

    def execute(self, sql, params=()):
        return self.conn.execute(sql.replace("?", "%s") if self.pg else sql, params)

    def one(self, sql, params=()):
        row = self.execute(sql, params).fetchone()
        return dict(row) if row is not None else None

    def all(self, sql, params=()):
        return [dict(row) for row in self.execute(sql, params).fetchall()]

    def lock_user(self, user_id):
        return self.one("SELECT user_id FROM users WHERE user_id=?" + (" FOR UPDATE" if self.pg else ""), (user_id,))
