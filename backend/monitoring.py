"""Stage source changes, require reviewer approval, and persist verified history."""
from dataclasses import asdict
from html.parser import HTMLParser
from io import BytesIO
import json
import math
from threading import Lock
from urllib.parse import urlsplit

import httpx

from services.monitor_schemes import MonitoredSource, StagedSchemeUpdate, detect_source_change, promote_verified_update

from .config import ROOT
from .profiles import DomainError, utc_now


def dump(value):
    return json.dumps(value, ensure_ascii=False, default=str, allow_nan=False)


class VisibleText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.hidden = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style", "noscript"}:
            self.hidden += 1

    def handle_endtag(self, tag):
        if tag in {"script", "style", "noscript"}:
            self.hidden = max(0, self.hidden - 1)

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def fetch_source(url):
    """Fetch only the URL chosen from the checked-in manifest; never follow redirects."""
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise ValueError("Invalid configured source URL")
    with httpx.stream("GET", url, timeout=15, follow_redirects=False,
                      headers={"User-Agent": "HaqMeraAI-Monitor/1.0"}) as response:
        response.raise_for_status()
        chunks = bytearray()
        for chunk in response.iter_bytes():
            chunks.extend(chunk)
            if len(chunks) > 5_000_000:
                raise ValueError("Source exceeds size limit")
        content_type = response.headers.get("content-type", "").lower()
        if "pdf" in content_type or chunks.startswith(b"%PDF"):
            from pypdf import PdfReader
            reader = PdfReader(BytesIO(chunks))
            if len(reader.pages) > 100:
                raise ValueError("PDF exceeds page limit")
            return "\n".join(page.extract_text() or "" for page in reader.pages)
        if "html" in content_type:
            parser = VisibleText()
            parser.feed(chunks.decode(response.encoding or "utf-8", errors="replace"))
            return " ".join(parser.parts)
        if "text/plain" in content_type:
            return chunks.decode(response.encoding or "utf-8", errors="replace")
        raise ValueError("Unsupported source type")


def optional_enricher():
    try:
        from services.monitoring_agent import enrich_staged_update
    except ModuleNotFoundError as exc:
        if exc.name != "services.monitoring_agent":
            raise
        return None
    return enrich_staged_update


PUBLIC_FIELDS = ("scheme_id", "source_url", "change_type", "version", "detected_at",
                 "verification_status", "verified_by", "last_verified", "localized_summary")


def public_update(update):
    return {k: update.get(k) for k in PUBLIC_FIELDS}


def validate_candidate(scheme, scheme_id, catalog):
    """Validate the reviewed rule tree and evidence references before activation."""
    def bad():
        raise DomainError(422, "invalid_scheme", "Supply a canonical scheme with valid rules and evidence references.")

    try:
        encoded = dump(scheme)
    except (TypeError, ValueError, RecursionError):
        bad()
    if not isinstance(scheme, dict) or scheme.get("id") != scheme_id or len(encoded) > 200_000:
        bad()
    sources = scheme.get("sources")
    if not isinstance(sources, list) or not sources or any(not isinstance(x, dict) or
            not isinstance(x.get("ref_id"), str) or not isinstance(x.get("url"), str) or
            urlsplit(x["url"]).scheme != "https" for x in sources):
        bad()
    refs = {x["ref_id"] for x in sources}
    seen = set()
    count = 0

    def visit(node, depth=0):
        nonlocal count
        count += 1
        if not isinstance(node, dict) or depth > 20 or count > 200:
            bad()
        groups = [key for key in ("all", "any") if key in node]
        if groups:
            if len(groups) != 1 or "field" in node:
                bad()
            children = node[groups[0]]
            if not isinstance(children, list) or not children:
                bad()
            for child in children:
                visit(child, depth + 1)
            return
        field, op, val = node.get("field"), node.get("op"), node.get("value")
        rid = node.get("id")
        if not isinstance(field, str) or field not in catalog or op not in ("eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in"):
            bad()
        evidence = node.get("evidence_ref")
        if not isinstance(rid, str) or not rid or rid in seen or not isinstance(evidence, str) or evidence not in refs:
            bad()
        seen.add(rid)
        kind = catalog[field]["value_type"]
        def valid(v):
            return ((kind == "number" and type(v) in (int, float) and math.isfinite(v)) or
                    (kind == "boolean" and type(v) is bool) or
                    (kind in ("enum", "string", "text") and isinstance(v, str) and bool(v.strip())))
        if op in ("in", "not_in"):
            if not isinstance(val, list) or not val or not all(valid(v) for v in val):
                bad()
        elif not valid(val) or (op in ("gt", "gte", "lt", "lte") and kind != "number"):
            bad()

    visit(scheme.get("eligibility"))
    return dict(scheme)


class MonitoringService:
    def __init__(self, db, settings, catalog, fetcher=fetch_source, enricher=None):
        self.db, self.settings, self.catalog = db, settings, catalog
        self.fetcher = fetcher
        self.enricher = enricher if enricher is not None else optional_enricher()
        self.lock = Lock()
        self.manifest = json.loads((ROOT / "data/schemes/source_audit_manifest.json").read_text(encoding="utf-8"))["schemes"]

    def initialize(self):
        with self.db.transaction() as s:
            for entry in self.manifest:
                central = entry["jurisdiction"] == "central"
                s.execute("INSERT INTO monitored_sources(scheme_id,source_url,department,level,state_applicability) "
                          "VALUES(?,?,?,?,?) ON CONFLICT(scheme_id) DO NOTHING",
                          (entry["scheme_id"], entry["official_source_url"], entry["name_en"],
                           "central" if central else "state", "all" if central else entry["jurisdiction"]))

    def run_once(self):
        if self.enricher is None:
            raise DomainError(503, "enrichment_unavailable", "M2 monitoring enrichment is not installed yet.")
        if not self.lock.acquire(blocking=False):
            raise DomainError(409, "monitoring_running", "A monitoring run is already in progress.")
        counts = {"checked": 0, "staged": 0, "unchanged": 0, "failed": 0}
        try:
            for entry in self.manifest:
                sid = entry["scheme_id"]
                try:
                    raw = self.fetcher(entry["official_source_url"])
                    if not isinstance(raw, str) or not raw.strip():
                        raise ValueError("Empty source")
                    with self.db.transaction() as s:
                        row = s.one("SELECT * FROM monitored_sources WHERE scheme_id=?" +
                                    (" FOR UPDATE" if s.pg else ""), (sid,))
                        if row["source_url"] != entry["official_source_url"]:
                            raise ValueError("Source URL changed; explicit migration required")
                        source = MonitoredSource(**{k: row[k] for k in MonitoredSource.__dataclass_fields__})
                        update = detect_source_change(source, raw)
                        if update:
                            update = self.enricher(update, raw)
                            if update.verification_status != "unverified" or update.verified_by or update.last_verified:
                                raise ValueError("Enrichment violated verification gate")
                            s.execute("INSERT INTO staged_scheme_updates(scheme_id,version,verification_status,update_json) VALUES(?,?,?,?)",
                                      (sid, update.version, "unverified", dump(asdict(update))))
                            s.execute("UPDATE monitored_sources SET last_hash=?,version=? WHERE scheme_id=?",
                                      (update.new_hash, update.version, sid))
                        s.execute("UPDATE monitored_sources SET last_checked_at=?,last_error=NULL WHERE scheme_id=?",
                                  (utc_now().isoformat(), sid))
                    counts["checked"] += 1
                    counts["staged" if update else "unchanged"] += 1
                except Exception:
                    with self.db.transaction() as s:
                        s.execute("UPDATE monitored_sources SET last_checked_at=?,last_error=? WHERE scheme_id=?",
                                  (utc_now().isoformat(), "source_or_enrichment_failed", sid))
                    counts["failed"] += 1
            return counts
        finally:
            self.lock.release()

    def status(self):
        with self.db.transaction() as s:
            sources = s.all("SELECT scheme_id,last_checked_at,last_error FROM monitored_sources ORDER BY scheme_id")
            verified = s.one("SELECT COUNT(*) AS count FROM staged_scheme_updates WHERE verification_status='verified'")["count"]
            pending = s.one("SELECT COUNT(*) AS count FROM staged_scheme_updates WHERE verification_status='unverified'")["count"]
        return {"enabled": self.settings.monitoring_enabled, "running": self.lock.locked(),
                "enrichment_available": self.enricher is not None, "interval_seconds": self.settings.monitoring_interval_seconds,
                "source_count": len(sources), "last_checked_at": max((x["last_checked_at"] or "" for x in sources), default="") or None,
                "verified_updates": verified, "pending_updates": pending,
                "failed_sources": sum(bool(x["last_error"]) for x in sources)}

    def updates(self, verified_only=True, scheme_id=None):
        where, params = [], []
        if verified_only:
            where.append("verification_status='verified'")
        if scheme_id:
            where.append("scheme_id=?")
            params.append(scheme_id)
        with self.db.transaction() as s:
            rows = s.all("SELECT update_json FROM staged_scheme_updates" + (" WHERE " + " AND ".join(where) if where else "") +
                         " ORDER BY scheme_id,version DESC", tuple(params))
        data = [json.loads(row["update_json"]) for row in rows]
        return [public_update(x) for x in data] if verified_only else data

    def decide(self, scheme_id, version, decision, verifier):
        with self.db.transaction() as s:
            # Serialize approval for this source, including competing version approvals.
            s.one("SELECT scheme_id FROM monitored_sources WHERE scheme_id=?" + (" FOR UPDATE" if s.pg else ""), (scheme_id,))
            row = s.one("SELECT * FROM staged_scheme_updates WHERE scheme_id=? AND version=?", (scheme_id, version))
            if not row:
                raise DomainError(404, "not_found", "Staged update not found.")
            if row["verification_status"] != "unverified":
                raise DomainError(409, "already_reviewed", "This version has already been reviewed.")
            update = StagedSchemeUpdate(**json.loads(row["update_json"]))
            approved = None
            if decision.decision == "verified":
                if s.one("SELECT version FROM staged_scheme_updates WHERE scheme_id=? AND verification_status='verified' AND version>?", (scheme_id, version)):
                    raise DomainError(409, "stale_version", "A newer version is already verified.")
                approved = validate_candidate(decision.scheme, scheme_id, self.catalog)
                if decision.localized_summary is None:
                    raise DomainError(422, "summary_required", "Supply reviewer-approved localized summaries.")
                update.localized_summary = decision.localized_summary
                promote_verified_update(update, str(verifier))
                approved.update(scheme_id=scheme_id, version=str(version), verification_status="verified",
                                source_url=update.source_url, last_verified=update.last_verified, verified_by=update.verified_by)
            else:
                update.verification_status = "rejected"
                update.verified_by = str(verifier)
            s.execute("UPDATE staged_scheme_updates SET verification_status=?,update_json=?,approved_scheme_json=? WHERE scheme_id=? AND version=?",
                      (update.verification_status, dump(asdict(update)), dump(approved) if approved else None, scheme_id, version))
            if approved:
                s.execute("DELETE FROM matching_results WHERE scheme_id=?", (scheme_id,))
        return public_update(asdict(update))

    @staticmethod
    def active(s):
        if s.pg:
            # Prevent an approval racing a match from leaving a stale match version.
            s.all("SELECT scheme_id FROM monitored_sources ORDER BY scheme_id FOR SHARE")
        return s.all("SELECT u.approved_scheme_json,u.update_json,u.version FROM staged_scheme_updates u "
                     "WHERE u.verification_status='verified' AND u.version=(SELECT MAX(v.version) "
                     "FROM staged_scheme_updates v WHERE v.scheme_id=u.scheme_id AND v.verification_status='verified')")
