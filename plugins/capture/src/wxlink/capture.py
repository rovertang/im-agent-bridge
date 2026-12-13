"""Capture protocol v1: AI-free per-message notes and per-link clips.

The handler deliberately contains no summarization, tagging or model calls.
It writes one note per inbound message, one clip per canonical URL, and keeps
original media next to its record. All distillation belongs to downstream
consumers.
"""
from __future__ import annotations

import fcntl
import json
import re
import sys
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from .clip import ClipResult, save_clip
from .config import Settings
from .index import Index
from .items import (
    NoteData,
    atomic_copy,
    atomic_write_text,
    capture_id as make_capture_id,
    capture_stem,
    guessed_mime,
    note_title,
    read_frontmatter,
    render_note,
    resolve_paths,
    safe_asset_name,
    sha256_file,
    unique_path,
)

URL = re.compile(r"https?://[^\s<>\"'，。；！？]+", re.IGNORECASE)
RECEIPT_TTL_SECONDS = 30 * 24 * 60 * 60
VALID_KINDS = {"image", "audio", "video", "file"}


def normalize_kind(value: object) -> str:
    kind = str(value or "file").strip().lower()
    if kind in {"voice", "audio"}:
        return "audio"
    return kind if kind in VALID_KINDS else "file"


def receipt_path(paths, capture_id: str) -> Path:
    return paths.receipts_dir / (capture_id + ".json")


def prune_receipts(paths) -> None:
    cutoff = time.time() - RECEIPT_TTL_SECONDS
    try:
        entries = list(paths.receipts_dir.glob("*.json"))
    except OSError:
        return
    for entry in entries:
        try:
            if entry.stat().st_mtime < cutoff:
                entry.unlink(missing_ok=True)
        except OSError:
            continue


def write_receipt(paths, capture_id: str, payload: dict) -> None:
    atomic_write_text(receipt_path(paths, capture_id), json.dumps(payload, ensure_ascii=False))


def capture(message: dict) -> dict:
    if message.get("protocolVersion") != 1:
        raise ValueError("Unsupported protocol")
    paths = resolve_paths(message)
    paths.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    paths.receipts_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    with paths.lock_path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        prune_receipts(paths)
        return _capture(message, paths)


def _capture(message: dict, paths) -> dict:
    config = message.get("config") or {}
    tz = ZoneInfo(str(config.get("timezone") or "UTC"))
    timestamp = message.get("sentAt")
    if not isinstance(timestamp, (int, float)) or timestamp <= 0:
        timestamp = message.get("receivedAt")
    if not isinstance(timestamp, (int, float)) or timestamp <= 0:
        timestamp = time.time() * 1000
    event_at = datetime.fromtimestamp(timestamp / 1000, tz)
    now = datetime.now(tz)

    channel = str(message.get("channel") or "")
    profile = str(message.get("profile") or "")
    scope = str(message.get("scope") or "")
    message_id = str(message.get("id") or "")
    identity = make_capture_id(channel, profile, scope, message_id)

    existing_receipt = receipt_path(paths, identity)
    if existing_receipt.exists():
        try:
            prior = json.loads(existing_receipt.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            prior = {}
        if prior.get("status") == "ok":
            return {"status": "ok", "reply": "已保存（重复消息）"}

    text = str(message.get("text") or "")
    quote = str(message.get("quote") or "")
    attachments = message.get("attachments") or []
    title = note_title(text, attachments, event_at)
    stem = capture_stem(event_at, title, identity[:8])
    note_path = paths.notes_dir / f"{event_at:%Y}" / f"{event_at:%m}" / f"{stem}.md"
    note_path = unique_path(note_path, f"capture_id: {identity}")
    assets_dir = note_path.parent / f"{note_path.stem}.assets"
    prior = read_frontmatter(note_path) if note_path.exists() else {}
    prior_at = prior.get("captured_at")
    prior_date = prior.get("date")
    captured_at = (
        prior_at.isoformat(timespec="seconds") if isinstance(prior_at, datetime) else str(prior_at)
    ) if prior_at else now.isoformat(timespec="seconds")
    date = (
        prior_date.isoformat(timespec="seconds") if isinstance(prior_date, datetime) else str(prior_date)
    ) if prior_date else event_at.isoformat(timespec="seconds")

    failures: list[str] = []
    attachment_meta: list[dict] = []
    for position, attachment in enumerate(attachments):
        kind = normalize_kind(attachment.get("kind"))
        name = safe_asset_name(attachment.get("name") or "attachment")
        meta: dict = {"kind": kind, "name": name}
        source = attachment.get("path")
        if not source:
            error = str(attachment.get("error") or "下载失败")
            meta["error"] = error
            failures.append(f"{name}：{error}")
            attachment_meta.append(meta)
            continue
        target = assets_dir / f"{position}-{name}"
        try:
            size = atomic_copy(Path(source), target)
            meta.update(
                {
                    "path": paths.relative(target),
                    "mime": guessed_mime(name, kind),
                    "bytes": size,
                    "sha256": sha256_file(target),
                }
            )
        except OSError:
            target.unlink(missing_ok=True)
            error = "保存失败"
            meta["error"] = error
            failures.append(f"{name}：{error}")
        attachment_meta.append(meta)

    urls = list(dict.fromkeys(match.rstrip(".,;!?)]") for match in URL.findall(text)))
    links_meta = [
        {"url": url, "title": "", "status": "pending", "path": "", "error": ""}
        for url in urls
    ]
    note = NoteData(
        capture_id=identity,
        title=title,
        date=date,
        captured_at=captured_at,
        channel=channel,
        profile=profile,
        status="partial",
        text=text,
        quote=quote,
        links=links_meta,
        attachments=attachment_meta,
    )
    # Persist the text and attachments before network work. A crash leaves a
    # replayable partial note; the stable capture_id makes the retry idempotent.
    atomic_write_text(note_path, render_note(paths, note_path, note))

    settings = Settings()
    settings.summary_enabled = False
    settings.timeout = float(config.get("timeout", 20))
    settings.max_bytes = int(config.get("maxFetchBytes", 15 * 1024 * 1024))
    settings.max_images = int(config.get("maxImages", 40))
    max_links = max(0, int(config.get("maxLinks", 10)))

    saved: list[Path] = []
    index = Index(paths.index_path)
    try:
        for position, url in enumerate(urls):
            item = links_meta[position]
            if position >= max_links:
                item.update(status="skipped", error="超出链接抓取数量")
                failures.append("超出链接抓取数量，原网址已记录")
                continue
            try:
                result = save_clip(
                    url,
                    settings,
                    index,
                    paths,
                    event_at=event_at,
                    captured_at=datetime.now(tz),
                    channel=channel,
                    profile=profile,
                    capture_id=identity,
                )
            except Exception as exc:  # noqa: BLE001
                result = ClipResult(
                    status="failed",
                    url=url,
                    error=f"链接保存失败（{type(exc).__name__}）",
                )
            if result.status in {"saved", "duplicate"} and result.path is not None:
                item.update(
                    status=result.status,
                    title=result.title,
                    path=paths.relative(result.path),
                )
                saved.append(result.path)
            else:
                item.update(
                    status="failed",
                    title=result.title,
                    error=result.error or "链接保存失败",
                )
                failures.append(f"链接保存失败：{url}")
    finally:
        index.close()

    final_status = "ok" if not failures else "partial"
    note.status = final_status
    updated_at = datetime.now(tz).isoformat(timespec="seconds")
    note.updated_at = updated_at if updated_at != captured_at else ""
    atomic_write_text(note_path, render_note(paths, note_path, note))

    lines = [f"已记录 {paths.logical(note_path)}"]
    for path in dict.fromkeys(saved):
        lines.append(paths.logical(path))
    lines.extend(failures)
    result = {"status": final_status, "reply": "\n".join(lines).strip()}
    write_receipt(
        paths,
        identity,
        {
            "schema": 1,
            "capture_id": identity,
            "status": final_status,
            "note": paths.relative(note_path),
            "clips": [paths.relative(path) for path in dict.fromkeys(saved)],
            "created_at": datetime.now(tz).isoformat(timespec="seconds"),
        },
    )
    return result


def main() -> None:
    try:
        message = json.load(sys.stdin)
        print(json.dumps(capture(message), ensure_ascii=False))
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"status": "error", "reply": f"保存失败（{type(exc).__name__}）"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
