from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

import httpx

from .httpclient import client_for

from .config import Settings
from .credentials import load_api_key


@dataclass
class SummaryResult:
    summary: str = ""
    tags: list[str] = field(default_factory=list)
    source: str = "none"
    error: str = ""


def _clean_tags(tags: object) -> list[str]:
    result: list[str] = []
    if isinstance(tags, str):
        tags = re.split(r"[,，;；\s]+", tags)
    if not isinstance(tags, list):
        return result
    for tag in tags:
        value = re.sub(r"^#+", "", str(tag)).strip()
        value = value.replace("：", "-").replace(":", "-")
        value = re.sub(r"[^\w\u4e00-\u9fff/-]", "-", value)
        value = re.sub(r"-{2,}", "-", value).strip("-")
        value = re.sub(r"\s+", "-", value)
        if not value or len(value) > 12:
            continue
        if value in {"其他", "文章", "内容", "分享", "未分类"}:
            continue
        if value not in result:
            result.append(value)
        if len(result) >= 6:
            break
    return result


def _normalize_summary(value: object) -> str:
    if isinstance(value, list):
        lines = [str(item).strip() for item in value if str(item).strip()]
    else:
        lines = [line.strip() for line in str(value or "").splitlines() if line.strip()]
    if not lines:
        return ""
    fixed: list[str] = []
    for line in lines:
        line = re.sub(r"^[-*•·]\s*", "", line)
        if line:
            fixed.append(f"- {line}")
    return "\n".join(fixed)


def _extractive(article_text: str, known_tags: list[str]) -> SummaryResult:
    paragraphs = [
        p.strip()
        for p in re.split(r"\n\s*\n", article_text)
        if len(p.strip()) >= 40 and not p.strip().startswith("#")
    ]
    picked: list[str] = []
    total = 0
    for para in paragraphs:
        cleaned = re.sub(r"\s+", " ", para).strip()
        if cleaned in picked:
            continue
        picked.append(cleaned)
        total += len(cleaned)
        if total >= 320:
            break
    summary = "\n".join(f"- {p[:220]}" for p in picked[:3]) if picked else ""
    tags = _clean_tags(known_tags) or ["待整理"]
    return SummaryResult(
        summary=summary,
        tags=tags,
        source="extractive",
        error="" if summary else "no summary available",
    )


def summarize(
    title: str,
    article_text: str,
    known_tags: list[str],
    settings: Settings,
) -> SummaryResult:
    if not settings.summary_enabled:
        return _extractive(article_text, known_tags)

    key, _source = load_api_key()
    if not key:
        result = _extractive(article_text, known_tags)
        result.error = "no API key (WXLINK_API_KEY or Codex auth)"
        return result

    content = article_text[: settings.max_summary_chars]
    prompt = (
        f"标题：{title}\n\n"
        f"正文：\n{content}\n\n"
        "请阅读正文并输出 JSON，不要输出 Markdown 代码块，不要输出 JSON 以外的文字。\n"
        '格式：{"summary": "3-6 条要点，每条以 - 开头并换行，总字数 120-300 字", '
        '"tags": ["3-6 个具体的中文标签，每个不超过 10 字"]}\n'
        "要求：只依据正文，不编造；summary 用中文；标签要具体，避免“其他”“文章”“分享”。"
    )
    payload = {
        "model": settings.model,
        "messages": [
            {
                "role": "system",
                "content": "你是严谨的中文内容编辑，擅长提炼要点并打标签。只输出合法 JSON。",
            },
            {"role": "user", "content": prompt},
        ],
        "temperature": 0.2,
        "max_tokens": 900,
    }
    try:
        with client_for(
            f"{settings.api_base.rstrip('/')}/chat/completions",
            timeout=httpx.Timeout(60.0, connect=10.0),
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
            },
        ) as client:
            response = client.post(
                f"{settings.api_base.rstrip('/')}/chat/completions", json=payload
            )
            response.raise_for_status()
            data = response.json()
        raw = str(data["choices"][0]["message"].get("content") or "")
    except Exception as exc:  # noqa: BLE001
        result = _extractive(article_text, known_tags)
        result.error = f"summary API failed: {type(exc).__name__}"
        return result

    raw = raw.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        result = _extractive(article_text, known_tags)
        result.error = "summary API returned no JSON"
        return result
    try:
        parsed = json.loads(raw[start : end + 1], strict=False)
    except json.JSONDecodeError:
        result = _extractive(article_text, known_tags)
        result.error = "summary API returned invalid JSON"
        return result

    summary = _normalize_summary(parsed.get("summary"))
    tags = _clean_tags(parsed.get("tags"))
    if not summary:
        result = _extractive(article_text, known_tags)
        result.error = "summary API returned empty summary"
        return result
    if not tags:
        tags = _clean_tags(known_tags) or ["待整理"]
    return SummaryResult(summary=summary, tags=tags, source="ai")
