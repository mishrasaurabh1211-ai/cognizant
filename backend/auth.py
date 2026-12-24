from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from uuid import UUID

import jwt
from fastapi import HTTPException, Request

from .config import Settings


@dataclass(frozen=True)
class Principal:
    user_id: UUID
    role: str


def verify_token(token: str, settings: Settings) -> Principal:
    """Only signed, expiring tokens with the configured issuer/audience are accepted."""
    try:
        claims = jwt.decode(
            token,
            settings.jwt_secret,
            algorithms=["HS256"],
            audience=settings.jwt_audience,
            issuer=settings.jwt_issuer,
            options={"require": ["sub", "iat", "exp", "iss", "aud"]},
        )
        role = claims.get("role", "user")
        if role not in {"user", "reviewer"}:
            raise ValueError("Invalid role.")
        return Principal(UUID(claims["sub"]), role)
    except (jwt.PyJWTError, ValueError, TypeError, KeyError) as exc:
        raise HTTPException(401, "Invalid or expired bearer token.", headers={"WWW-Authenticate": "Bearer"}) from exc


def principal(request: Request) -> Principal:
    auth = request.headers.get("Authorization", "")
    scheme, _, token = auth.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise HTTPException(401, "Bearer authentication required.", headers={"WWW-Authenticate": "Bearer"})
    return verify_token(token.strip(), request.app.state.settings)


def reviewer(request: Request) -> Principal:
    actor = principal(request)
    if actor.role != "reviewer":
        raise HTTPException(403, "Reviewer role required.")
    return actor


def assert_owner(actor: Principal, user_id: UUID):
    if actor.user_id != user_id:
        raise HTTPException(403, "Profile belongs to another authenticated user.")


def issue_development_token(settings: Settings, user_id: UUID, role: str = "user", minutes: int = 60) -> str:
    """Operator-only demo token issuance; never expose this function as a public route."""
    if role not in {"user", "reviewer"} or not 1 <= minutes <= 1440:
        raise ValueError("Invalid role or token lifetime.")
    now = datetime.now(timezone.utc)
    return jwt.encode(
        {"sub": str(user_id), "role": role, "iss": settings.jwt_issuer,
         "aud": settings.jwt_audience, "iat": now, "exp": now + timedelta(minutes=minutes)},
        settings.jwt_secret, algorithm="HS256",
    )
