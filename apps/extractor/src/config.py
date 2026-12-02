from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../../.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Redis / Valkey
    REDIS_URL: str = "redis://localhost:6379"

    # Database
    DATABASE_URL: str = "postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync"

    # MinIO Storage
    MINIO_ENDPOINT: str = "localhost"
    MINIO_PORT: int = 9000
    MINIO_ACCESS_KEY: str = "whimsync"
    MINIO_SECRET_KEY: str = "whimsync_dev_pass"
    MINIO_BUCKET: str = "whimsync-cold"
    MINIO_USE_SSL: bool = False
    MINIO_REGION: str = "us-east-1"

    @property
    def minio_url(self) -> str:
        if self.MINIO_ENDPOINT.startswith("http://") or self.MINIO_ENDPOINT.startswith("https://"):
            return self.MINIO_ENDPOINT
        scheme = "https" if self.MINIO_USE_SSL else "http"
        return f"{scheme}://{self.MINIO_ENDPOINT}:{self.MINIO_PORT}"

    # Google Gemini VLM
    GEMINI_API_KEY: str | None = None
    GEMINI_MODEL: str = "gemini-3.5-flash"
    VLM_CONCURRENCY: int = 3
    # Max VLM requests started per minute across this process (0 = unlimited).
    # Free-tier Gemini keys are capped at ~15 RPM per model.
    VLM_RPM: float = 0
    VLM_DELAY_SECONDS: float = 0.5
    VLM_MAX_RETRIES: int = 3

    # Batched figure descriptions: crops per Gemini request, bounded by an
    # image-token budget. Gemini 3 bills images by media resolution, not size:
    # low 280, medium 560, high 1120, ultra_high 2240 tokens per image.
    VLM_BATCH_MAX_CROPS: int = 8
    VLM_BATCH_TOKEN_BUDGET: int = 9000
    # Media resolution per crop kind: photos read fine at medium; diagrams and
    # charts carry small text, so they get high.
    VLM_MEDIA_RESOLUTION_RASTER: str = "medium"
    VLM_MEDIA_RESOLUTION_VECTOR: str = "high"
    # Opt-in: send figure batches to the Gemini Batch API (50% cheaper, up to
    # 24h turnaround). The parse waits at most VLM_FIGURE_BATCH_WAIT_SECONDS,
    # then cancels and describes the rest interactively.
    VLM_FIGURE_BATCH_API: bool = False
    VLM_FIGURE_BATCH_WAIT_SECONDS: float = 600.0
    VLM_FIGURE_BATCH_POLL_SECONDS: float = 15.0

    # LlamaParse (REST API v2). Unset key = lane disabled, routed pages fall back
    # to full-page VLM.
    LLAMA_CLOUD_API_KEY: str | None = None
    LLAMAPARSE_BASE_URL: str = "https://api.cloud.llamaindex.ai"
    LLAMAPARSE_TIER: str = "cost_effective"
    LLAMAPARSE_VERSION: str = "latest"
    LLAMAPARSE_CONCURRENCY: int = 4  # stay under the plan's concurrent-job cap
    LLAMAPARSE_CHUNK_PAGES: int = 20  # routed pages per job
    LLAMAPARSE_MAX_RETRIES: int = 3  # per HTTP call, on 429 / 5xx / network errors
    LLAMAPARSE_POLL_SECONDS: float = 2.0
    LLAMAPARSE_JOB_TIMEOUT_SECONDS: float = 600.0
    LLAMAPARSE_COST_PER_PAGE: float = 0.0045  # USD, for usage logs only
    # Comma-separated "<tenant_id>" or "<tenant_id>/<namespace>" entries whose
    # documents must never be sent to LlamaParse.
    LLAMAPARSE_DISABLED_SCOPES: str = ""

    # Parse router v2: the Balanced tier uses the v2 router when true.
    PARSE_ROUTER_V2: bool = False
    # Per-document cost guards (0 = unlimited): pages past the cap that would go
    # to a paid text engine are extracted digitally instead, and crops past the
    # cap are not described. Both are flagged in the parse metadata.
    PARSE_MAX_PAID_PAGES: int = 0
    PARSE_MAX_CROPS: int = 0

    # Parse router v2: per-page text engine + visual crop jobs.
    # Text engine for pages whose only complexity is figures (embedded-images,
    # vector-graphic): "llamaparse" also fixes multi-column reading order around
    # figures, "pymupdf" is free.
    PARSE_FIGURE_TEXT_ENGINE: str = "llamaparse"
    # Optional JSON overrides of the reason policy, merged over the defaults, e.g.
    # {"vector-table": {"text_engine": "pymupdf", "visual": []}}.
    # text_engine: "none" | "pymupdf" | "llamaparse" | "figure"; visual: list of
    # "raster" / "vector".
    PARSE_ROUTE_POLICY: str | None = None

    # Figure crops sent to the VLM
    CROP_MIN_AREA_RATIO: float = 0.015  # drop crops smaller than this share of the page
    CROP_MIN_SIDE_PT: float = 50.0  # drop crops with either side shorter than this
    CROP_FURNITURE_PAGE_RATIO: float = 0.30  # an image on more pages than this is furniture
    CROP_FURNITURE_MIN_PAGES: int = 3  # ...but only once it appears on at least this many
    CROP_MAX_ASPECT: float = 10.0  # thinner than this (long:short) is a rule or divider
    CROP_PADDING_PT: float = 6.0
    CROP_DPI: int = 150
    CROP_MAX_EDGE_PX: int = 1536
    CROP_JPEG_QUALITY: int = 85
    CROP_MAX_BYTES: int = 1_000_000

    # Office Conversion
    LIBREOFFICE_PATH: str = "soffice"

    # Queue Names
    DOCUMENT_PARSING_QUEUE: str = "document-parsing"
    CHUNKING_QUEUE: str = "chunking"


settings = Settings()
