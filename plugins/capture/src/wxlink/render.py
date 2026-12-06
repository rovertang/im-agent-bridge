from __future__ import annotations

import re
from dataclasses import dataclass, field

import yaml

from .extract import Article
from .summarize import SummaryResult
from .utils import word_count


@dataclass
class Note:
    title: str
    frontmatter: dict
    body: str
    tags: list[str] = field(default_factory=list)


def _strip_leading_title(markdown: str, title: str) -> str:
    lines = markdown.lstrip().splitlines()
    if lines and lines[0].startswith("# "):
        heading = lines[0][2:].strip()
        if heading == title or heading in title or title in heading:
            lines = lines[1:]
            while lines and not lines[0].strip():
                lines.pop(0)
    return "\n".join(lines).strip()


def _one_line(summary: str, limit: int = 300) -> str:
    parts = [re.sub(r"^[-*•]\s*", "", line).strip() for line in summary.splitlines()]
    text = "；".join(part for part in parts if part)
    return text[:limit]


def build_note(
    article: Article,
    summary: SummaryResult,
    saved_at: str,
    source_channel: str = "微信",
    note: str = "",
    pdf_rel: str = "",
    raw_clip: bool = False,
) -> Note:
    tags: list[str] = ["状态/待审核", f"来源/{source_channel}", "类型/长文"]
    for tag in summary.tags:
        if tag and tag not in tags:
            tags.append(tag)

    frontmatter = {
        "title": article.title,
        "source_url": article.url,
        "source_title": article.title,
        "source_author": article.author,
        "source_site": article.site,
        "published": article.published,
        "saved_at": saved_at,
        "lang": article.lang,
        "tags": tags,
        "summary": _one_line(summary.summary),
        "summary_source": summary.source,
        "word_count": word_count(article.text),
    }
    if raw_clip:
        for field in ("tags", "summary", "summary_source"):
            frontmatter.pop(field)
    if article.error:
        frontmatter["status"] = "stub"
        frontmatter["fetch_error"] = article.error
    if note:
        frontmatter["note"] = note
    if article.source_type == "pdf":
        frontmatter["source_type"] = "pdf"

    lines: list[str] = [f"# {article.title}", ""]
    meta_bits = []
    if article.author:
        meta_bits.append(article.author)
    if article.published:
        meta_bits.append(article.published)
    if article.site:
        meta_bits.append(article.site)
    if meta_bits:
        lines.append("> " + " · ".join(meta_bits))
    lines.append(f"> 原文：[{article.url}]({article.url})")
    lines.append(f"> 保存：{saved_at} · wxlink")
    if note:
        lines.append(f"> 备注：{note}")
    lines.append("")

    if article.error:
        lines.append("> 抓取说明：" + article.error)
        lines.append("")

    if summary.summary:
        lines.append("## AI 摘要")
        lines.append("")
        lines.append(summary.summary.strip())
        lines.append("")

    if pdf_rel:
        lines.append("## 原文件")
        lines.append("")
        lines.append(f"[PDF 原文件]({pdf_rel})")
        lines.append("")

    lines.append("## 原文")
    lines.append("")
    body_md = _strip_leading_title(article.markdown, article.title)
    lines.append(body_md or "_（正文为空）_")
    lines.append("")

    body = "\n".join(lines)
    return Note(title=article.title, frontmatter=frontmatter, body=body, tags=tags)


def render_markdown(note: Note) -> str:
    front = yaml.safe_dump(
        note.frontmatter,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
        width=1000,
    ).strip()
    return f"---\n{front}\n---\n\n{note.body.rstrip()}\n"
