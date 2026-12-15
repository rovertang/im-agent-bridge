#!/usr/bin/env python3
"""Archive excerpts, webpages, documents and media in the collect kit workspace."""

from __future__ import annotations

import argparse
import errno
import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import unicodedata
from contextlib import closing, contextmanager
from datetime import datetime
from pathlib import Path
from urllib.parse import quote, unquote, urljoin, urlsplit
from zoneinfo import ZoneInfo


MODULE_ROOT = Path(__file__).resolve().parents[1]
# Installed as <workspace>/kits/<id>; the bridge exports the actual run
# directory so a run started after a `/cd` still yields workspace paths.
WORKSPACE_ROOT = Path(os.environ.get("LARK_CHANNEL_WORKSPACE") or MODULE_ROOT.parent.parent)
DEFAULT_DATA_ROOT = MODULE_ROOT / "data"
SHANGHAI = ZoneInfo("Asia/Shanghai")
SUMMARY_HEADING = "## 概览\n\n"
SUMMARY_END = "\n<!-- capture:overview-end -->\n"
PENDING = "待补充。"
STAMP = re.compile(r"^[0-9]{8}-[0-9]{6}-")
WEB_ATTACHMENTS = {".pdf", ".docx", ".doc", ".pptx", ".xlsx", ".zip"}
ATTACHMENT_KINDS = {"image", "video", "voice", "file"}
WXLINK_MISSING = "网页抓取需要已安装 capture 插件（wxlink）；当前只支持保存链接与附件"
REEXEC_GUARD = "LARK_CHANNEL_KIT_COLLECT_REEXEC"


def path_label(path: Path, root: Path) -> str:
    # The default data root reports workspace paths (kits/collect/data/...);
    # an explicit --data-root keeps receipts relative to that directory.
    base = WORKSPACE_ROOT if root == DEFAULT_DATA_ROOT else root
    return path.resolve().relative_to(base).as_posix()


def safe_name(name: str, fallback: str = "未命名") -> str:
    name = unicodedata.normalize("NFKC", name)
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', "-", name)
    name = re.sub(r"\s+", "-", name).strip(" .-")
    return name[:48].rstrip(" .-") or fallback


def file_name(name: str) -> str:
    suffix = Path(name).suffix
    if re.fullmatch(r"\.[A-Za-z0-9]{1,12}", suffix):
        return safe_name(name[:-len(suffix)], "附件") + suffix
    return safe_name(name, "附件")


def heading(value: str) -> str:
    return " ".join(value.split()) or "未命名"


def write(path: Path, content: str) -> None:
    path.write_bytes(content.encode("utf-8"))


def archive_targets(directory: Path, name: str, extension: str = ""):
    for number in range(1, 1000):
        suffix = "" if number == 1 else f"-{number:02}"
        yield directory / f"{name}{suffix}{extension}"


def publish(source: Path, directory: Path, name: str, extension: str = "") -> Path:
    for target in archive_targets(directory, name, extension):
        if os.path.lexists(target):
            continue
        try:
            if source.is_dir():
                # Complete bundles are non-empty. Concurrent publishers cannot replace one.
                source.rename(target)
            else:
                os.link(source, target)
            return target
        except FileExistsError:
            continue
        except OSError as exc:
            if source.is_dir() and target.is_dir() and exc.errno in (errno.EEXIST, errno.ENOTEMPTY):
                continue
            raise
    raise ValueError("同秒同名记录过多")


@contextmanager
def staging(root: Path, kind: str):
    moment = datetime.now(SHANGHAI)
    year = root / kind / f"{moment:%Y}"
    year.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".capture-", dir=year) as temp:
        yield Path(temp), year, moment


def overview(summary: str) -> str:
    if SUMMARY_END.strip() in summary:
        raise ValueError("概览中包含保留标记")
    return f"{SUMMARY_HEADING}{summary.strip() or PENDING}\n{SUMMARY_END}"


def card(title: str, moment: datetime, summary: str, details: str, *, include_overview: bool = True) -> str:
    top = overview(summary) + "\n" if include_overview else ""
    return f"# {heading(title)}\n\n{top}保存时间 {moment.isoformat(timespec='seconds')}\n\n{details}"


def save_text(root: Path, args) -> dict:
    original = sys.stdin.buffer.read().decode("utf-8")
    if not original.strip():
        raise ValueError("摘录正文为空")
    details = f"出处 {heading(args.source)}\n\n" if args.source else ""
    details += "## 原文\n\n" + original
    with staging(root, "texts") as (temp, year, moment):
        note = temp / "note.md"
        write(note, card(args.title, moment, args.summary, details, include_overview=bool(args.summary or args.overview_pending)))
        target = publish(note, year, f"{moment:%Y%m%d-%H%M%S}-{safe_name(args.title)}", ".md")
    return receipt(root, target, "overview_pending" if args.overview_pending and not args.summary else "saved")


def local_file(path: str) -> Path:
    original = Path(path).expanduser()
    if not original.is_file():
        raise ValueError("来源文件不可读取")
    return original


def attachment_key(root: Path, source: Path) -> str:
    source = source.resolve()
    for label, base in (("data", root), ("workspace", WORKSPACE_ROOT)):
        if source.is_relative_to(base):
            location = (label, source.relative_to(base).as_posix())
            break
    else:
        location = ("absolute", source.as_posix())
    hasher = hashlib.sha256()
    with source.open("rb") as stream:
        # Chunked instead of hashlib.file_digest (3.11+) so 3.10 also works.
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    digest = hasher.hexdigest()
    return hashlib.sha256(json.dumps([location, digest]).encode()).hexdigest()


class AttachmentArchives:
    def __init__(self, root: Path, database: sqlite3.Connection):
        self.root = root
        self.database = database
        database.row_factory = sqlite3.Row
        database.execute("""
            CREATE TABLE IF NOT EXISTS attachments (
                kind TEXT NOT NULL,
                source_key TEXT NOT NULL,
                target TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL,
                coverage TEXT,
                PRIMARY KEY (kind, source_key)
            )
        """)

    def lookup(self, kind: str, key: str) -> sqlite3.Row | None:
        return self.database.execute(
            "SELECT * FROM attachments WHERE kind = ? AND source_key = ?", (kind, key)
        ).fetchone()

    def record(self, kind: str, key: str, target: Path, status: str, coverage: str | None = None) -> None:
        with self.database:
            self.database.execute("""
                INSERT INTO attachments (kind, source_key, target, status, coverage)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (kind, source_key) DO UPDATE SET
                    status = excluded.status, coverage = excluded.coverage
            """, (kind, key, target.relative_to(self.root).as_posix(), status, coverage))

    def reuse(self, row: sqlite3.Row | None) -> dict | None:
        if row is None:
            return None
        target = self.root / row["target"]
        if not os.path.lexists(target):
            return None
        result = self.receipt(row["kind"], target, row["status"], row["coverage"])
        result["reused"] = True
        return result

    def receipt(self, kind: str, target: Path, status: str, coverage: str | None = None) -> dict:
        entry = target / "index.md" if kind == "documents" else target
        if not entry.is_file():
            raise ValueError("归档记录不完整")
        result = receipt(self.root, entry, status)
        if coverage is not None:
            result["coverage"] = coverage
        if kind == "documents":
            extracted = target / "extracted.txt"
            if extracted.is_file():
                result["extracted"] = path_label(extracted, self.root)
            if status == "overview_pending":
                _, _, body = entry.read_text(encoding="utf-8").partition("\n\n")
                pending = SUMMARY_HEADING + PENDING + "\n" + SUMMARY_END
                if not body.startswith(pending):
                    result["status"] = "saved"
        return result

    def save(self, kind: str, key: str, draft: Path, year: Path, name: str, *,
             extension: str = "", status: str = "saved", coverage: str | None = None) -> dict:
        row = self.lookup(kind, key)
        if row is not None:
            target = self.root / row["target"]
            if os.path.lexists(target):
                raise FileExistsError(target)
        else:
            for target in archive_targets(year, name, extension):
                reserved = self.database.execute(
                    "SELECT 1 FROM attachments WHERE target = ?", (target.relative_to(self.root).as_posix(),)
                ).fetchone()
                if not reserved and not os.path.lexists(target):
                    break
            else:
                raise ValueError("同秒同名记录过多")
        # Retain the target across interruption before or after the atomic publish.
        self.record(kind, key, target, status, coverage)
        if kind == "documents":
            draft.rename(target)
        else:
            os.link(draft, target)
        return self.receipt(kind, target, status, coverage)


@contextmanager
def attachment_archives(root: Path):
    root.mkdir(parents=True, exist_ok=True)
    with (root / ".attachment-archives.lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with closing(sqlite3.connect(root / ".attachment-archives.sqlite3")) as database:
            yield AttachmentArchives(root, database)


def save_media(root: Path, args) -> dict:
    if args.name and len(args.name) != len(args.files):
        raise ValueError("--name 的数量必须与文件数量一致")
    items = []
    with attachment_archives(root) as archives, staging(root, args.kind) as (temp, year, moment):
        for index, name in enumerate(args.files, 1):
            try:
                original = local_file(name)
                key = attachment_key(root, original)
                previous = archives.reuse(archives.lookup(args.kind, key))
                if previous is not None:
                    items.append(dict(previous, number=index))
                    continue
                readable = args.name[index - 1] if args.name else original.name
                readable = Path(file_name(readable))
                draft = temp / str(index)
                shutil.copyfile(original, draft)
                name = f"{moment:%Y%m%d-%H%M%S}-{index:02}-{readable.stem}"
                result = archives.save(args.kind, key, draft, year, name, extension=readable.suffix)
                items.append(dict(result, number=index))
            except (OSError, ValueError):
                items.append({"number": index, "status": "failed", "reason": "附件不可读取或写入失败"})
    failures = sum(item["status"] == "failed" for item in items)
    status = "failed" if failures == len(items) else "partial" if failures else "saved"
    return {"status": status, "items": items}


def stage_files(root: Path, args) -> dict:
    if args.name and len(args.name) != len(args.files):
        raise ValueError("--name 的数量必须与文件数量一致")
    entries = [
        {"index": index, "name": args.name[index - 1] if args.name else Path(path).name, "path": path}
        for index, path in enumerate(args.files, 1)
    ]
    return stage_entries(root, entries)


def stage_attachments(root: Path, _args) -> dict:
    records = json.load(sys.stdin.buffer)
    if not isinstance(records, list) or not records:
        raise ValueError("需要附件 JSON 列表")
    entries = []
    previous = 0
    for position, record in enumerate(records, 1):
        if not isinstance(record, dict):
            raise ValueError("附件记录必须是对象")
        # A payload without index/result falls back to array order and to
        # "has a readable path" as the success signal (both formats are accepted).
        index = record.get("index")
        if index is None:
            index = position
        if type(index) is not int or index <= previous:
            raise ValueError("附件顺序编号必须递增")
        previous = index
        kind, name = record.get("kind"), record.get("name")
        if not isinstance(kind, str) or not isinstance(name, str) or not name:
            raise ValueError("附件需要类型和原文件名")
        entry = {"index": index, "name": name, "kind": kind}
        result, path, error = record.get("result"), record.get("path"), record.get("error")
        local = isinstance(path, str) and Path(path).is_absolute()
        if result is not None and result != "ok":
            entry["reason"] = error if isinstance(error, str) and error else "附件下载失败"
        elif isinstance(error, str) and error:
            entry["reason"] = error
        elif not local:
            entry["reason"] = "附件未提供可用的本地路径"
        elif kind not in ATTACHMENT_KINDS:
            entry["reason"] = "收集能力包支持图片、视频、语音和文档"
        else:
            entry["path"] = path
        entries.append(entry)
    return stage_entries(root, entries)


def stage_entries(root: Path, entries: list[dict]) -> dict:
    # Bridge may release an incoming attachment when the current turn ends.
    inbox = WORKSPACE_ROOT / "inbox" / "collect" if root == DEFAULT_DATA_ROOT else root / ".inbox"
    batch = None
    items = []
    for entry in entries:
        index, name = entry["index"], entry["name"]
        item = {"number": index}
        if "kind" in entry:
            item.update(kind=entry["kind"], name=name)
        if "reason" in entry:
            items.append(dict(item, status="failed", reason=entry["reason"]))
            continue
        target = None
        try:
            original = local_file(entry["path"])
            if "kind" in entry and not Path(name).suffix:
                name += original.suffix
            if batch is None:
                inbox.mkdir(parents=True, exist_ok=True, mode=0o700)
                batch = Path(tempfile.mkdtemp(prefix="draft-", dir=inbox))
            target = batch / f"{index:02}-{file_name(name)}"
            shutil.copyfile(original, target)
            items.append(dict(item, status="staged", path=path_label(target, root), name=name))
        except (OSError, ValueError):
            if target is not None:
                target.unlink(missing_ok=True)
            items.append(dict(item, status="failed", reason="附件暂存失败"))
    failures = sum(item["status"] == "failed" for item in items)
    status = "failed" if failures == len(items) else "partial" if failures else "staged"
    return {"status": status, "items": items}


def extract_document(path: Path) -> tuple[str, str]:
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        from pypdf import PdfReader

        reader = PdfReader(path)
        if reader.is_encrypted and not reader.decrypt(""):
            return "", "PDF 已加密，无法提取正文。"
        pages = []
        for number, page in enumerate(reader.pages, 1):
            try:
                text = (page.extract_text() or "").strip()
            except Exception:
                continue
            if text:
                pages.append(f"第 {number} 页\n\n{text}")
        total = len(reader.pages)
        coverage = f"PDF 共 {total} 页，其中 {len(pages)} 页提取到文本。"
        if len(pages) < total:
            coverage += " 其余页面可能是扫描件、图片或空白，未做 OCR。"
        return "\n\n".join(pages), coverage
    if suffix == ".docx":
        from docx import Document
        from docx.table import Table

        blocks = []
        for item in Document(path).iter_inner_content():
            if isinstance(item, Table):
                blocks.extend(" | ".join(cell.text for cell in row.cells) for row in item.rows)
            else:
                blocks.append(item.text)
        return "\n\n".join(blocks).strip(), "已读取 Word 主文档段落和表格，图像与嵌入对象未提取。"
    if suffix in {".txt", ".md", ".csv", ".log"}:
        raw = path.read_bytes()
        for encoding in ("utf-8-sig", "gb18030"):
            try:
                return raw.decode(encoding), f"已读取 {encoding} 文本。"
            except UnicodeError:
                continue
        return "", "文本编码无法识别。"
    return "", "此格式暂无正文提取，已保留原件。"


def attach_document(bundle: Path, original: Path, name: str) -> tuple[str, str, bool]:
    readable = file_name(name)
    if readable.casefold() in {"index.md", "extracted.txt"}:
        readable = f"原件-{readable}"
    saved = bundle / readable
    shutil.copyfile(original, saved)
    try:
        extracted, coverage = extract_document(saved)
    except Exception as exc:
        extracted, coverage = "", f"正文提取失败（{type(exc).__name__}），已保留原件。"
    details = f"[打开原件]({quote(saved.name)})\n\n阅读范围 {coverage}\n"
    if extracted.strip():
        write(bundle / "extracted.txt", extracted)
        details += "\n[提取文本](extracted.txt)\n"
    return details, coverage, bool(extracted.strip())


def save_document(root: Path, args) -> dict:
    original = local_file(args.file)
    name = args.name or original.name
    title = args.title or Path(name).stem
    key = attachment_key(root, original)
    with attachment_archives(root) as archives, staging(root, "documents") as (temp, year, moment):
        previous = archives.reuse(archives.lookup("documents", key))
        if previous is not None:
            return previous
        bundle = temp / "bundle"
        bundle.mkdir()
        details, coverage, readable = attach_document(bundle, original, name)
        summary = args.summary if readable else coverage
        write(bundle / "index.md", card(title, moment, summary, details))
        status = ("saved" if args.summary else "overview_pending") if readable else "original_only"
        return archives.save(
            "documents", key, bundle, year, f"{moment:%Y%m%d-%H%M%S}-{safe_name(title)}",
            status=status, coverage=coverage,
        )


def web_markdown(url: str, fetched, bundle: Path, settings) -> tuple[str, str, str, str]:
    from wxlink.extract import extract_html
    from wxlink.fetch import fetch
    from wxlink.images import find_images, localize_images

    article = extract_html(fetched.text, fetched.final_url)
    if article.error or not article.markdown.strip():
        return article.title, "", "", "未取得网页正文"
    assets = bundle / "assets"
    result = localize_images(article.markdown, fetched.final_url, assets, "assets", settings, referer=url)
    body = result.markdown
    assets_issue = bool(result.failed) or any(not source.startswith("assets/") for source in find_images(body))
    # Preserve download links and localize supported files referenced in the article.
    replacements = {}
    for link in re.finditer(r"(?<!!)\[[^\]\n]*\]\(<?([^\s)>]+)>?\)", body):
        remote = urljoin(fetched.final_url, link.group(1))
        suffix = Path(urlsplit(remote).path).suffix.lower()
        if suffix not in WEB_ATTACHMENTS or remote in replacements:
            continue
        if len(replacements) >= 8:
            assets_issue = True
            break
        item = fetch(remote, settings, referer=fetched.final_url)
        replacements[remote] = ""
        if item.ok and item.content and "html" not in item.content_type:
            name = f"file-{len(replacements):02}-{file_name(unquote(Path(urlsplit(remote).path).name))}"
            (assets / name).write_bytes(item.content)
            replacements[remote] = f"assets/{quote(name)}"
        else:
            assets_issue = True
    for unfinished in assets.glob("*.part"):
        unfinished.unlink()
    if replacements:
        body = re.sub(
            r"(?<!!)\[([^\]\n]*)\]\(<?([^\s)>]+)>?\)",
            lambda match: f"[{match[1]}]({replacements[urljoin(fetched.final_url, match[2])]})"
            if replacements.get(urljoin(fetched.final_url, match[2])) else match[0],
            body,
        )
    details = "\n\n".join(value for value in (
        f"作者 {heading(article.author)}" if article.author else "",
        f"发布日期 {heading(article.published)}" if article.published else "",
    ) if value)
    issue = "部分网页资源仍使用原链接" if assets_issue else ""
    return article.title, details, body, issue


def save_link(root: Path, args) -> dict:
    url = args.url.strip()
    parsed = urlsplit(url)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("请输入普通 HTTP 或 HTTPS 来源链接")
    if any(char.isspace() or char in "<>" for char in url):
        raise ValueError("来源链接包含非法字符")
    from wxlink.config import Settings
    from wxlink.fetch import fetch

    settings = Settings()
    fetched = fetch(url, settings)
    extracted = None
    with staging(root, "links") as (temp, year, moment):
        bundle = temp / "bundle"
        bundle.mkdir()
        title, metadata, body, issue = "", "", "", ""
        details = f"来源链接 <{url}>\n\n"
        if fetched.ok and fetched.is_pdf and fetched.content:
            download = temp / "source.pdf"
            download.write_bytes(fetched.content)
            filename = unquote(Path(urlsplit(fetched.final_url).path).name)
            filename = filename if Path(filename).suffix.lower() == ".pdf" else "原件.pdf"
            title = Path(filename).stem
            doc_details, issue, readable = attach_document(bundle, download, filename)
            details += doc_details
            if readable:
                extracted = bundle / "extracted.txt"
            status = ("saved" if args.summary else "overview_pending") if readable else "original_only"
        elif fetched.ok and fetched.text:
            try:
                title, metadata, body, issue = web_markdown(url, fetched, bundle, settings)
            except Exception as exc:
                issue = f"正文提取失败（{type(exc).__name__}）"
            if metadata:
                details += f"{metadata}\n\n"
            if body:
                details += f"## 原文\n\n{body.rstrip()}\n"
            status = ("saved" if args.summary else "overview_pending") if body else "link_only"
        else:
            issue = f"未取得网页正文（HTTP {fetched.status_code}）" if fetched.status_code else "未取得网页正文"
            status = "link_only"
        if issue:
            details = f"采集说明 {issue}\n\n" + details
        title = args.title or title or parsed.hostname
        summary = issue if status in {"link_only", "original_only"} else args.summary
        write(bundle / "index.md", card(title, moment, summary, details))
        target = publish(bundle, year, f"{moment:%Y%m%d-%H%M%S}-{safe_name(title)}") / "index.md"
    extras = {"extracted": path_label(target.with_name("extracted.txt"), root)} if extracted else {}
    return receipt(root, target, status, **({"note": issue} if issue else {}), **extras)


def finish_overview(root: Path, args) -> dict:
    path = Path(args.path)
    if not path.is_absolute():
        path = (WORKSPACE_ROOT if root == DEFAULT_DATA_ROOT else root) / path
    path = path.resolve()
    relative = path.relative_to(root.resolve())
    if not STAMP.match(path.stem if path.name != "index.md" else path.parent.name) or not (
        len(relative.parts) == 3 and relative.parts[0] == "texts" and path.suffix == ".md"
        or len(relative.parts) == 4 and relative.parts[0] in {"links", "documents"} and path.name == "index.md"
    ):
        raise ValueError("仅支持收集能力包生成的 Markdown")
    summary = sys.stdin.buffer.read().decode("utf-8").strip()
    if not summary:
        raise ValueError("概览为空")
    original = path.read_bytes().decode("utf-8")
    title, separator, body = original.partition("\n\n")
    if not separator or not body.startswith(SUMMARY_HEADING):
        raise ValueError("此记录没有待填写的概览")
    current, marker, remainder = body.partition(SUMMARY_END)
    if not marker or current != SUMMARY_HEADING + PENDING + "\n":
        raise ValueError("已有概览或正文不可用")
    with tempfile.TemporaryDirectory(prefix=".capture-", dir=path.parent) as temp:
        draft = Path(temp) / "index.md"
        write(draft, title + separator + overview(summary) + remainder)
        # A per-record exclusive lock prevents two callers from completing one overview.
        lock = path.with_name(f".{path.name}.overview.lock")
        with lock.open("x"):
            try:
                if path.read_bytes().decode("utf-8") != original:
                    raise ValueError("记录已经更新")
                draft.replace(path)
            finally:
                lock.unlink()
    return receipt(root, path, "saved")


def receipt(root: Path, path: Path, status: str, **extra) -> dict:
    return {"status": status, "path": path_label(path, root), **extra}


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--data-root", type=Path, default=DEFAULT_DATA_ROOT)
    commands = result.add_subparsers(dest="command", required=True)
    text = commands.add_parser("text")
    text.add_argument("--title", required=True)
    text.add_argument("--source")
    text.add_argument("--summary", default="")
    text.add_argument("--overview-pending", action="store_true")
    link = commands.add_parser("link", help="archive a webpage; needs the optional wxlink dependency")
    link.add_argument("url")
    link.add_argument("--title")
    link.add_argument("--summary", default="")
    document = commands.add_parser("document")
    document.add_argument("file")
    document.add_argument("--name")
    document.add_argument("--title")
    document.add_argument("--summary", default="")
    media = commands.add_parser("media")
    media.add_argument("kind", choices=("images", "videos", "voices"))
    draft = commands.add_parser("stage")
    for command in (media, draft):
        command.add_argument("--name", action="append", default=[])
        command.add_argument("files", nargs="+")
    commands.add_parser(
        "stage-attachments",
        aliases=["stage-weixin"],
        help="stage the attachment JSON list from standard input (stage-weixin is kept as an alias)",
    )
    summary = commands.add_parser("overview")
    summary.add_argument("path")
    return result


def wxlink_ready() -> bool:
    try:
        import wxlink  # noqa: F401
    except Exception:
        # Missing, or installed but broken: `link` reports the dependency instead
        # of failing with a traceback. Other subcommands never call this.
        return False
    return True


def _wxlink_candidates() -> list[Path]:
    home = Path(os.environ.get("LARK_CHANNEL_HOME") or Path.home() / ".lark-channel")
    candidates = [home / "plugins/capture/.venv/bin/python", home / "plugins/capture/.venv/bin/wxlink"]
    on_path = shutil.which("wxlink")
    if on_path:
        candidates.append(Path(on_path))
    return candidates


def _interpreter_of(candidate: Path) -> Path | None:
    """A venv python runs directly; a wxlink console script yields its shebang interpreter."""
    if not candidate.is_file() or not os.access(candidate, os.X_OK):
        return None
    try:
        with candidate.open("rb") as stream:
            head = stream.readline(512)
    except OSError:
        return None
    if not head.startswith(b"#!"):
        return candidate
    parts = head[2:].decode("utf-8", "replace").strip().split()
    if len(parts) > 1 and Path(parts[0]).name == "env":
        parts = [part for part in parts[1:] if not part.startswith("-")]
    if not parts or not Path(parts[0]).name.startswith("python"):
        return None
    return Path(parts[0])


def wxlink_interpreter() -> Path | None:
    for candidate in _wxlink_candidates():
        interpreter = _interpreter_of(candidate)
        if interpreter is None or not interpreter.is_file() or not os.access(interpreter, os.X_OK):
            continue
        # Already running inside that environment: a second exec would loop.
        if sys.prefix == str(interpreter.parent.parent):
            continue
        return interpreter
    return None


def delegate_to_wxlink() -> bool:
    """Re-run this command inside an interpreter that has wxlink, when one exists."""
    if os.environ.get(REEXEC_GUARD):
        return False
    interpreter = wxlink_interpreter()
    if interpreter is None:
        return False
    os.environ[REEXEC_GUARD] = "1"
    os.execv(str(interpreter), [str(interpreter), "-B", __file__, *sys.argv[1:]])
    return False


def main() -> int:
    args = parser().parse_args()
    if args.command == "link" and not wxlink_ready():
        if not delegate_to_wxlink():
            print(WXLINK_MISSING, file=sys.stderr)
            return 2
    commands = {
        "text": save_text, "link": save_link, "document": save_document,
        "media": save_media, "stage": stage_files, "overview": finish_overview,
    }
    handler = stage_attachments if args.command in {"stage-attachments", "stage-weixin"} else commands[args.command]
    try:
        result = handler(args.data_root.resolve(), args)
    except ImportError:
        if args.command == "link":
            print(WXLINK_MISSING, file=sys.stderr)
            return 2
        print("收集失败（ImportError）", file=sys.stderr)
        return 2
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(f"收集失败（{type(exc).__name__}）", file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False))
    return 2 if result["status"] == "failed" else 0


if __name__ == "__main__":
    raise SystemExit(main())
