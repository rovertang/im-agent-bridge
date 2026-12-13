"""Save one canonical URL as an immutable clip with a sibling assets directory.

This is the non-AI article path used by the capture handler. The standalone
`wxlink save` CLI keeps its own optional summary support; capture never calls
it.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from .config import Settings
from .extract import extract_html, extract_pdf
from .fetch import fetch
from .images import localize_images
from .index import Index, IndexEntry
from .items import (
    ClipData,
    CapturePaths,
    atomic_write_text,
    capture_stem,
    link_id as make_link_id,
    render_clip,
    unique_path,
)
from .utils import canonicalize_url, host_of, word_count


@dataclass
class ClipResult:
    status: str  # saved | duplicate | failed
    url: str
    title: str = ""
    path: Path | None = None
    error: str = ""
    images: int = 0
    words: int = 0


def _failed(url: str, error: str, title: str = "") -> ClipResult:
    return ClipResult(status="failed", url=url, title=title, error=error)


def save_clip(
    url: str,
    settings: Settings,
    index: Index,
    paths: CapturePaths,
    *,
    event_at: datetime,
    captured_at: datetime,
    channel: str,
    profile: str,
    capture_id: str,
) -> ClipResult:
    try:
        canonical = canonicalize_url(url)
    except ValueError as exc:
        return _failed(url, str(exc))

    identity = make_link_id(canonical)
    existing = index.get(identity)
    if existing is not None and existing.status == "saved" and existing.path:
        existing_path = Path(existing.path)
        if existing_path.is_file():
            return ClipResult(
                status="duplicate",
                url=canonical,
                title=existing.title or "",
                path=existing_path,
                words=int(existing.words or 0),
                images=int(existing.images or 0),
            )

    fetched = fetch(canonical, settings)
    if not fetched.ok:
        return _failed(canonical, fetched.error or f"HTTP {fetched.status_code}")

    pdf_content: bytes | None = None
    if fetched.is_pdf and fetched.content is not None:
        article = extract_pdf(fetched.content, fetched.final_url)
        pdf_content = fetched.content
    else:
        article = extract_html(fetched.text or "", fetched.final_url)

    if article.error or len(article.text) < 40:
        return _failed(canonical, article.error or "正文为空或过短", article.title)

    title = article.title or host_of(canonical) or "链接"
    stem = capture_stem(event_at, title, identity[:8])
    target = paths.clips_dir / f"{event_at:%Y}" / f"{event_at:%m}" / f"{stem}.md"
    target = unique_path(target, f"link_id: {identity}")
    assets_dir = target.parent / f"{target.stem}.assets"
    assets_dir.mkdir(parents=True, exist_ok=True)

    localized = localize_images(
        article.markdown,
        article.url,
        assets_dir,
        assets_dir.name,
        settings,
        referer=article.url,
    )
    article.markdown = localized.markdown

    pdf_path = ""
    if pdf_content is not None:
        pdf_target = assets_dir / "original.pdf"
        atomic_copy_bytes(pdf_content, pdf_target)
        pdf_path = paths.relative(pdf_target)

    clip = ClipData(
        link_id=identity,
        capture_id=capture_id,
        title=title,
        source_url=canonical,
        date=event_at.isoformat(timespec="seconds"),
        captured_at=captured_at.isoformat(timespec="seconds"),
        channel=channel,
        profile=profile,
        author=article.author or "",
        site=article.site or "",
        published=article.published or "",
        markdown=article.markdown,
        word_count=word_count(article.text),
        source_type=article.source_type,
        pdf_path=pdf_path,
    )
    atomic_write_text(target, render_clip(paths, target, clip))
    index.upsert(
        IndexEntry(
            url_hash=identity,
            url=canonical,
            final_url=fetched.final_url,
            title=title,
            path=str(target),
            source=host_of(canonical),
            status="saved",
            saved_at=captured_at.isoformat(timespec="seconds"),
            words=clip.word_count,
            images=localized.saved,
        )
    )
    return ClipResult(
        status="saved",
        url=canonical,
        title=title,
        path=target,
        images=localized.saved,
        words=clip.word_count,
    )


def atomic_copy_bytes(data: bytes, target: Path) -> None:
    """Write in-memory bytes atomically with a same-directory temporary file."""
    import os
    import tempfile

    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".part")
    tmp_path = Path(temporary)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, target)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
