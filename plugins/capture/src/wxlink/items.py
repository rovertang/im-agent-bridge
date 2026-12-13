"""Per-message capture layout: paths, identities, Markdown rendering and atomic I/O.

The capture plugin owns a single, consumer-neutral file contract:

    <workspace>/capture/notes/YYYY/MM/<date-time>_<slug>_<id8>.md
    <workspace>/capture/notes/YYYY/MM/<stem>.assets/<n>-<name>
    <workspace>/capture/clips/YYYY/MM/<date-time>_<slug>_<id8>.md
    <workspace>/capture/clips/YYYY/MM/<stem>.assets/<n>-<name>

One inbound message becomes one note. One canonical URL becomes one clip.
Attachments live next to their note/clip; there is no daily aggregate and no
media tree. Nothing in this module calls a model or interprets content beyond
plain Markdown rendering.
"""
from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import tempfile
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

import yaml

SCHEMA = 1

_UNSAFE = re.compile(r'[\\/:*?"<>|()\[\]{}#%\x00-\x1f]')
_SPACES = re.compile(r"\s+")
_DASHES = re.compile(r"-{2,}")
_URL_LINE = re.compile(r"^https?://\S+$", re.IGNORECASE)

_KIND_LABEL = {
    "image": "图片",
    "audio": "语音",
    "video": "视频",
    "file": "文件",
    "unknown": "附件",
}


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def capture_id(channel: str, profile: str, scope: str, message_id: str) -> str:
    """Stable, stateless identity for one inbound message."""
    return sha256_text(json.dumps([channel, profile, scope, message_id], ensure_ascii=False))


def link_id(canonical_url: str) -> str:
    """Stable identity for one canonical URL."""
    return sha256_text(canonical_url)


def slugify(value: str, max_length: int = 32) -> str:
    text = _UNSAFE.sub(" ", value or "")
    text = _SPACES.sub("-", text.strip())
    text = _DASHES.sub("-", text).strip("-.")
    if len(text) > max_length:
        text = text[:max_length].rstrip("-.")
    return text


def safe_asset_name(value: str) -> str:
    """Attachment file name without spaces or Markdown-breaking characters."""
    raw = Path((value or "attachment").replace("\\", "/")).name
    stem = _UNSAFE.sub(" ", Path(raw).stem)
    stem = _SPACES.sub("-", stem.strip()).strip("-.")
    suffix = _UNSAFE.sub("", Path(raw).suffix)
    if not stem:
        stem = "attachment"
    if len(stem) > 80:
        stem = stem[:80].rstrip("-.")
    return (stem + suffix) if suffix else stem


def note_title(text: str, attachments: list[dict], moment: datetime) -> str:
    """Mechanical, human-readable title. Never semantic, never model-generated."""
    for line in (text or "").splitlines():
        cleaned = re.sub(r"^[#>*\-\s]+", "", line).strip()
        if not cleaned:
            continue
        if _URL_LINE.match(cleaned):
            return f"链接 {moment:%H:%M}"
        # Keep signed URLs out of human-facing titles and filenames.
        cleaned = re.sub(r"https?://\S+", "", cleaned, flags=re.IGNORECASE).strip()
        if cleaned:
            return re.sub(r"\s+", " ", cleaned)[:80].strip()
        return f"链接 {moment:%H:%M}"
    kinds = [str(item.get("kind") or "unknown").lower() for item in attachments]
    if kinds:
        first = "audio" if kinds[0] in {"voice", "audio"} else kinds[0]
        label = _KIND_LABEL.get(first, "附件")
        return f"{label} {moment:%H:%M}"
    return f"消息 {moment:%H:%M}"


def capture_stem(moment: datetime, title: str, short_id: str) -> str:
    slug = slugify(title)
    stamp = moment.strftime("%Y-%m-%dT%H-%M-%S")
    return f"{stamp}_{slug}_{short_id}" if slug else f"{stamp}_{short_id}"


@dataclass(frozen=True)
class CapturePaths:
    workspace: Path
    capture_dir: Path
    state_dir: Path
    index_path: Path
    receipts_dir: Path
    lock_path: Path

    @property
    def notes_dir(self) -> Path:
        return self.capture_dir / "notes"

    @property
    def clips_dir(self) -> Path:
        return self.capture_dir / "clips"

    def relative(self, path: Path) -> str:
        """Capture-root-relative POSIX path used in frontmatter and receipts."""
        return path.resolve().relative_to(self.capture_dir.resolve()).as_posix()

    def logical(self, path: Path) -> str:
        """Path shown in IM replies, e.g. /capture/notes/2026/12/... ."""
        return "/" + self.capture_dir.name + "/" + self.relative(path)

    def absolute(self, relative: str) -> Path:
        return self.capture_dir / relative


def resolve_paths(message: dict) -> CapturePaths:
    workspace_raw = message.get("workspace")
    if not isinstance(workspace_raw, str) or not workspace_raw.strip():
        raise ValueError("workspace is required")
    workspace = Path(workspace_raw).expanduser().resolve()
    config = message.get("config") or {}
    capture_raw = config.get("captureDir")
    if capture_raw:
        capture_dir = Path(str(capture_raw)).expanduser()
        if not capture_dir.is_absolute():
            capture_dir = workspace / capture_dir
        capture_dir = capture_dir.resolve()
    else:
        capture_dir = (workspace / "capture").resolve()

    profile_raw = message.get("profileDir")
    if isinstance(profile_raw, str) and profile_raw.strip():
        state_dir = (Path(profile_raw).expanduser().resolve() / "capture-state")
    else:
        state_dir = (Path.home() / ".local" / "state" / "wxlink").resolve()
    return CapturePaths(
        workspace=workspace,
        capture_dir=capture_dir,
        state_dir=state_dir,
        index_path=state_dir / "index.sqlite",
        receipts_dir=state_dir / "receipts",
        lock_path=state_dir / ".capture.lock",
    )


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    tmp_path = Path(temporary)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def atomic_copy(source: Path, target: Path) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".part")
    tmp_path = Path(temporary)
    total = 0
    try:
        with os.fdopen(fd, "wb") as out, source.open("rb") as inp:
            while True:
                chunk = inp.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                total += len(chunk)
            out.flush()
            os.fsync(out.fileno())
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, target)
        return total
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def guessed_mime(name: str, kind: str) -> str:
    mime, _ = mimetypes.guess_type(name)
    if mime:
        return mime
    return {
        "image": "image/*",
        "audio": "audio/*",
        "video": "video/*",
    }.get(kind, "application/octet-stream")


def relative_markdown_path(from_file: Path, target: Path) -> str:
    return os.path.relpath(target.resolve(), from_file.parent.resolve()).replace(os.sep, "/")


def markdown_link(label: str, target: str, image: bool = False) -> str:
    escaped = (label or "").replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
    return f"{'!' if image else ''}[{escaped}]({target})"


def _compact(value: Any) -> Any:
    if isinstance(value, dict):
        cleaned = {key: _compact(item) for key, item in value.items()}
        return {key: item for key, item in cleaned.items() if item is not None and item != ""}
    if isinstance(value, list):
        return [_compact(item) for item in value]
    return value


def _yaml_frontmatter(fields: dict[str, Any]) -> str:
    payload = _compact(fields)
    dumped = yaml.safe_dump(
        payload,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
        width=1000,
    ).strip()
    return f"---\n{dumped}\n---\n"


@dataclass
class NoteData:
    capture_id: str
    title: str
    date: str
    captured_at: str
    channel: str
    profile: str
    status: str
    text: str = ""
    quote: str = ""
    links: list[dict[str, Any]] = field(default_factory=list)
    attachments: list[dict[str, Any]] = field(default_factory=list)
    updated_at: str = ""


def _link_path(paths: CapturePaths, note_path: Path, item: dict[str, Any]) -> str:
    relative = item.get("path")
    if not relative:
        return ""
    return relative_markdown_path(note_path, paths.absolute(str(relative)))


def _link_body(paths: CapturePaths, note_path: Path, item: dict[str, Any]) -> str:
    status = str(item.get("status") or "")
    target = _link_path(paths, note_path, item)
    title = str(item.get("title") or item.get("url") or "链接")
    if status in {"saved", "duplicate"} and target:
        return f"- {markdown_link(title, target)}"
    if status == "skipped":
        return f"- 未抓取：{item.get('url', '')}（{item.get('error') or '超出链接数量'}）"
    if status == "pending":
        return f"- 处理中：{item.get('url', '')}"
    return f"- 抓取失败：{item.get('url', '')}（{item.get('error') or '未知错误'}）"


def _attachment_body(paths: CapturePaths, note_path: Path, item: dict[str, Any]) -> str:
    kind = str(item.get("kind") or "unknown")
    label = _KIND_LABEL.get(kind, "附件")
    name = str(item.get("name") or "attachment")
    relative = item.get("path")
    if not relative:
        return f"- {label}：{name}（{item.get('error') or '保存失败'}）"
    target = relative_markdown_path(note_path, paths.absolute(str(relative)))
    link = markdown_link(name, target, image=kind == "image")
    return f"- {label}：{link}"


def render_note(paths: CapturePaths, note_path: Path, note: NoteData) -> str:
    body_parts: list[str] = []
    if note.text.strip():
        # Keep the message body verbatim apart from trailing newlines. Leading
        # spaces and intentional line breaks are part of the capture.
        body_parts.append(note.text.rstrip("\n"))
    if note.quote.strip():
        quoted = "\n".join(f"> {line}" for line in note.quote.strip().splitlines())
        body_parts.append(quoted)
    if note.links:
        body_parts.append("## 链接")
        body_parts.extend(_link_body(paths, note_path, item) for item in note.links)
    if note.attachments:
        body_parts.append("## 附件")
        body_parts.extend(_attachment_body(paths, note_path, item) for item in note.attachments)

    frontmatter = {
        "schema": SCHEMA,
        "kind": "note",
        "capture_id": note.capture_id,
        "title": note.title,
        "date": note.date,
        "captured_at": note.captured_at,
        "channel": note.channel,
        "profile": note.profile,
        "status": note.status,
        "tags": ["capture/note", f"source/{note.channel}"],
    }
    if note.updated_at:
        frontmatter["updated_at"] = note.updated_at
    if note.links:
        frontmatter["links"] = note.links
    if note.attachments:
        frontmatter["attachments"] = note.attachments
    body = "\n\n".join(part for part in body_parts if part)
    return _yaml_frontmatter(frontmatter) + "\n" + body + "\n"


def _strip_leading_heading(markdown: str, title: str) -> str:
    lines = markdown.lstrip().splitlines()
    if lines and lines[0].startswith("# "):
        heading = lines[0][2:].strip()
        if heading == title or heading in title or title in heading:
            lines = lines[1:]
            while lines and not lines[0].strip():
                lines.pop(0)
    return "\n".join(lines).strip()


@dataclass
class ClipData:
    link_id: str
    capture_id: str
    title: str
    source_url: str
    date: str
    captured_at: str
    channel: str
    profile: str
    author: str = ""
    site: str = ""
    published: str = ""
    markdown: str = ""
    word_count: int = 0
    source_type: str = "html"
    pdf_path: str = ""


def render_clip(paths: CapturePaths, clip_path: Path, clip: ClipData) -> str:
    meta_bits = [bit for bit in (clip.author, clip.site, clip.published) if bit]
    lines = [f"# {clip.title}", ""]
    if meta_bits:
        lines.append("> " + " · ".join(meta_bits))
    lines.append(f"> 原文：{clip.source_url}")
    lines.append(f"> 收藏：{clip.date} · {clip.channel}")
    lines.append("")
    if clip.pdf_path:
        target = relative_markdown_path(clip_path, paths.absolute(clip.pdf_path))
        lines.extend([f"> 原文件：[PDF]({target})", ""])
    lines.extend(["## 原文", "", _strip_leading_heading(clip.markdown, clip.title) or "_（正文为空）_", ""])

    frontmatter = {
        "schema": SCHEMA,
        "kind": "clip",
        "link_id": clip.link_id,
        "capture_id": clip.capture_id,
        "title": clip.title,
        "source_url": clip.source_url,
        "source_title": clip.title,
        "source_author": clip.author,
        "source_site": clip.site,
        "published": clip.published,
        "date": clip.date,
        "captured_at": clip.captured_at,
        "channel": clip.channel,
        "profile": clip.profile,
        "status": "saved",
        "tags": ["capture/clip", f"source/{clip.channel}"],
        "word_count": clip.word_count,
    }
    if clip.source_type == "pdf":
        frontmatter["source_type"] = "pdf"
    return _yaml_frontmatter(frontmatter) + "\n" + "\n".join(lines).rstrip() + "\n"


def read_frontmatter(path: Path) -> dict[str, Any]:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    if not text.startswith("---"):
        return {}
    parts = text.split("---", 2)
    if len(parts) != 3:
        return {}
    try:
        parsed = yaml.safe_load(parts[1])
    except yaml.YAMLError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def unique_path(candidate: Path, identity_line: str) -> Path:
    """Avoid destroying a file that belongs to a different identity."""
    if not candidate.exists():
        return candidate
    try:
        text = candidate.read_text(encoding="utf-8")
    except OSError:
        text = ""
    if identity_line in text:
        return candidate
    stem, suffix = candidate.stem, candidate.suffix
    index = 2
    while True:
        alternative = candidate.with_name(f"{stem}-{index}{suffix}")
        if not alternative.exists():
            return alternative
        try:
            if identity_line in alternative.read_text(encoding="utf-8"):
                return alternative
        except OSError:
            pass
        index += 1

