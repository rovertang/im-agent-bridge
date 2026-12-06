from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from .config import Settings
from .extract import Article
from .images import localize_images
from .render import build_note, render_markdown
from .summarize import SummaryResult
from .utils import iso_now, sanitize_filename


@dataclass
class WriteResult:
    path: Path
    stem: str
    images: int
    image_bytes: int
    image_failures: list[str] = field(default_factory=list)
    saved_at: str = ""


def _unique_stem(articles_dir: Path, stem: str) -> str:
    candidate = stem
    index = 2
    while (articles_dir / f"{candidate}.md").exists():
        candidate = f"{stem}-{index}"
        index += 1
    return candidate


def write_article(
    article: Article,
    summary: SummaryResult,
    settings: Settings,
    note: str = "",
    pdf_content: bytes | None = None,
    source_channel: str = "微信",
    target_path: Path | None = None,
) -> WriteResult:
    settings.ensure_dirs()
    saved_at = settings.captured_at or iso_now()
    date = saved_at[:10]
    title = sanitize_filename(article.title or "未命名")
    if settings.layout == "bundle":
        moment = datetime.fromisoformat(saved_at)
        year_dir = settings.articles_dir / moment.strftime("%Y")
        stem = f"{moment:%m%d}-{title}"
        target = target_path
        if target is None:
            bundle = year_dir / stem
            suffix = 2
            while bundle.exists():
                bundle = year_dir / f"{stem}-{suffix}"
                suffix += 1
            target = bundle / "index.md"
        stem = target.parent.name
        assets_dir = target.parent / "assets"
        rel_prefix = "assets"
        assets_dir.mkdir(parents=True, exist_ok=True)
    else:
        stem = target_path.stem if target_path is not None else _unique_stem(
            settings.articles_dir, f"{date}_{title}"
        )
        assets_dir = settings.assets_root / stem
        rel_prefix = f"assets/{stem}"
        target = settings.articles_dir / f"{stem}.md"

    image_result = localize_images(
        article.markdown,
        article.url,
        assets_dir,
        rel_prefix,
        settings,
        referer=article.url,
    )
    article.markdown = image_result.markdown

    pdf_rel = ""
    if pdf_content is not None:
        assets_dir.mkdir(parents=True, exist_ok=True)
        pdf_name = "original.pdf"
        (assets_dir / pdf_name).write_bytes(pdf_content)
        pdf_rel = f"{rel_prefix}/{pdf_name}"

    built = build_note(
        article,
        summary,
        saved_at=saved_at,
        source_channel=source_channel,
        note=note,
        pdf_rel=pdf_rel,
        raw_clip=settings.layout == "bundle" and not settings.summary_enabled,
    )
    text = render_markdown(built)

    tmp = target.with_suffix(".md.part")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, target)

    return WriteResult(
        path=target,
        stem=stem,
        images=image_result.saved,
        image_bytes=image_result.bytes,
        image_failures=image_result.failed,
        saved_at=saved_at,
    )
