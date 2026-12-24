from dataclasses import dataclass, field
import os
from pathlib import Path

from cryptography.fernet import Fernet
from dotenv import load_dotenv


ROOT = Path(__file__).resolve().parents[1]


@dataclass(frozen=True)
class Settings:
    database_url: str
    jwt_secret: str = field(repr=False)
    encryption_key: str = field(repr=False)
    previous_encryption_keys: tuple[str, ...] = field(default=(), repr=False)
    jwt_issuer: str = "haq-mera-ai"
    jwt_audience: str = "haq-mera-api"
    cors_origins: tuple[str, ...] = ()
    monitoring_enabled: bool = False
    monitoring_interval_seconds: int = 3600
    node_binary: str = "node"
    auto_migrate: bool = False

    def __post_init__(self):
        if len(self.jwt_secret.encode()) < 32:
            raise ValueError("M1_JWT_SECRET must contain at least 32 bytes.")
        for key in (self.encryption_key, *self.previous_encryption_keys):
            Fernet(key.encode())
        if not self.database_url.startswith(("sqlite:///", "postgresql://", "postgres://")):
            raise ValueError("DATABASE_URL must be a SQLite or PostgreSQL URL.")
        if self.monitoring_interval_seconds < 60:
            raise ValueError("Monitoring interval must be at least 60 seconds.")
        if "*" in self.cors_origins:
            raise ValueError("Set explicit CORS origins; wildcard origins are not allowed.")

    @classmethod
    def from_env(cls):
        load_dotenv(ROOT / ".env")
        return cls(
            database_url=os.getenv("DATABASE_URL", f"sqlite:///{ROOT / '.runtime' / 'm1.db'}"),
            jwt_secret=os.environ["M1_JWT_SECRET"],
            encryption_key=os.environ["PROFILE_ENCRYPTION_KEY"],
            previous_encryption_keys=tuple(
                x.strip() for x in os.getenv("PROFILE_PREVIOUS_ENCRYPTION_KEYS", "").split(",") if x.strip()
            ),
            jwt_issuer=os.getenv("M1_JWT_ISSUER", "haq-mera-ai"),
            jwt_audience=os.getenv("M1_JWT_AUDIENCE", "haq-mera-api"),
            cors_origins=tuple(x.strip() for x in os.getenv("M1_CORS_ORIGINS", "").split(",") if x.strip()),
            monitoring_enabled=os.getenv("MONITORING_ENABLED", "false").lower() == "true",
            monitoring_interval_seconds=int(os.getenv("MONITORING_INTERVAL_SECONDS", "3600")),
            node_binary=os.getenv("NODE_BINARY", "node"),
            auto_migrate=os.getenv("M1_AUTO_MIGRATE", "false").lower() == "true",
        )
