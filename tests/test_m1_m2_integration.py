"""Cross-runtime HTTP contract test: real M1, M2 and M3 code, synthetic data only."""
from getpass import getpass
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import quote
from uuid import uuid4

from cryptography.fernet import Fernet
import httpx
import uvicorn

from backend.auth import issue_development_token
from backend.config import ROOT, Settings
from backend.main import create_app

FIXTURE_NOTICE = (
    "Synthetic test notice only. Eligible applicants must be aged 18 or older. "
    "Benefit: INR 100 per month. Income certificate required. Deadline: 2030-01-01."
)


class M1M2IntegrationTests(unittest.TestCase):
    def test_real_scheduler_and_runtime_over_http(self):
        self._run_contract()

    @unittest.skipUnless(os.getenv("M1_TEST_POSTGRES_DB"), "Optional dedicated PostgreSQL test database not configured.")
    def test_real_scheduler_and_runtime_over_http_postgresql(self):
        # This test cannot target the normal application database. The caller
        # creates a brand-new, locally owned database with this exact name prefix.
        import psycopg

        dbname = os.environ["M1_TEST_POSTGRES_DB"]
        self.assertIsNotNone(re.fullmatch(r"cognizant_m1_e2e_[0-9]{8}_[0-9]{6}", dbname),
                             "Use a new cognizant_m1_e2e_YYYYMMDD_HHMMSS database.")
        password = getpass("Password for local cognizant_m1 PostgreSQL role: ")
        url = ("postgresql://cognizant_m1:" + quote(password, safe="")
               + "@127.0.0.1:5432/" + dbname)
        # Do not print the password, URL, or pass either through argv or the
        # environment to the runtime/evaluator subprocesses.
        with psycopg.connect(url, connect_timeout=5) as conn:
            current_db, current_user = conn.execute("SELECT current_database(), current_user").fetchone()
            self.assertEqual(current_db, dbname)
            self.assertEqual(current_user, "cognizant_m1")
            self.assertEqual(conn.execute("""
                SELECT COUNT(*) FROM information_schema.tables
                WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
                  AND table_schema NOT LIKE 'pg_toast%'
            """).fetchone()[0], 0, "Refusing to test against a nonempty database.")
        self._run_contract(postgres_url=url)
        print("PASS: Real PostgreSQL storage, consent and monitoring/matching contracts")

    def _run_contract(self, postgres_url=None):
        # Intentionally fail, rather than skip, if PR #5 has not been integrated.
        from services.monitoring_agent import enrich_staged_update

        node = shutil.which("node")
        self.assertIsNotNone(node, "Node.js must be installed for M2/M3 integration.")
        with tempfile.TemporaryDirectory(prefix="haq-mera-integration-") as tmp:
            settings = Settings(
                database_url=postgres_url or f"sqlite:///{Path(tmp) / 'integration.db'}",
                auto_migrate=postgres_url is not None,
                jwt_secret=secrets.token_urlsafe(48),
                encryption_key=Fernet.generate_key().decode(),
                node_binary=node,
                cors_origins=("http://localhost:5173",),
                monitoring_enabled=True,
                monitoring_interval_seconds=3600,
            )
            uid, other, admin = uuid4(), uuid4(), uuid4()
            # The ONLY monitoring dependency substituted is fetching government pages.
            # No real government URLs are requested and no external LLM is invoked.
            app = create_app(settings, fetcher=lambda _url: FIXTURE_NOTICE)
            self.assertIs(app.state.monitor.enricher, enrich_staged_update)
            self.assertEqual(app.state.db.pg, postgres_url is not None)

            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.bind(("127.0.0.1", 0))
                sock.listen(128)
                url = f"http://127.0.0.1:{sock.getsockname()[1]}"
                server = uvicorn.Server(uvicorn.Config(
                    app, log_level="warning", access_log=False, lifespan="on",
                ))
                thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
                thread.start()
                try:
                    # Readiness alone is insufficient: wait for the *actual scheduled*
                    # run to populate the database through real M2 enrichment.
                    deadline = time.monotonic() + 20
                    with httpx.Client(base_url=url, trust_env=False, timeout=2) as client:
                        while time.monotonic() < deadline:
                            try:
                                ready = client.get("/ready").json()
                                status = client.get("/api/monitoring/status").json()
                                if (ready.get("monitoring_enrichment_available") is True
                                        and status.get("pending_updates") == 10
                                        and status.get("running") is False):
                                    break
                            except (httpx.HTTPError, ValueError):
                                pass
                            time.sleep(0.05)
                        else:
                            self.fail("Scheduler did not stage the ten synthetic notices in time.")

                        cors = client.options("/api/profiles", headers={
                            "Origin": "http://localhost:5173",
                            "Access-Control-Request-Method": "POST",
                            "Access-Control-Request-Headers": "authorization,content-type",
                        })
                        self.assertEqual(cors.status_code, 200)
                        self.assertEqual(cors.headers.get("access-control-allow-origin"), "http://localhost:5173")
                        blocked = client.options("/api/profiles", headers={
                            "Origin": "https://untrusted.example.invalid",
                            "Access-Control-Request-Method": "POST",
                        })
                        self.assertNotIn("access-control-allow-origin", blocked.headers)

                    # Keep ephemeral test JWTs off the command line and out of logs.
                    config = {
                        "baseUrl": url, "userId": str(uid), "otherId": str(other),
                        "token": issue_development_token(settings, uid),
                        "otherToken": issue_development_token(settings, other),
                        "reviewerToken": issue_development_token(settings, admin, "reviewer"),
                        "reviewerId": str(admin),
                    }
                    result = subprocess.run(
                        [node, str(ROOT / "tests/m1_m2_http_contract.mjs")],
                        cwd=ROOT, input=json.dumps(config), capture_output=True,
                        text=True, encoding="utf-8", timeout=90,
                    )
                    self.assertEqual(result.returncode, 0, result.stdout + "\n" + result.stderr)
                    print(result.stdout.strip())
                    with app.state.db.transaction() as db:
                        self.assertEqual(db.one("SELECT COUNT(*) AS n FROM users")["n"], 0)
                        self.assertEqual(db.one("SELECT COUNT(*) AS n FROM user_profiles")["n"], 0)
                        self.assertEqual(db.one("SELECT COUNT(*) AS n FROM matching_results")["n"], 0)
                        self.assertEqual(db.one("SELECT COUNT(*) AS n FROM staged_scheme_updates WHERE verification_status='verified'")["n"], 1)
                finally:
                    server.should_exit = True
                    thread.join(timeout=15)
                    self.assertFalse(thread.is_alive(), "Integration server did not stop cleanly.")


if __name__ == "__main__":
    unittest.main()
