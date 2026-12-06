from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx

from .httpclient import client_for, public_request

from .config import USER_AGENT, Settings
from .utils import host_of

IMAGE_RE = re.compile(r"!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+\"[^\"]*\")?\s*\)")
EXT_BY_TYPE = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/svg+xml": ".svg",
    "image/avif": ".avif",
}


@dataclass
class ImageResult:
    markdown: str
    saved: int = 0
    failed: list[str] = field(default_factory=list)
    bytes: int = 0


def _is_probably_icon(url: str) -> bool:
    low = url.lower()
    return any(
        token in low
        for token in ("emoji", "favicon", "icon/", "logo", "avatar", "qrcode", "qr_code")
    )


def _extension(url: str, content_type: str) -> str:
    ctype = (content_type or "").split(";")[0].strip().lower()
    if ctype in EXT_BY_TYPE:
        return EXT_BY_TYPE[ctype]
    suffix = Path(urlsplit(url).path).suffix.lower()
    if suffix in {".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".avif"}:
        return ".jpg" if suffix == ".jpeg" else suffix
    return ".jpg"


def _download(
    url: str,
    dest: Path,
    settings: Settings,
    referer: str,
) -> tuple[bool, int, str]:
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "image/avif,image/webp,image/png,image/*,*/*;q=0.8",
        "Referer": referer,
    }
    try:
        with client_for(
            url,
            follow_redirects=True,
            event_hooks={"request": [public_request]},
            timeout=httpx.Timeout(20.0, connect=8.0),
            headers=headers,
        ) as client:
            with client.stream("GET", url) as response:
                if response.status_code >= 400:
                    return False, 0, f"HTTP {response.status_code}"
                ctype = response.headers.get("content-type", "")
                if ctype and not ctype.startswith("image/"):
                    return False, 0, f"not an image: {ctype.split(';')[0]}"
                dest = dest.with_suffix(_extension(url, ctype))
                total = 0
                tmp = dest.with_suffix(dest.suffix + ".part")
                with tmp.open("wb") as handle:
                    for chunk in response.iter_bytes():
                        total += len(chunk)
                        if total > settings.max_image_bytes:
                            tmp.unlink(missing_ok=True)
                            return False, 0, "image too large"
                        handle.write(chunk)
                tmp.replace(dest)
                return True, total, dest.name
    except Exception as exc:  # noqa: BLE001
        return False, 0, f"{type(exc).__name__}: {exc}"


def localize_images(
    markdown: str,
    base_url: str,
    assets_dir: Path,
    rel_prefix: str,
    settings: Settings,
    referer: str,
) -> ImageResult:
    assets_dir.mkdir(parents=True, exist_ok=True)
    mapping: dict[str, str] = {}
    saved = 0
    total_bytes = 0
    failed: list[str] = []
    counter = 0
    deadline = time.monotonic() + settings.image_deadline_seconds

    def replace(match: re.Match[str]) -> str:
        nonlocal saved, total_bytes, counter
        alt, raw_url = match.group(1), match.group(2)
        url = urljoin(base_url, raw_url.strip())
        if url.startswith("data:"):
            return ""
        if url in mapping:
            return f"![{alt}]({mapping[url]})"
        if _is_probably_icon(url) or saved >= settings.max_images:
            return match.group(0)
        if time.monotonic() > deadline:
            failed.append("image deadline reached")
            return match.group(0)
        if total_bytes >= settings.max_total_image_bytes:
            failed.append("total image budget reached")
            return match.group(0)
        counter += 1
        candidate = assets_dir / f"{counter:03d}"
        ok, size, name_or_error = _download(url, candidate, settings, referer)
        if not ok:
            failed.append(f"{url} ({name_or_error})")
            return match.group(0)
        local = f"{rel_prefix.rstrip('/')}/{name_or_error}"
        mapping[url] = local
        saved += 1
        total_bytes += size
        return f"![{alt}]({local})"

    new_markdown = IMAGE_RE.sub(replace, markdown)
    return ImageResult(new_markdown, saved=saved, failed=failed, bytes=total_bytes)


def find_images(markdown: str) -> list[str]:
    return [urljoin("", m.group(2)) for m in IMAGE_RE.finditer(markdown)]
