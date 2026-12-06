from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_ARTICLES_DIR = Path.home() / "Capture" / "Clips"
DEFAULT_INDEX = Path.home() / ".local/share/wxlink/index.sqlite"
DEFAULT_API_BASE = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-4o-mini"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)


@dataclass
class Settings:
    articles_dir: Path = field(
        default_factory=lambda: Path(os.environ.get("WXLINK_ARTICLES_DIR", DEFAULT_ARTICLES_DIR))
    )
    index_path: Path = field(
        default_factory=lambda: Path(os.environ.get("WXLINK_INDEX", DEFAULT_INDEX))
    )
    api_base: str = field(
        default_factory=lambda: os.environ.get("WXLINK_API_BASE", DEFAULT_API_BASE)
    )
    model: str = field(default_factory=lambda: os.environ.get("WXLINK_MODEL", DEFAULT_MODEL))
    timeout: float = field(default_factory=lambda: float(os.environ.get("WXLINK_TIMEOUT", "30")))
    max_bytes: int = field(default_factory=lambda: int(os.environ.get("WXLINK_MAX_BYTES", 15 * 1024 * 1024)))
    max_image_bytes: int = 10 * 1024 * 1024
    max_images: int = field(default_factory=lambda: int(os.environ.get("WXLINK_MAX_IMAGES", 40)))
    max_total_image_bytes: int = 100 * 1024 * 1024
    image_deadline_seconds: float = 60.0
    max_summary_chars: int = 12000
    summary_enabled: bool = False
    layout: str = field(default_factory=lambda: os.environ.get("WXLINK_LAYOUT", "flat"))
    captured_at: str | None = None

    @property
    def assets_root(self) -> Path:
        return self.articles_dir / "assets"

    def ensure_dirs(self) -> None:
        self.articles_dir.mkdir(parents=True, exist_ok=True)
        if self.layout == "flat":
            self.assets_root.mkdir(parents=True, exist_ok=True)
        self.index_path.parent.mkdir(parents=True, exist_ok=True)
