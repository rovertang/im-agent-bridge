from __future__ import annotations

import os
import ipaddress
import socket
from urllib.parse import urlsplit

import httpx

PROXY_ENV_ORDER = (
    "WXLINK_PROXY",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
)


def proxy_url() -> str | None:
    for key in PROXY_ENV_ORDER:
        value = os.environ.get(key, "").strip()
        if value:
            return value
    return None


def is_local_host(host: str | None) -> bool:
    if not host:
        return False
    host = host.lower()
    return (
        host in {"localhost", "127.0.0.1", "::1"}
        or host.endswith(".local")
        or host.startswith("127.")
    )


def client_for(url: str, **kwargs: object) -> httpx.Client:
    """Build a client that avoids httpx's NO_PROXY IPv6 parsing bug."""
    kwargs.setdefault("trust_env", False)
    if not is_local_host(urlsplit(url).hostname):
        proxy = proxy_url()
        if proxy:
            kwargs.setdefault("proxy", proxy)
    return httpx.Client(**kwargs)


def public_request(request: httpx.Request) -> None:
    """Validate public URL destinations, including redirect and image requests."""
    url = request.url
    if url.scheme not in ("http", "https") or not url.host or url.username or url.password:
        raise ValueError("Unsupported public URL")
    try:
        addresses = socket.getaddrinfo(url.host, url.port or (443 if url.scheme == "https" else 80),
                                       type=socket.SOCK_STREAM)
    except OSError as exc:
        raise ValueError("URL host could not be resolved") from exc
    if not addresses or any(not ipaddress.ip_address(item[4][0]).is_global for item in addresses):
        raise ValueError("URL must resolve to public addresses")
