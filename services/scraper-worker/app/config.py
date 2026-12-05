"""Application configuration loaded from environment variables."""

from __future__ import annotations

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    """All configuration is read from env vars (or .env file)."""

    # ── Database (psycopg2 — sync driver for Celery workers) ─────────────────
    DATABASE_URL: str = "postgresql+psycopg2://parceliq:devpassword@localhost:5432/parceliq"

    # ── Redis ─────────────────────────────────────────────────────────────────
    REDIS_URL: str = "redis://localhost:6379/0"

    # ── MinIO ─────────────────────────────────────────────────────────────────
    MINIO_ENDPOINT: str = "localhost:9000"
    MINIO_ACCESS_KEY: str = "minioadmin"
    MINIO_SECRET_KEY: str = "minioadmin"
    MINIO_USE_SSL: bool = False

    # ── Residential Proxy ─────────────────────────────────────────────────────
    PROXY_URL: str = ""
    PROXY_USERNAME: str = ""
    PROXY_PASSWORD: str = ""

    # ── Worker Config ─────────────────────────────────────────────────────────
    WORKER_CONCURRENCY: int = 1
    # Process-local psycopg2 pool size. One connection per task is held for the
    # whole task, so this is the maximum number of concurrent task bodies that
    # can hold a DB connection in a single worker process.
    DB_POOL_MAX_CONN: int = Field(default=5, ge=1)
    # Legacy single-bucket ceiling. Still used as the fallback for any host that
    # is not listed in SCRAPER_HOST_RPM.
    SCRAPER_MAX_RPM: int = 20
    # Per-host outbound ceiling, as a JSON object of host → requests/minute.
    # Every host defaults to the existing 20 RPM. The throughput win comes from
    # de-serialising hosts, not from raising the rate: any value above 20 RPM is
    # a scraping-politeness decision owned by docs/07-legal-compliance.md and
    # needs a recorded sign-off, not a config default.
    SCRAPER_HOST_RPM: dict[str, int] = Field(default_factory=lambda: {"default": 20})
    # NBN Co's unofficial places API is no longer a usable data source. The
    # adapter stays registered (see app/adapters/registry.py) but is skipped
    # unless this is explicitly enabled. Read at task time, so a change needs a
    # worker restart to take effect.
    ENABLE_NBN_ADAPTER: bool = False
    VICPLAN_CACHE_TTL_HOURS: int = 168

    # ── App ───────────────────────────────────────────────────────────────────
    # Default to development for native/local runs. Production manifests set
    # ENVIRONMENT=production explicitly.
    ENVIRONMENT: str = "development"
    LOG_LEVEL: str = "DEBUG"

    @property
    def psycopg2_dsn(self) -> str:
        """Return a plain postgresql:// DSN suitable for psycopg2."""
        return self.DATABASE_URL.replace("postgresql+psycopg2://", "postgresql://")

    @model_validator(mode="after")
    def _reject_insecure_defaults_in_production(self) -> "Settings":
        """Refuse to boot in production with known development defaults."""
        if self.ENVIRONMENT != "production":
            return self
        problems: list[str] = []
        if "devpassword" in self.DATABASE_URL:
            problems.append("DATABASE_URL still uses the dev password")
        if problems:
            raise ValueError(
                "Insecure production configuration: " + "; ".join(problems)
            )
        return self

    model_config = {"env_file": ".env", "extra": "ignore"}


settings = Settings()
