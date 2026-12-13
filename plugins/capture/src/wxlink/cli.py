from __future__ import annotations

import argparse
import json
import re
import sys
import warnings

warnings.filterwarnings("ignore", message="SOCKS support in urllib3.*")
from pathlib import Path

import httpx

from .httpclient import client_for
import yaml

from .config import Settings
from .credentials import load_api_key
from .extract import Article, extract_html, extract_pdf
from .fetch import fetch
from .index import Index, IndexEntry
from .obsidian import write_article
from .summarize import SummaryResult, summarize
from .utils import canonicalize_url, host_of, sha256, word_count


def _entry_from_row(entry: IndexEntry) -> dict:
    return {
        "url": entry.url,
        "title": entry.title,
        "path": entry.path,
        "status": entry.status,
        "saved_at": entry.saved_at,
        "words": entry.words,
        "images": entry.images,
        "source": entry.source,
    }


def cmd_save(args: argparse.Namespace) -> int:
    settings = Settings()
    settings.summary_enabled = bool(getattr(args, "summary", False)) and not args.no_summary
    settings.captured_at = getattr(args, "captured_at", None)
    settings.ensure_dirs()
    index = Index(settings.index_path)
    try:
        canonical = canonicalize_url(args.url)
        url_hash = sha256(canonical)
        existing = index.get(url_hash)
        existing_path = Path(existing.path) if existing else None
        if existing_path is not None and (
            not existing_path.resolve().is_relative_to(settings.articles_dir.resolve())
            or (settings.layout == "bundle" and existing_path.name != "index.md")
        ):
            existing_path = None
        if existing and existing_path and existing.status != "stub" and not args.refresh and existing_path.exists():
            payload = {
                "status": "duplicate",
                "title": existing.title,
                "path": existing.path,
                "saved_at": existing.saved_at,
            }
            if args.json:
                print(json.dumps(payload, ensure_ascii=False))
            else:
                print(f"已存在：{existing.title}")
                print(f"路径：{existing.path}")
            return 0

        fetched = fetch(canonical, settings)
        if not fetched.ok:
            article = Article(
                url=canonical,
                title=host_of(canonical) or "链接存根",
                site=host_of(canonical),
                error=fetched.error or f"HTTP {fetched.status_code}",
            )
            summary = SummaryResult(summary="", tags=["待整理"], source="none")
            written = write_article(
                article, summary, settings, note=args.note,
                target_path=existing_path,
            )
            index.upsert(
                IndexEntry(
                    url_hash=url_hash,
                    url=canonical,
                    final_url=fetched.final_url,
                    title=article.title,
                    path=str(written.path),
                    source=host_of(canonical),
                    status="stub",
                    saved_at=written.saved_at,
                    words=0,
                    images=0,
                )
            )
            if args.json:
                print(
                    json.dumps(
                        {
                            "status": "stub",
                            "title": article.title,
                            "path": str(written.path),
                            "error": article.error,
                        },
                        ensure_ascii=False,
                    )
                )
            else:
                print(f"抓取失败：{article.error}")
                print(f"已存根：{written.path}")
            return 1

        if fetched.is_pdf and fetched.content is not None:
            article = extract_pdf(fetched.content, fetched.final_url)
            pdf_content = fetched.content
        else:
            article = extract_html(fetched.text or "", fetched.final_url)
            pdf_content = None

        if article.error or len(article.text) < 40:
            article.error = article.error or "正文为空或过短"
            summary = SummaryResult(summary="", tags=["待整理"], source="none")
            written = write_article(
                article, summary, settings, note=args.note,
                target_path=existing_path,
            )
            index.upsert(
                IndexEntry(
                    url_hash=url_hash,
                    url=canonical,
                    final_url=fetched.final_url,
                    title=article.title,
                    path=str(written.path),
                    source=host_of(canonical),
                    status="stub",
                    saved_at=written.saved_at,
                    words=0,
                    images=0,
                )
            )
            if args.json:
                print(
                    json.dumps(
                        {
                            "status": "stub",
                            "title": article.title,
                            "path": str(written.path),
                            "error": article.error,
                        },
                        ensure_ascii=False,
                    )
                )
            else:
                print(f"抓取不完整：{article.error}")
                print(f"已存根：{written.path}")
            return 1

        summary = (SummaryResult(source="none") if settings.layout == "bundle" and not settings.summary_enabled
                   else summarize(article.title, article.text, article.tags, settings))
        written = write_article(
            article,
            summary,
            settings,
            note=args.note,
            pdf_content=pdf_content,
            target_path=existing_path if existing and (args.refresh or existing.status == "stub") else None,
        )
        if existing and existing_path and existing.status == "stub" and existing_path != written.path:
            try:
                existing_path.unlink(missing_ok=True)
            except OSError:
                pass
        index.upsert(
            IndexEntry(
                url_hash=url_hash,
                url=canonical,
                final_url=fetched.final_url,
                title=article.title,
                path=str(written.path),
                source=host_of(canonical),
                status="saved",
                saved_at=written.saved_at,
                words=word_count(article.text),
                images=written.images,
            )
        )
        payload = {
            "status": "saved",
            "title": article.title,
            "path": str(written.path),
            "words": word_count(article.text),
            "images": written.images,
            "summary_source": summary.source,
            "image_failures": len(written.image_failures),
        }
        if summary.error:
            payload["summary_error"] = summary.error
        if args.json:
            print(json.dumps(payload, ensure_ascii=False))
        else:
            print(f"已保存：{article.title}")
            print(f"路径：{written.path}")
            print(
                f"字数：{word_count(article.text)} · 图片：{written.images} · "
                f"摘要：{summary.source}"
            )
            if summary.error:
                print(f"摘要提示：{summary.error}")
            if written.image_failures:
                print(f"图片失败：{len(written.image_failures)} 张（已保留远程链接）")
        return 0
    finally:
        index.close()


def cmd_list(args: argparse.Namespace) -> int:
    settings = Settings()
    settings.ensure_dirs()
    index = Index(settings.index_path)
    try:
        rows = index.list(args.limit)
        if args.json:
            print(json.dumps([_entry_from_row(r) for r in rows], ensure_ascii=False))
            return 0
        for row in rows:
            print(f"{row.saved_at[:16]}  {row.title}")
            print(f"  {row.path}")
        return 0
    finally:
        index.close()


def cmd_show(args: argparse.Namespace) -> int:
    settings = Settings()
    settings.ensure_dirs()
    index = Index(settings.index_path)
    try:
        target = args.query
        entry = index.get(sha256(canonicalize_url(target))) if target.startswith("http") else None
        if entry is None:
            for row in index.list(1000):
                if target in row.path or target in row.title:
                    entry = row
                    break
        if entry is None:
            print("未找到")
            return 1
        print(f"{entry.title}\n{entry.path}\n{entry.url}")
        return 0
    finally:
        index.close()


def cmd_doctor(args: argparse.Namespace) -> int:
    settings = Settings()
    print("wxlink doctor")
    print(f"articles_dir: {settings.articles_dir} (exists={settings.articles_dir.exists()})")
    try:
        settings.ensure_dirs()
        print("articles_dir writable: yes")
    except Exception as exc:  # noqa: BLE001
        print(f"articles_dir writable: no ({exc})")
    print(f"index: {settings.index_path}")
    for module in ("httpx", "trafilatura", "bs4", "yaml", "pypdf", "markdownify"):
        try:
            __import__(module)
            print(f"dep {module}: ok")
        except Exception as exc:  # noqa: BLE001
            print(f"dep {module}: MISSING ({exc})")
    key, source = load_api_key()
    print(f"api key: {'configured' if key else 'missing'} ({source or 'none'})")
    print(f"api base: {settings.api_base} · model: {settings.model}")
    try:
        response = client_for("https://example.com", timeout=10).get("https://example.com")
        print(f"network: HTTP {response.status_code}")
    except Exception as exc:  # noqa: BLE001
        print(f"network: failed ({type(exc).__name__})")
    return 0


FILENAME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}_.+")
CAPTURE_FIELDS = ("schema", "kind", "capture_id", "title", "date", "captured_at")


def _frontmatter(text: str) -> dict | None:
    if not text.startswith("---"):
        return None
    parts = text.split("---", 2)
    if len(parts) != 3:
        return None
    try:
        data = yaml.safe_load(parts[1])
    except yaml.YAMLError:
        return None
    return data if isinstance(data, dict) else None


def cmd_verify(args: argparse.Namespace) -> int:
    root = Path(args.path).expanduser().resolve()
    if (root / "capture" / "notes").is_dir():
        root = root / "capture"
    errors: list[str] = []
    warnings: list[str] = []
    seen_capture: dict[str, str] = {}
    seen_link: dict[str, str] = {}
    count = 0

    for kind, pattern in (("note", "notes/**/*.md"), ("clip", "clips/**/*.md")):
        for path in sorted(root.glob(pattern)):
            if any(part.endswith(".assets") for part in path.parts):
                continue
            count += 1
            rel = path.relative_to(root).as_posix()
            if not FILENAME_RE.match(path.name):
                errors.append(f"{rel}: filename needs YYYY-MM-DDTHH-MM-SS_ prefix")
            if not re.search(r"_[0-9a-f]{8}$", path.stem):
                errors.append(f"{rel}: filename needs an 8-hex id suffix")
            try:
                text = path.read_text(encoding="utf-8")
            except OSError as exc:
                errors.append(f"{rel}: unreadable ({exc})")
                continue
            meta = _frontmatter(text)
            if meta is None:
                errors.append(f"{rel}: missing or invalid YAML frontmatter")
                continue
            for key in CAPTURE_FIELDS:
                if meta.get(key) in (None, ""):
                    errors.append(f"{rel}: missing {key}")
            if meta.get("kind") != kind:
                errors.append(f"{rel}: kind is {meta.get('kind')!r}, expected {kind!r}")
            if meta.get("schema") not in (1, None):
                warnings.append(f"{rel}: unexpected schema {meta.get('schema')!r}")
            identity_key = "capture_id" if kind == "note" else "link_id"
            identity = str(meta.get(identity_key) or "")
            if identity:
                target = seen_capture if kind == "note" else seen_link
                if identity in target:
                    errors.append(f"{rel}: duplicate {identity_key} also used by {target[identity]}")
                else:
                    target[identity] = rel
            if "file://" in text:
                errors.append(f"{rel}: absolute file:// link")
            for key in ("attachments", "links"):
                entries = meta.get(key) or []
                if not isinstance(entries, list):
                    errors.append(f"{rel}: {key} must be a list")
                    continue
                for index, entry in enumerate(entries):
                    if not isinstance(entry, dict):
                        errors.append(f"{rel}: {key}[{index}] must be an object")
                        continue
                    if key == "links" and entry.get("status") == "pending":
                        errors.append(f"{rel}: links[{index}] is still pending")
                    relative = entry.get("path")
                    if not relative:
                        continue
                    if Path(str(relative)).is_absolute():
                        errors.append(f"{rel}: {key}[{index}].path must be relative")
                        continue
                    if not (root / str(relative)).is_file():
                        errors.append(f"{rel}: {key}[{index}].path missing: {relative}")

    for path in sorted(root.rglob("*")):
        if path.is_file() and (path.name.endswith(".part") or ".stub." in path.name):
            errors.append(f"{path.relative_to(root).as_posix()}: temporary or stub file")

    payload = {"ok": not errors, "root": str(root), "files": count,
               "errors": errors, "warnings": warnings}
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"capture verify: {count} file(s), {len(errors)} error(s), {len(warnings)} warning(s)")
        for error in errors:
            print(f"  ERROR {error}")
        for warning in warnings:
            print(f"  WARN  {warning}")
    return 0 if not errors else 1


def cmd_reindex(args: argparse.Namespace) -> int:
    settings = Settings()
    settings.ensure_dirs()
    index = Index(settings.index_path)
    count = 0
    try:
        pattern = "*/*/index.md" if settings.layout == "bundle" else "*.md"
        for path in sorted(settings.articles_dir.glob(pattern)):
            try:
                text = path.read_text(encoding="utf-8")
                if not text.startswith("---"):
                    continue
                _, front, _ = text.split("---", 2)
                data = yaml.safe_load(front) or {}
                url = str(data.get("source_url") or "")
                if not url:
                    continue
                index.upsert(
                    IndexEntry(
                        url_hash=sha256(canonicalize_url(url)),
                        url=url,
                        final_url="",
                        title=str(data.get("title") or path.stem),
                        path=str(path),
                        source=host_of(url),
                        status=str(data.get("status") or "saved"),
                        saved_at=str(data.get("saved_at") or ""),
                        words=int(data.get("word_count") or 0),
                        images=0,
                    )
                )
                count += 1
            except Exception:
                continue
        print(f"reindexed: {count}")
        return 0
    finally:
        index.close()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="wxlink", description="Save links as Obsidian Markdown")
    sub = parser.add_subparsers(dest="command", required=True)

    save = sub.add_parser("save", help="保存一个链接")
    save.add_argument("url")
    save.add_argument("--note", default="", help="备注")
    save.add_argument("--captured-at", help="ISO timestamp of the captured message")
    save.add_argument("--refresh", action="store_true", help="已存在时重新抓取")
    save.add_argument("--summary", action="store_true", help="启用独立 AI 摘要")
    save.add_argument("--no-summary", action="store_true", help="不调用 AI 摘要")
    save.add_argument("--json", action="store_true", help="输出 JSON")
    save.set_defaults(func=cmd_save)

    listing = sub.add_parser("list", help="列出最近保存")
    listing.add_argument("--limit", type=int, default=20)
    listing.add_argument("--json", action="store_true")
    listing.set_defaults(func=cmd_list)

    show = sub.add_parser("show", help="按 URL 或路径片段查找")
    show.add_argument("query")
    show.set_defaults(func=cmd_show)

    doctor = sub.add_parser("doctor", help="自检")
    doctor.set_defaults(func=cmd_doctor)

    reindex = sub.add_parser("reindex", help="从文件重建索引")
    reindex.set_defaults(func=cmd_reindex)

    verify = sub.add_parser("verify", help="校验 capture 目录契约")
    verify.add_argument("path", help="workspace 或 capture 目录")
    verify.add_argument("--json", action="store_true")
    verify.set_defaults(func=cmd_verify)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except KeyboardInterrupt:
        return 130
    except Exception as exc:  # noqa: BLE001
        print(f"wxlink error: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
