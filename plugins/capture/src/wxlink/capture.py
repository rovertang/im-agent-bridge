"""Bridge protocol v1 content collection entry point."""
from __future__ import annotations

import contextlib
import hashlib
import fcntl
import io
import json
import os
import re
import shutil
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo
from urllib.parse import quote

from .cli import build_parser

URL = re.compile(r"https?://[^\s<>\"'，。；！？]+", re.IGNORECASE)


def atomic_write(path: Path, data: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
        temporary = Path(out.name)
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


# A matched block is owned by the capture plugin. Keep other Markdown intact.
MEMO_ENTRY = re.compile(
    r"^<!-- capture:([0-9a-f]{64}) at:([^\n]+) -->\n.*?"
    r"^<!-- /capture:\1 -->\n?",
    re.MULTILINE | re.DOTALL,
)


def memo_link(note: Path, target: Path, name: str, image: bool = False) -> str:
    relative = os.path.relpath(target.resolve(), note.parent.resolve())
    destination = quote(relative.replace(os.sep, "/"), safe="/")
    label = name.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
    return f"{'!' if image else ''}[{label}]({destination})"


def receipt_path(path: Path, roots: tuple[Path, ...]) -> str:
    """Display paths inside the configured collections without the host prefix."""
    resolved = path.resolve()
    for root in roots:
        relative = resolved.relative_to(root.resolve()) if resolved.is_relative_to(root.resolve()) else None
        if relative is not None:
            return "/" + (Path(root.name) / relative).as_posix()
    return resolved.name


def upsert_memo(note: Path, key: str, moment: datetime, lines: list[str]) -> None:
    old = note.read_text(encoding="utf-8") if note.exists() else ""
    matches = list(MEMO_ENTRY.finditer(old))
    # Normalize previously ascending daily notes while keeping other Markdown
    # in its original slots.
    ordered = sorted(matches, key=lambda match: datetime.fromisoformat(match[2]), reverse=True)
    if ordered != matches:
        entries = iter(match[0] for match in ordered)
        old = MEMO_ENTRY.sub(lambda _: next(entries), old)
        matches = list(MEMO_ENTRY.finditer(old))
    block = "\n".join([
        f"<!-- capture:{key} at:{moment.isoformat()} -->",
        f"## {moment:%H:%M:%S}", "", *lines,
        f"<!-- /capture:{key} -->", "",
    ]) + "\n"
    for match in matches:
        if match[1] == key:
            atomic_write(note, old[:match.start()] + block + old[match.end():].lstrip("\n"))
            return
    for match in matches:
        if datetime.fromisoformat(match[2]) <= moment:
            atomic_write(note, old[:match.start()] + block + old[match.start():])
            return
    prefix = old.rstrip("\n") + "\n\n" if old else ""
    atomic_write(note, prefix + block)


def resolve_paths(message: dict) -> tuple[Path, Path, Path, Path, Path]:
    config = message.get("config", {})
    workspace = Path(message["workspace"]).expanduser() if message.get("workspace") else None
    profile_dir = Path(message["profileDir"]).expanduser() if message.get("profileDir") else None
    base = workspace or (Path.home() / "Capture")
    bundle = config.get("layout", "flat") == "bundle"
    default_text = (base / "memos") if (workspace and bundle) else (base / "Text")
    default_clips = (base / "clips") if (workspace and bundle) else (base / "Clips")
    default_media = base / ("media" if workspace else "Media")
    default_state_root = (profile_dir / "capture-state") if profile_dir else base
    text_dir = Path(config.get("textDir", default_text)).expanduser()
    clips_dir = Path(config.get("clipsDir", default_clips)).expanduser()
    media_dir = Path(config.get("mediaDir", default_media)).expanduser()
    index = Path(config.get("index", default_state_root / "index.sqlite")).expanduser()
    state = Path(config.get("stateDir", index.parent / "messages")).expanduser()
    return text_dir, clips_dir, media_dir, index, state


def capture(message: dict) -> dict:
    _, _, _, index, _ = resolve_paths(message)
    index.parent.mkdir(parents=True, exist_ok=True)
    with open(index.parent / ".capture.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return _capture(message)


def _capture(message: dict) -> dict:
    if message.get("protocolVersion") != 1:
        raise ValueError("Unsupported protocol")
    config = message.get("config", {})
    text_dir, clips_dir, media_dir, index, state = resolve_paths(message)
    key = hashlib.sha256(json.dumps([message["channel"], message["profile"],
                                    message["scope"], message["id"]]).encode()).hexdigest()
    receipt = state / (key + ".json")
    if receipt.exists():
        prior = json.loads(receipt.read_text())
        if prior["status"] == "ok":
            return {"status": "ok", "reply": "已保存（重复消息）"}

    bundle = config.get("layout", "flat") == "bundle"
    timestamp = message.get("sentAt") if bundle else None
    if not isinstance(timestamp, (int, float)) or timestamp <= 0:
        timestamp = message["receivedAt"]
    moment = datetime.fromtimestamp(timestamp / 1000, ZoneInfo(config.get("timezone", "UTC")))
    day = moment.strftime("%Y-%m-%d")
    text = message.get("text", "")
    links = list(dict.fromkeys(match.rstrip(".,;!?)]") for match in URL.findall(text)))
    failures = []
    saved = []
    if bundle:
        note = text_dir / f"{moment:%Y}" / f"{moment:%m%d}.md"
        lines = [text, ""] if text else []
    else:
        lines = [f"## {moment.isoformat()}", f"<!-- capture:{key} -->", "", text, ""]
    if message.get("quote"):
        lines.extend(["引用", message["quote"], ""])
    for i, attachment in enumerate(message.get("attachments", [])):
        name = Path(attachment.get("name", "attachment").replace("\\", "/")).name
        name = re.sub(r"[^\w. -]", "_", name)[:120].strip(". ") or "attachment"
        source = attachment.get("path")
        if not source:
            failures.append(f"{name}：{attachment.get('error', '下载失败')}")
            continue
        media_day = note.parent / "assets" / f"{moment:%m%d}" if bundle else media_dir / day
        dest = media_day / f"{key[:24]}-{i}-{name}"
        dest.parent.mkdir(parents=True, exist_ok=True)
        temporary = dest.with_suffix(dest.suffix + ".tmp")
        try:
            shutil.copyfile(source, temporary)
            temporary.replace(dest)
            if bundle:
                lines.append(memo_link(note, dest, name, attachment.get("kind") == "image"))
            else:
                lines.append(f"- [{name}]({dest.resolve().as_uri()})")
            saved.append(str(dest))
        except OSError:
            temporary.unlink(missing_ok=True)
            failures.append(f"{name}：保存失败")
    if failures:
        lines.extend(["", *failures])
    # Record original message before network activity. A stable marker makes
    # daily writes safe to replay after a process interruption.
    if bundle:
        upsert_memo(note, key, moment, lines)
    elif config.get("organization", "daily") == "individual":
        note = text_dir / day / f"{key}.md"
        atomic_write(note, "\n".join(lines) + "\n")
    else:
        note = text_dir / f"{day}.md"
        old = note.read_text() if note.exists() else ""
        marker = f"<!-- capture:{key} -->"
        if marker not in old:
            atomic_write(note, "\n".join(lines) + "\n\n" + old)
    os.environ["WXLINK_LAYOUT"] = "bundle" if bundle else "flat"
    os.environ["WXLINK_ARTICLES_DIR"] = str(clips_dir)
    os.environ["WXLINK_INDEX"] = str(index)
    os.environ["WXLINK_TIMEOUT"] = str(config.get("timeout", 20))
    os.environ["WXLINK_MAX_BYTES"] = str(config.get("maxFetchBytes", 15 * 1024 * 1024))
    os.environ["WXLINK_MAX_IMAGES"] = str(config.get("maxImages", 40))
    for url in links[:int(config.get("maxLinks", 10))]:
        args = ["save", url, "--json"]
        if bundle:
            args.extend(["--captured-at", moment.isoformat()])
        args.append("--summary" if config.get("summary", False) else "--no-summary")
        try:
            parsed = build_parser().parse_args(args)
            with contextlib.redirect_stdout(io.StringIO()) as output:
                parsed.func(parsed)
            result = json.loads(output.getvalue())
            saved.append(result["path"])
            if bundle:
                label = result.get("title") or url
                status = {"saved": "已收集", "duplicate": "已收集（重复链接）", "stub": "抓取失败，已存根"}[result["status"]]
                lines.append(f"- {status} {memo_link(note, Path(result['path']), label)}")
            if result["status"] == "stub":
                failures.append("链接抓取失败，已保存存根")
        except Exception:
            failures.append("链接保存失败，原网址已记录")
            if bundle:
                lines.append(f"- 链接保存失败：{url}")
    if len(links) > int(config.get("maxLinks", 10)):
        failures.append("超出链接抓取数量，原网址已记录")
    if bundle:
        if len(links) > int(config.get("maxLinks", 10)):
            lines.append("- 超出链接抓取数量，原网址已记录")
        upsert_memo(note, key, moment, lines)
    roots = (text_dir, clips_dir, media_dir)
    result = {"status": "partial" if failures else "ok",
              "reply": ("已记录 " + receipt_path(note, roots) + "\n" +
                        "\n".join(receipt_path(Path(path), roots) for path in saved) +
                        ("\n" + "\n".join(failures) if failures else "")).strip()}
    atomic_write(receipt, json.dumps(result, ensure_ascii=False))
    return result


def main() -> None:
    try:
        message = json.load(sys.stdin)
        print(json.dumps(capture(message), ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"status": "error", "reply": f"保存失败（{type(exc).__name__}）"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
