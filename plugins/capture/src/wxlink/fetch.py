from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit

import httpx

from .httpclient import client_for, public_request

from .config import USER_AGENT, Settings
from .utils import host_of


@dataclass
class Fetched:
    requested_url: str
    final_url: str
    status_code: int
    content_type: str
    text: str | None = None
    content: bytes | None = None
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.error is None and 200 <= self.status_code < 300

    @property
    def is_pdf(self) -> bool:
        return "application/pdf" in self.content_type or self.final_url.lower().endswith(".pdf")

    @property
    def is_image(self) -> bool:
        return self.content_type.startswith("image/")


def _decode_html(raw: bytes, content_type: str) -> str:
    charset = None
    match = re.search(r"charset=([\w-]+)", content_type or "", re.I)
    if match:
        charset = match.group(1)
    if not charset:
        head = raw[:4096].decode("ascii", errors="ignore")
        match = re.search(r'<meta[^>]+charset=["\']?([\w-]+)', head, re.I)
        if match:
            charset = match.group(1)
    candidates = [charset, "utf-8", "gb18030", "big5"]
    for enc in candidates:
        if not enc:
            continue
        try:
            return raw.decode(enc)
        except (LookupError, UnicodeDecodeError):
            continue
    try:
        from charset_normalizer import from_bytes

        best = from_bytes(raw).best()
        if best is not None:
            return str(best)
    except Exception:
        pass
    return raw.decode("utf-8", errors="replace")


def fetch(url: str, settings: Settings, referer: str | None = None) -> Fetched:
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.8,*/*;q=0.5",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    if referer:
        headers["Referer"] = referer
    elif host_of(url) == "mp.weixin.qq.com":
        headers["Referer"] = "https://mp.weixin.qq.com/"

    timeout = httpx.Timeout(settings.timeout, connect=10.0)
    try:
        with client_for(
            url,
            follow_redirects=True,
            event_hooks={"request": [public_request]},
            timeout=timeout,
            headers=headers,
        ) as client:
            with client.stream("GET", url) as response:
                final_url = str(response.url)
                ctype = (response.headers.get("content-type") or "").split(";")[0].strip().lower()
                length = response.headers.get("content-length")
                if length and int(length) > settings.max_bytes:
                    return Fetched(
                        url,
                        final_url,
                        response.status_code,
                        ctype,
                        error=f"response too large: {length} bytes",
                    )
                raw = bytearray()
                for chunk in response.iter_bytes():
                    raw.extend(chunk)
                    if len(raw) > settings.max_bytes:
                        return Fetched(
                            url,
                            final_url,
                            response.status_code,
                            ctype,
                            error=f"response exceeded {settings.max_bytes} bytes",
                        )
                content = bytes(raw)
                if response.status_code >= 400:
                    return Fetched(
                        url,
                        final_url,
                        response.status_code,
                        ctype,
                        error=f"HTTP {response.status_code}",
                    )
                if ctype.startswith("text/") or "html" in ctype or "xml" in ctype or not ctype:
                    return Fetched(
                        url,
                        final_url,
                        response.status_code,
                        ctype,
                        text=_decode_html(content, response.headers.get("content-type", "")),
                    )
                return Fetched(url, final_url, response.status_code, ctype, content=content)
    except httpx.HTTPError as exc:
        return Fetched(url, url, 0, "", error=f"{type(exc).__name__}: {exc}")
    except Exception as exc:  # noqa: BLE001
        return Fetched(url, url, 0, "", error=f"{type(exc).__name__}: {exc}")


def absolute_url(base: str, maybe_relative: str) -> str:
    return urljoin(base, maybe_relative.strip())
