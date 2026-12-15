#!/usr/bin/env python3
"""Save and inspect confirmed ideas in the workspace."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import unicodedata
from datetime import datetime
from pathlib import Path
from typing import Iterable
from zoneinfo import ZoneInfo


MODULE_ROOT = Path(__file__).resolve().parents[1]
# Installed as <workspace>/kits/<id>; the bridge exports the actual run
# directory so a run started after a `/cd` still yields workspace paths.
WORKSPACE_ROOT = Path(os.environ.get("LARK_CHANNEL_WORKSPACE") or MODULE_ROOT.parent.parent)
DEFAULT_DATA_ROOT = MODULE_ROOT / "data"
SHANGHAI = ZoneInfo("Asia/Shanghai")
IDEA_NAME = re.compile(r"^(\d{8})-(\d{6})-(.+?)(?:-(\d{2}))?\.md$")


def _clean_text(value: str, field: str) -> str:
    cleaned = " ".join(str(value).split()).strip()
    if not cleaned:
        raise ValueError(f"{field} must not be empty")
    return cleaned


def _moment(value: str | None) -> datetime:
    if value is None:
        return datetime.now(SHANGHAI).replace(microsecond=0)
    text = value.strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as exc:
        raise ValueError("created must be an ISO 8601 datetime") from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError("created must include a timezone")
    return parsed.astimezone(SHANGHAI).replace(microsecond=0)


def _filename_title(title: str, limit: int = 48) -> str:
    value = unicodedata.normalize("NFKC", title)
    value = re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", value)
    value = re.sub(r"\s+", "-", value).strip(" .-")
    value = re.sub(r"-+", "-", value)
    return (value[:limit].rstrip(" .-") or "未命名想法")


def _unique_tags(values: Iterable[str]) -> list[str]:
    result: list[str] = []
    for value in values:
        tag = _clean_text(value, "tag")
        if tag not in result:
            result.append(tag)
    return result


def _render(title: str, created: datetime, body: str, tags: list[str]) -> str:
    lines = ["---", f"title: {json.dumps(title, ensure_ascii=False)}", f"created: {created.isoformat(timespec='seconds')}"]
    if tags:
        lines.append("tags:")
        lines.extend(f"  - {json.dumps(tag, ensure_ascii=False)}" for tag in tags)
    lines.extend(["---", "", body.strip(), ""])
    return "\n".join(lines)


def _display_path(path: Path) -> str:
    resolved = path.resolve()
    try:
        return resolved.relative_to(WORKSPACE_ROOT.resolve()).as_posix()
    except ValueError:
        return str(resolved)


def save_idea(
    *, title: str, body: str, created: str | None = None,
    tags: Iterable[str] = (), data_root: str | Path | None = None,
) -> Path:
    title = _clean_text(title, "title")
    body = body.strip()
    if not body:
        raise ValueError("body must not be empty")
    moment = _moment(created)
    tag_list = _unique_tags(tags)
    root = Path(data_root) if data_root is not None else DEFAULT_DATA_ROOT
    year_dir = root / moment.strftime("%Y")
    year_dir.mkdir(parents=True, exist_ok=True)
    stem = f"{moment:%Y%m%d-%H%M%S}-{_filename_title(title)}"
    content = _render(title, moment, body, tag_list)

    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=year_dir,
            prefix=".idea-", suffix=".part", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        for number in range(1, 100):
            suffix = "" if number == 1 else f"-{number:02d}"
            target = year_dir / f"{stem}{suffix}.md"
            try:
                os.link(temporary, target)
                return target
            except FileExistsError:
                continue
        raise ValueError("too many ideas with the same timestamp and title")
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _frontmatter(path: Path) -> tuple[str, datetime, str]:
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        raise ValueError("missing front matter")
    try:
        front, body = text[4:].split("\n---\n", 1)
    except ValueError as exc:
        raise ValueError("invalid front matter boundary") from exc
    title: str | None = None
    created: str | None = None
    for line in front.splitlines():
        if line.startswith("title: "):
            try:
                title = json.loads(line[7:])
            except json.JSONDecodeError as exc:
                raise ValueError("invalid title") from exc
        elif line.startswith("created: "):
            created = line[9:].strip()
    if not isinstance(title, str) or not title.strip():
        raise ValueError("missing title")
    if created is None:
        raise ValueError("missing created")
    moment = _moment(created)
    if not body.strip():
        raise ValueError("empty body")
    return title, moment, body.strip()


def iter_ideas(data_root: str | Path | None = None) -> Iterable[tuple[Path, datetime]]:
    root = Path(data_root) if data_root is not None else DEFAULT_DATA_ROOT
    if not root.exists():
        return
    for path in sorted(root.glob("[0-9][0-9][0-9][0-9]/*.md")):
        _, created, _ = _frontmatter(path)
        yield path, created


def verify(data_root: str | Path | None = None) -> list[str]:
    root = Path(data_root) if data_root is not None else DEFAULT_DATA_ROOT
    errors: list[str] = []
    if not root.exists():
        return errors
    for path in sorted(root.rglob("*")):
        if path.is_dir():
            continue
        relative = path.relative_to(root).as_posix()
        if path.name.startswith(".idea-") or path.suffix == ".part":
            errors.append(f"{relative}: temporary file")
            continue
        if path.suffix != ".md" or len(path.relative_to(root).parts) != 2:
            errors.append(f"{relative}: unexpected file")
            continue
        match = IDEA_NAME.fullmatch(path.name)
        if match is None:
            errors.append(f"{relative}: invalid filename")
            continue
        try:
            _, created, _ = _frontmatter(path)
        except (OSError, UnicodeError, ValueError) as exc:
            errors.append(f"{relative}: {exc}")
            continue
        expected_year = created.strftime("%Y")
        expected_stamp = created.strftime("%Y%m%d%H%M%S")
        actual_stamp = match.group(1) + match.group(2)
        if path.parent.name != expected_year:
            errors.append(f"{relative}: year does not match created")
        if actual_stamp != expected_stamp:
            errors.append(f"{relative}: timestamp does not match created")
    return errors


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="confirmed ideas in this workspace")
    parser.add_argument("--data-root", help="ideas data directory")
    subparsers = parser.add_subparsers(dest="command", required=True)

    save = subparsers.add_parser("save")
    save.add_argument("--title", required=True)
    save.add_argument("--created")
    save.add_argument("--tag", action="append", default=[])
    save.add_argument("--body", help="confirmed body; defaults to standard input")

    listing = subparsers.add_parser("list")
    filters = listing.add_mutually_exclusive_group()
    filters.add_argument("--date", help="YYYY-MM-DD")
    filters.add_argument("--month", help="YYYY-MM")

    subparsers.add_parser("verify")
    return parser


def main(argv: Iterable[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    try:
        if args.command == "save":
            body = args.body if args.body is not None else sys.stdin.read()
            path = save_idea(
                title=args.title, body=body, created=args.created,
                tags=args.tag, data_root=args.data_root,
            )
            print(_display_path(path))
        elif args.command == "list":
            for path, created in iter_ideas(args.data_root):
                local_date = created.strftime("%Y-%m-%d")
                if args.date and local_date != args.date:
                    continue
                if args.month and not local_date.startswith(args.month + "-"):
                    continue
                print(_display_path(path))
        elif args.command == "verify":
            errors = verify(args.data_root)
            if errors:
                for error in errors:
                    print(error, file=sys.stderr)
                return 1
            print("ok")
    except (OSError, UnicodeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

