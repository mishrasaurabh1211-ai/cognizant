"""M1 Phase 2 HTTP contracts for the Cognizant web runtime."""
import asyncio
from contextlib import asynccontextmanager, suppress
import json
import logging
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from .auth import Principal, assert_owner, principal, reviewer
from .config import ROOT, Settings
from .contracts import ProfileOutput, ProfileWrite, StrictConsent, StrictPreferences, VerificationDecision
from .database import Database
from .matching import MatchingService
from .monitoring import MonitoringService, fetch_source
from .profiles import DomainError, ProfileRepository

logger = logging.getLogger(__name__)


def create_app(settings=None, *, fetcher=fetch_source, enricher=None, evaluator=None):
    settings = settings or Settings.from_env()
    catalog = json.loads((ROOT / "data/field_labels.json").read_text(encoding="utf-8"))["fields"]
    db = Database(settings)
    profiles = ProfileRepository(db, settings, set(catalog))
    monitor = MonitoringService(db, settings, catalog, fetcher=fetcher, enricher=enricher)
    matching = MatchingService(db, settings, profiles, evaluator=evaluator)

    async def scheduled_monitor(stop):
        # One scheduler per deployment; run one Uvicorn worker when enabled.
        while not stop.is_set():
            try:
                await run_in_threadpool(monitor.run_once)
            except Exception:
                logger.warning("Scheduled monitoring skipped or failed; no updates promoted.")
            try:
                await asyncio.wait_for(stop.wait(), timeout=settings.monitoring_interval_seconds)
            except TimeoutError:
                pass

    @asynccontextmanager
    async def lifespan(app):
        await run_in_threadpool(db.initialize)
        await run_in_threadpool(monitor.initialize)
        stop = asyncio.Event()
        task = asyncio.create_task(scheduled_monitor(stop)) if settings.monitoring_enabled else None
        try:
            yield
        finally:
            stop.set()
            if task is not None:
                with suppress(asyncio.CancelledError):
                    await task

    app = FastAPI(title="Haq Mera AI — M1 Phase 2", version="0.2.0", lifespan=lifespan)
    app.state.settings = settings
    app.state.db, app.state.monitor = db, monitor
    if settings.cors_origins:
        app.add_middleware(CORSMiddleware, allow_origins=list(settings.cors_origins),
                           allow_methods=["GET", "POST", "PUT", "DELETE"],
                           allow_headers=["Authorization", "Content-Type"])

    @app.middleware("http")
    async def private_cache_control(request, call_next):
        response = await call_next(request)
        if request.url.path.startswith(("/api/profiles", "/api/matching", "/api/monitoring")):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(DomainError)
    async def domain_error(request: Request, exc: DomainError):
        return JSONResponse(status_code=exc.status, content={"detail": exc.message, "code": exc.code})

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError):
        # Never echo rejected personal data or secrets in a validation response.
        return JSONResponse(status_code=422, content={"detail": [
            {"loc": e["loc"], "msg": e["msg"], "type": e["type"]} for e in exc.errors()]})

    @app.get("/health")
    def health():
        return {"status": "ok"}

    @app.get("/ready")
    def ready():
        try:
            with db.transaction() as s:
                s.one("SELECT 1 AS ok")
        except Exception:
            raise HTTPException(503, "Database unavailable.")
        return {"status": "ready", "monitoring_enrichment_available": monitor.enricher is not None}

    @app.post("/api/profiles", response_model=ProfileOutput, status_code=201)
    def create_profile(payload: ProfileWrite, actor: Principal = Depends(principal)):
        return profiles.create(actor.user_id, payload)

    @app.get("/api/profiles/{user_id}", response_model=ProfileOutput)
    def get_profile(user_id: UUID, actor: Principal = Depends(principal)):
        assert_owner(actor, user_id)
        return profiles.retrieve(user_id)

    @app.put("/api/profiles/{user_id}", response_model=ProfileOutput)
    def update_profile(user_id: UUID, payload: ProfileWrite, actor: Principal = Depends(principal)):
        assert_owner(actor, user_id)
        return profiles.update(user_id, payload)

    @app.delete("/api/profiles/{user_id}", status_code=204)
    def delete_profile(user_id: UUID, actor: Principal = Depends(principal)):
        assert_owner(actor, user_id)
        profiles.delete(user_id)
        return Response(status_code=204)

    @app.post("/api/profiles/{user_id}/consent")
    def consent(user_id: UUID, payload: StrictConsent, actor: Principal = Depends(principal)):
        assert_owner(actor, user_id)
        return profiles.record_consent(user_id, payload)

    @app.get("/api/profiles/{user_id}/preferences")
    def get_preferences(user_id: UUID, actor: Principal = Depends(principal)):
        assert_owner(actor, user_id)
        return profiles.get_preferences(user_id)

    @app.put("/api/profiles/{user_id}/preferences")
    def set_preferences(user_id: UUID, payload: StrictPreferences, actor: Principal = Depends(principal)):
        assert_owner(actor, user_id)
        return profiles.set_preferences(user_id, payload)

    @app.get("/api/monitoring/status")
    def monitoring_status():
        return monitor.status()

    @app.get("/api/monitoring/updates")
    def monitoring_updates(request: Request, verified_only: bool = True, scheme_id: str | None = None):
        if not verified_only:
            reviewer(request)
        return {"updates": monitor.updates(verified_only, scheme_id)}

    @app.get("/api/schemes/history/{scheme_id}")
    def history(scheme_id: str):
        return {"scheme_id": scheme_id, "history": monitor.updates(True, scheme_id)}

    @app.get("/api/matching/results")
    def matching_results(user_id: UUID | None = None, actor: Principal = Depends(principal)):
        uid = user_id or actor.user_id
        assert_owner(actor, uid)
        return {"results": matching.refresh(uid)}

    @app.post("/api/monitoring/run")
    def run_monitoring(actor: Principal = Depends(reviewer)):
        return monitor.run_once()

    @app.post("/api/monitoring/updates/{scheme_id}/{version}/verify")
    def verify_update(scheme_id: str, version: int, decision: VerificationDecision, actor: Principal = Depends(reviewer)):
        update = monitor.decide(scheme_id, version, decision, actor.user_id)
        result = {"update": update}
        if update["verification_status"] == "verified":
            result["matching"] = matching.refresh_all()
        return result

    return app
