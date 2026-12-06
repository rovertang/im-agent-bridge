from __future__ import annotations

import base64
import io
import re
from dataclasses import dataclass, field
from urllib.parse import urljoin

import trafilatura
from bs4 import BeautifulSoup
from markdownify import markdownify
from readability import Document

from .httpclient import client_for
from .utils import host_of


@dataclass
class Article:
    url: str
    title: str = ""
    author: str = ""
    published: str = ""
    site: str = ""
    description: str = ""
    tags: list[str] = field(default_factory=list)
    markdown: str = ""
    lang: str = "zh"
    source_type: str = "html"
    error: str = ""

    @property
    def text(self) -> str:
        text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", self.markdown)
        text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
        text = re.sub(r"[#>*_`~-]+", " ", text)
        return re.sub(r"\s+", " ", text).strip()


def _clean_title(value: str | None) -> str:
    value = re.sub(r"\s+", " ", (value or "")).strip()
    return value[:160]


def _normalize_date(value: str | None) -> str:
    if not value:
        return ""
    match = re.search(r"(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})", str(value))
    if match:
        return f"{int(match.group(1)):04d}-{int(match.group(2)):02d}-{int(match.group(3)):02d}"
    match = re.search(r"(\d{4})(\d{2})(\d{2})", str(value))
    if match:
        return f"{match.group(1)}-{match.group(2)}-{match.group(3)}"
    return ""


def _clean_markdown(md: str) -> str:
    md = md.replace("\r\n", "\n").replace("\r", "\n").replace("\u00a0", " ")
    md = md.replace("\u200b", "").replace("\ufeff", "")
    md = re.sub(r"[ \t]+\n", "\n", md)
    md = re.sub(r"\n{3,}", "\n\n", md)
    md = re.sub(r"^\s*[-*_]{3,}\s*$", "", md, flags=re.M)
    drop_patterns = (
        "预览时标签不可点",
        "微信扫一扫关注该公众号",
        "继续滑动看下一个",
        "轻触阅读原文",
        "向上滑动看下一个",
        "长按识别二维码关注",
    )
    md = "\n".join(
        line for line in md.splitlines() if not any(p in line for p in drop_patterns)
    )
    md = re.sub(r"\n{3,}", "\n\n", md)
    return md.strip()


def _meta_from_soup(soup: BeautifulSoup) -> dict[str, str]:
    def meta(*names: str) -> str:
        for name in names:
            tag = soup.find("meta", attrs={"property": name}) or soup.find(
                "meta", attrs={"name": name}
            )
            if tag and tag.get("content"):
                return str(tag["content"]).strip()
        return ""

    title = meta("og:title", "twitter:title") or (
        soup.title.get_text(strip=True) if soup.title else ""
    )
    return {
        "title": _clean_title(title),
        "author": meta("author", "article:author", "og:article:author"),
        "published": _normalize_date(
            meta("article:published_time", "datePublished", "publishdate", "pubdate")
        ),
        "site": meta("og:site_name", "application-name"),
        "description": meta("og:description", "description"),
        "image": meta("og:image", "twitter:image"),
    }


def _wechat_article(html: str, url: str) -> Article | None:
    soup = BeautifulSoup(html, "lxml")
    content = soup.select_one("#js_content") or soup.select_one(".rich_media_content")
    if content is None:
        return None
    meta = _meta_from_soup(soup)
    title_tag = soup.select_one("#activity-name")
    author_tag = soup.select_one("#js_name")
    date_tag = soup.select_one("#publish_time")

    for bad in content.select("script, style, svg, noscript"):
        bad.decompose()
    for img in content.find_all("img"):
        src = img.get("data-src") or img.get("src") or ""
        if src:
            img["src"] = urljoin(url, src)
        for attr in ("data-src", "data-original", "data-type"):
            if img.has_attr(attr):
                del img[attr]

    md = markdownify(str(content), heading_style="ATX", bullets="-")
    title = _clean_title(
        title_tag.get_text(" ", strip=True) if title_tag else meta["title"]
    )
    author = (
        author_tag.get_text(" ", strip=True)
        if author_tag
        else meta["author"]
    )
    published = _normalize_date(
        date_tag.get_text(" ", strip=True) if date_tag else meta["published"]
    )
    lang = "zh"
    return Article(
        url=url,
        title=title,
        author=re.sub(r"\s+", " ", author).strip(),
        published=published,
        site=meta["site"] or "微信公众号",
        description=meta["description"],
        markdown=_clean_markdown(md),
        lang=lang,
    )


def _generic_extract(html: str, url: str) -> Article:
    soup = BeautifulSoup(html, "lxml")
    meta = _meta_from_soup(soup)

    doc = trafilatura.extract_metadata(html, default_url=url)
    t_title = _clean_title(getattr(doc, "title", "") if doc else "")
    t_author = (getattr(doc, "author", "") if doc else "") or ""
    t_date = _normalize_date(getattr(doc, "date", "") if doc else "")
    t_site = (getattr(doc, "sitename", "") if doc else "") or ""
    t_desc = (getattr(doc, "description", "") if doc else "") or ""
    t_tags: list[str] = []
    if doc is not None:
        for attr in ("tags", "categories"):
            value = getattr(doc, attr, None) or []
            if isinstance(value, str):
                value = re.split(r"[,;]", value)
            t_tags.extend(str(v).strip() for v in value if str(v).strip())

    md = trafilatura.extract(
        html,
        url=url,
        output_format="markdown",
        include_images=True,
        include_links=True,
        include_tables=True,
        include_formatting=True,
        favor_recall=True,
        deduplicate=True,
    ) or ""

    if len(md.strip()) < 200:
        try:
            summary_html = Document(html).summary(html_partial=True)
            alt = markdownify(summary_html, heading_style="ATX", bullets="-")
            if len(alt.strip()) > len(md.strip()):
                md = alt
        except Exception:
            pass

    if len(md.strip()) < 120:
        node = soup.select_one("article") or soup.select_one("main")
        if node is None:
            candidates = soup.find_all("div")
            node = max(
                candidates,
                key=lambda d: len(d.get_text(" ", strip=True)),
                default=None,
            )
        if node is not None:
            for bad in node.select("script, style, nav, footer, aside, form"):
                bad.decompose()
            md = markdownify(str(node), heading_style="ATX", bullets="-")

    lang = (soup.html.get("lang") if soup.html else "") or "zh"
    lang = lang.split("-")[0].lower() or "zh"

    title = t_title or meta["title"]
    generic = {"home", "github", "untitled", "index", "首页"}
    if meta["title"] and (title.lower() in generic or len(title) < 4):
        title = meta["title"]
    return Article(
        url=url,
        title=title,
        author=re.sub(r"\s+", " ", t_author or meta["author"]).strip(),
        published=t_date or meta["published"],
        site=t_site or meta["site"] or host_of(url),
        description=t_desc or meta["description"],
        tags=t_tags,
        markdown=_clean_markdown(md),
        lang=lang,
    )


def _github_repo(url: str) -> Article | None:
    """Use the GitHub API for repo links so the note is the README, not the UI shell."""
    from urllib.parse import urlsplit

    parts = [p for p in urlsplit(url).path.split("/") if p]
    if len(parts) != 2:
        return None
    owner, repo = parts
    api = f"https://api.github.com/repos/{owner}/{repo}"
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "wxlink",
    }
    try:
        with client_for(api, timeout=20, headers=headers) as client:
            meta_resp = client.get(api)
            if meta_resp.status_code != 200:
                return None
            meta = meta_resp.json()
            readme_resp = client.get(f"{api}/readme")
            readme = ""
            if readme_resp.status_code == 200:
                payload = readme_resp.json()
                if payload.get("encoding") == "base64" and payload.get("content"):
                    readme = base64.b64decode(payload["content"]).decode("utf-8", errors="replace")
    except Exception:
        return None
    if not readme:
        return None
    full_name = meta.get("full_name") or f"{owner}/{repo}"
    description = meta.get("description") or ""
    stars = meta.get("stargazers_count")
    language = meta.get("language") or ""
    topics = meta.get("topics") or []
    lines = [f"# {full_name}", ""]
    if description:
        lines += [description, ""]
    facts = []
    if stars is not None:
        facts.append(f"Stars: {stars}")
    if language:
        facts.append(f"Language: {language}")
    if meta.get("license") and meta["license"].get("spdx_id"):
        facts.append(f"License: {meta['license']['spdx_id']}")
    if facts:
        lines += ["> " + " · ".join(facts), ""]
    lines.append(readme)
    published = str(meta.get("created_at") or "")[:10]
    return Article(
        url=url,
        title=full_name,
        author=owner,
        published=published,
        site="GitHub",
        description=description,
        tags=[str(t) for t in topics],
        markdown=_clean_markdown("\n".join(lines)),
        lang="en" if not re.search(r"[\u4e00-\u9fff]", readme) else "zh",
    )


def extract_html(html: str, url: str) -> Article:
    if host_of(url) in {"github.com", "www.github.com"}:
        gh = _github_repo(url)
        if gh is not None:
            return gh
    if host_of(url) == "mp.weixin.qq.com":
        article = _wechat_article(html, url)
        if article is not None and len(article.markdown) > 80:
            return article
    try:
        return _generic_extract(html, url)
    except Exception as exc:  # noqa: BLE001
        article = _wechat_article(html, url)
        if article is not None:
            article.error = f"generic extract failed: {exc}"
            return article
        return Article(url=url, title=host_of(url), error=f"extract failed: {exc}")


def extract_pdf(content: bytes, url: str) -> Article:
    from pypdf import PdfReader

    try:
        reader = PdfReader(io.BytesIO(content))
        chunks: list[str] = []
        for page in reader.pages[:80]:
            chunks.append(page.extract_text() or "")
        text = "\n\n".join(chunk.strip() for chunk in chunks if chunk.strip())
        meta = {}
        try:
            meta = reader.metadata or {}
        except Exception:
            pass
        title = _clean_title(str(meta.get("/Title") or ""))
        author = str(meta.get("/Author") or "").strip()
        markdown = _clean_markdown(text)
        if not title:
            first = next((line.strip() for line in text.splitlines() if line.strip()), "")
            title = _clean_title(first) or "PDF 文档"
        return Article(
            url=url,
            title=title,
            author=author,
            site=host_of(url),
            markdown=markdown,
            lang="zh",
            source_type="pdf",
        )
    except Exception as exc:  # noqa: BLE001
        return Article(
            url=url,
            title="PDF 文档",
            site=host_of(url),
            source_type="pdf",
            error=f"pdf extract failed: {exc}",
        )
