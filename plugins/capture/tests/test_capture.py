from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

from wxlink.capture import capture
from wxlink.cli import cmd_verify
from wxlink.extract import Article
from wxlink.fetch import Fetched


BASE_TIME = int(datetime.fromisoformat("2026-12-13T07:51:06+08:00").timestamp() * 1000)


def run(tmp_path: Path, **overrides) -> dict:
    message = {
        "protocolVersion": 1,
        "profile": "demo",
        "channel": "weixin",
        "scope": "sender",
        "id": "one",
        "receivedAt": BASE_TIME + 2000,
        "sentAt": BASE_TIME,
        "text": "",
        "attachments": [],
        "workspace": str(tmp_path / "workspace"),
        "profileDir": str(tmp_path / "profile"),
        "config": {"timezone": "Asia/Shanghai", "maxLinks": 10},
    }
    message.update(overrides)
    return capture(message)


def note_files(tmp_path: Path) -> list[Path]:
    return sorted((tmp_path / "workspace" / "capture" / "notes").rglob("*.md"))


def clip_files(tmp_path: Path) -> list[Path]:
    return sorted((tmp_path / "workspace" / "capture" / "clips").rglob("*.md"))


def test_text_and_file_replay(tmp_path):
    source = tmp_path / "original.bin"
    source.write_bytes(b"original bytes")
    result = run(
        tmp_path,
        text="  raw text\nsecond line  ",
        attachments=[{"kind": "file", "name": "../sample.bin", "path": str(source)}],
    )
    assert result["status"] == "ok"
    notes = note_files(tmp_path)
    assert len(notes) == 1
    note = notes[0]
    text = note.read_text()
    meta = yaml.safe_load(text.split("---", 2)[1])
    assert meta["kind"] == "note"
    assert meta["capture_id"]
    assert meta["date"]
    assert meta["captured_at"]
    assert meta["status"] == "ok"
    assert "  raw text\nsecond line  " in text
    assert "capture_id:" in text
    assert "kind: note" in text
    assert "2026-12-13" in note.name
    assert not (tmp_path / "workspace" / "memos").exists()
    asset = next((tmp_path / "workspace" / "capture").rglob("0-sample.bin"))
    assert asset.read_bytes() == b"original bytes"
    assert "attachments:" in text
    assert "/memos/" not in result["reply"]

    assert run(
        tmp_path,
        text="  raw text\nsecond line  ",
        attachments=[{"kind": "file", "name": "../sample.bin", "path": str(source)}],
    )["status"] == "ok"
    assert note.read_text().count("  raw text\nsecond line  ") == 1

    partial = run(
        tmp_path,
        id="two",
        sentAt=BASE_TIME + 1000,
        text="new text",
        attachments=[{"kind": "image", "name": "image.jpg", "error": "unavailable"}],
    )
    assert partial["status"] == "partial"
    assert len(note_files(tmp_path)) == 2
    assert "status: partial" in note_files(tmp_path)[1].read_text()


def test_link_success_and_duplicate(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "wxlink.clip.fetch",
        lambda url, settings, referer=None: Fetched(url, url, 200, "text/html", text="<html></html>"),
    )
    monkeypatch.setattr(
        "wxlink.clip.extract_html",
        lambda html, url: Article(
            url=url,
            title="测试文章",
            author="作者",
            site="示例站",
            markdown="# 测试文章\n\n" + "正文内容。" * 30,
        ),
    )
    result = run(tmp_path, text="https://example.com/article")
    assert result["status"] == "ok"
    clips = clip_files(tmp_path)
    assert len(clips) == 1
    clip = clips[0]
    body = clip.read_text()
    assert "kind: clip" in body
    assert "source_url: https://example.com/article" in body
    assert "## 原文" in body
    note = note_files(tmp_path)[0].read_text()
    assert "status: saved" in note
    assert "测试文章" in note
    assert "## 链接" in note

    duplicate = run(tmp_path, id="two", sentAt=BASE_TIME + 1000, text="https://example.com/article")
    assert duplicate["status"] == "ok"
    assert len(clip_files(tmp_path)) == 1
    assert "status: duplicate" in note_files(tmp_path)[1].read_text()


def test_link_failure_has_no_stub(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "wxlink.clip.fetch",
        lambda url, settings, referer=None: Fetched(url, url, 403, "text/html", error="HTTP 403"),
    )
    result = run(tmp_path, text="https://example.com/blocked")
    assert result["status"] == "partial"
    assert clip_files(tmp_path) == []
    note = note_files(tmp_path)[0].read_text()
    assert "status: failed" in note
    assert "HTTP 403" in note
    assert not list((tmp_path / "workspace" / "capture").rglob("*.stub*"))


def test_sent_time_names_file_but_capture_time_drives_state(tmp_path):
    sent = int(datetime.fromisoformat("2026-12-12T23:50:00+08:00").timestamp() * 1000)
    received = int(datetime.fromisoformat("2026-12-13T00:05:00+08:00").timestamp() * 1000)
    result = run(tmp_path, sentAt=sent, receivedAt=received, text="late message")
    assert result["status"] == "ok"
    note = note_files(tmp_path)[0]
    assert note.name.startswith("2026-12-12T23-50-00_")
    meta = yaml.safe_load(note.read_text().split("---", 2)[1])
    assert meta["date"].startswith("2026-12-12T23:50:00")
    sent_at = datetime.fromisoformat(meta["date"])
    captured_at = datetime.fromisoformat(meta["captured_at"])
    assert captured_at >= sent_at
    assert captured_at.date() >= sent_at.date()


def test_partial_link_is_repaired_on_retry(tmp_path, monkeypatch):
    calls = {"n": 0}

    def fake_fetch(url, settings, referer=None):
        calls["n"] += 1
        if calls["n"] == 1:
            return Fetched(url, url, 503, "text/html", error="HTTP 503")
        return Fetched(url, url, 200, "text/html", text="<html></html>")

    monkeypatch.setattr("wxlink.clip.fetch", fake_fetch)
    monkeypatch.setattr(
        "wxlink.clip.extract_html",
        lambda html, url: Article(url=url, title="修复后的文章", markdown="正文。" * 100),
    )
    first = run(tmp_path, text="https://example.com/repair")
    assert first["status"] == "partial"
    assert clip_files(tmp_path) == []
    note_path = note_files(tmp_path)[0]
    assert "status: failed" in note_path.read_text()

    before = yaml.safe_load(note_path.read_text().split("---", 2)[1])["captured_at"]
    second = run(tmp_path, text="https://example.com/repair")
    assert second["status"] == "ok"
    assert len(clip_files(tmp_path)) == 1
    meta = yaml.safe_load(note_path.read_text().split("---", 2)[1])
    assert meta["status"] == "ok"
    assert meta["captured_at"] == before
    assert meta["links"][0]["status"] == "saved"


def test_capture_module_does_not_import_the_summarizer():
    import subprocess
    import sys

    code = "import sys, wxlink.capture; print('wxlink.summarize' in sys.modules, 'wxlink.cli' in sys.modules)"
    output = subprocess.check_output([sys.executable, "-c", code], text=True).strip()
    assert output == "False False"


def test_capture_uses_no_ai(tmp_path, monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError("capture must not call the summarizer")

    monkeypatch.setattr("wxlink.summarize.summarize", forbidden)
    result = run(tmp_path, text="pure text")
    assert result["status"] == "ok"
    assert len(note_files(tmp_path)) == 1


def test_verify_reports_missing_assets(tmp_path):
    source = tmp_path / "original.bin"
    source.write_bytes(b"original bytes")
    assert run(
        tmp_path,
        text="hello",
        attachments=[{"kind": "file", "name": "sample.bin", "path": str(source)}],
    )["status"] == "ok"
    root = tmp_path / "workspace" / "capture"
    assert cmd_verify(SimpleNamespace(path=str(root), json=True)) == 0
    next(root.rglob("0-sample.bin")).unlink()
    assert cmd_verify(SimpleNamespace(path=str(root), json=True)) == 1


def test_workspace_is_required(tmp_path):
    with pytest.raises(ValueError, match="workspace"):
        capture({
            "protocolVersion": 1,
            "channel": "weixin",
            "profile": "demo",
            "scope": "sender",
            "id": "x",
            "receivedAt": BASE_TIME,
            "text": "hello",
            "attachments": [],
            "profileDir": str(tmp_path / "profile"),
            "config": {"timezone": "Asia/Shanghai"},
        })


def test_links_beyond_limit_are_recorded_but_not_fetched(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "wxlink.clip.fetch",
        lambda url, settings, referer=None: Fetched(url, url, 200, "text/html", text="<html></html>"),
    )
    monkeypatch.setattr(
        "wxlink.clip.extract_html",
        lambda html, url: Article(url=url, title=url, markdown="正文。" * 100),
    )
    result = run(
        tmp_path,
        text="https://example.com/a https://example.com/b",
        config={"timezone": "Asia/Shanghai", "maxLinks": 1},
    )
    assert result["status"] == "partial"
    note = note_files(tmp_path)[0].read_text()
    assert "status: skipped" in note
    assert "超出链接抓取数量" in note
