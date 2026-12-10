from pathlib import Path
from wxlink.capture import capture


def test_text_and_file_replay(tmp_path):
    source = tmp_path / "original.bin"
    source.write_bytes(b"original bytes")
    message = {
        "protocolVersion": 1, "profile": "demo", "channel": "weixin",
        "scope": "sender", "id": "one", "receivedAt": 1700000000000,
        "text": "  raw text\nsecond line  ", "attachments": [
            {"kind": "file", "name": "../sample.bin", "path": str(source)}
        ],
        "config": {
            "textDir": str(tmp_path / "text"), "mediaDir": str(tmp_path / "media"),
            "clipsDir": str(tmp_path / "clips"), "index": str(tmp_path / "state/index.sqlite")
        },
    }
    assert capture(message)["status"] == "ok"
    assert capture(message)["status"] == "ok"
    note = next((tmp_path / "text").glob("*.md"))
    assert note.read_text().count(message["text"]) == 1
    media = next((tmp_path / "media").rglob("*.bin"))
    assert media.read_bytes() == source.read_bytes()
    message["id"] = "two"
    message["receivedAt"] += 1000
    message["text"] = "new text"
    message["attachments"] = [{"kind": "image", "name": "image", "error": "unavailable"}]
    assert capture(message)["status"] == "partial"
    assert note.read_text().index("new text") < note.read_text().index("raw text")


def test_multiple_links_and_failure(tmp_path, monkeypatch):
    calls = []
    from wxlink import capture as module
    from wxlink import cli

    def fake_save(args):
        import json
        calls.append((args.url, args.no_summary))
        print(json.dumps({"status": "stub", "path": str(tmp_path / "stub.md")}))
        return 1

    monkeypatch.setattr(cli, "cmd_save", fake_save)
    result = module.capture({
        "protocolVersion": 1, "profile": "demo", "channel": "lark",
        "scope": "sender", "id": "one", "receivedAt": 1700000000000,
        "text": "Keep https://example.com/a and https://example.org/b",
        "config": {"textDir": str(tmp_path / "text"), "index": str(tmp_path / "state/index.sqlite")}
    })
    assert result["status"] == "partial"
    assert calls == [("https://example.com/a", True), ("https://example.org/b", True)]


def test_bundle_memos_complete_ordered_and_retryable(tmp_path, monkeypatch):
    from datetime import datetime
    from urllib.parse import unquote
    import re
    from wxlink import cli
    from wxlink.fetch import Fetched

    config = {
        "layout": "bundle", "textDir": str(tmp_path / "memos"),
        "clipsDir": str(tmp_path / "clips"), "index": str(tmp_path / "state/index.sqlite"),
        "timezone": "Asia/Shanghai", "summary": False,
    }
    image = tmp_path / "picture.png"
    image.write_bytes(b"original image")
    voice = tmp_path / "voice.silk"
    voice.write_bytes(b"original voice")
    calls = []

    def fake_fetch(url, settings):
        calls.append(url)
        if url.endswith("/failure") and calls.count(url) == 1:
            return Fetched(url, url, 503, "text/html", error="unavailable")
        html = '<html><head><meta property="og:title" content="测试文章"></head><body><article><p>' + "测试文章的文本。" * 30 + '</p></article></body></html>'
        return Fetched(url, url, 200, "text/html", text=html)

    monkeypatch.setattr(cli, "fetch", fake_fetch)
    monkeypatch.setattr(cli, "summarize", lambda *args: (_ for _ in ()).throw(AssertionError("summary called")))
    base = {"protocolVersion": 1, "channel": "weixin", "profile": "demo",
            "scope": "sender", "config": config,
            "receivedAt": int(datetime.fromisoformat("2026-12-07T01:00:00+08:00").timestamp() * 1000)}

    def message(identifier, clock, text="", attachments=None):
        return {**base, "id": identifier,
                "sentAt": int(datetime.fromisoformat(f"2026-12-06T{clock}+08:00").timestamp() * 1000),
                "text": text, "attachments": attachments or []}

    later = message("later", "15:00:00", "链接后的说明")
    assert capture(later)["status"] == "ok"
    first = message("first", "09:00:00", "  链接前的说明  ")
    assert capture(first)["status"] == "ok"
    mixed = message("mixed", "12:00:00", "参考 https://example.com/article 和 https://example.com/failure", [
        {"kind": "image", "name": "picture.png", "path": str(image)},
        {"kind": "voice", "name": "voice.silk", "path": str(voice)},
    ])
    partial = capture(mixed)
    assert partial["status"] == "partial"
    assert str(tmp_path) not in partial["reply"]
    assert "已记录 /memos/2026/1206.md" in partial["reply"]
    assert "/memos/2026/assets/1206/" in partial["reply"]
    assert "/clips/2026/1206-" in partial["reply"]
    memo = tmp_path / "memos/2026/1206.md"
    initial = memo.read_text()
    assert "抓取失败，已存根" in initial
    assert capture(mixed)["status"] == "ok"
    assert capture(mixed)["status"] == "ok"
    duplicate = message("duplicate", "16:00:00", "https://example.com/article")
    assert capture(duplicate)["status"] == "ok"
    content = memo.read_text()
    assert content.index("16:00:00") < content.index("15:00:00") < content.index("12:00:00") < content.index("09:00:00")
    assert "  链接前的说明  " in content
    assert content.count("## 12:00:00") == 1
    assert "抓取失败，已存根" not in content
    assert "已收集（重复链接）" in content
    assert calls.count("https://example.com/article") == 1
    assert content.count("https://example.com/article") == 2
    clips = list((tmp_path / "clips").glob("2026/1206-*/index.md"))
    assert len(clips) == 2
    for clip in clips:
        assert (clip.parent / "assets").is_dir()
        assert "summary:" not in clip.read_text()
        assert "tags:" not in clip.read_text()
    for ref in re.findall(r"\]\(([^)]+)\)", content):
        assert (memo.parent / unquote(ref)).exists()
    assert "![" in content
    assert next(memo.parent.glob("assets/1206/*picture.png")).read_bytes() == image.read_bytes()
    assert next(memo.parent.glob("assets/1206/*voice.silk")).read_bytes() == voice.read_bytes()
    assert not (tmp_path / "memos/2026/1207.md").exists()


def test_existing_ascending_memo_is_reordered_on_write(tmp_path):
    from datetime import datetime
    from wxlink.capture import MEMO_ENTRY, upsert_memo

    note = tmp_path / "memo.md"
    early, late, newest = "a" * 64, "b" * 64, "c" * 64
    morning = datetime.fromisoformat("2026-12-06T09:00:00+08:00")
    afternoon = datetime.fromisoformat("2026-12-06T15:00:00+08:00")
    evening = datetime.fromisoformat("2026-12-06T18:00:00+08:00")
    note.write_text(
        "# 日记\n\n"
        f"<!-- capture:{early} at:{morning.isoformat()} -->\n## 09:00:00\n\n早上\n<!-- /capture:{early} -->\n\n"
        "手工记录\n\n"
        f"<!-- capture:{late} at:{afternoon.isoformat()} -->\n## 15:00:00\n\n下午\n<!-- /capture:{late} -->\n\n"
        "结尾\n",
        encoding="utf-8",
    )

    upsert_memo(note, newest, evening, ["晚上"])
    upsert_memo(note, late, afternoon, ["下午更新"])
    content = note.read_text(encoding="utf-8")
    assert [match[1] for match in MEMO_ENTRY.finditer(content)] == [newest, late, early]
    assert content.startswith("# 日记\n\n")
    assert content.index("下午更新") < content.index("手工记录") < content.index("早上")
    assert content.endswith("结尾\n")
    assert content.count("下午") == 1


def test_capture_isolates_profiles_by_workspace_and_profile_dir(tmp_path):
    from datetime import datetime
    from wxlink.capture import capture

    def run(profile: str, text: str):
        ws = tmp_path / "workspaces" / profile
        pdir = tmp_path / "profiles" / profile
        return capture({
            "protocolVersion": 1,
            "channel": "weixin",
            "profile": profile,
            "scope": f"user-{profile}",
            "id": f"msg-{profile}",
            "receivedAt": int(datetime.fromisoformat("2026-12-10T23:00:00+08:00").timestamp() * 1000),
            "sentAt": int(datetime.fromisoformat("2026-12-10T23:00:00+08:00").timestamp() * 1000),
            "text": text,
            "attachments": [],
            "workspace": str(ws),
            "profileDir": str(pdir),
            "config": {"layout": "bundle", "timezone": "Asia/Shanghai", "organization": "daily"},
        })

    assert run("wx", "main memo")["status"] == "ok"
    assert run("wx-alt", "alt memo")["status"] == "ok"

    wx_memo = tmp_path / "workspaces/wx/memos/2026/1210.md"
    alt_memo = tmp_path / "workspaces/wx-alt/memos/2026/1210.md"
    assert "main memo" in wx_memo.read_text(encoding="utf-8")
    assert "alt memo" not in wx_memo.read_text(encoding="utf-8")
    assert "alt memo" in alt_memo.read_text(encoding="utf-8")
    assert "main memo" not in alt_memo.read_text(encoding="utf-8")
    assert list((tmp_path / "profiles/wx/capture-state/messages").glob("*.json"))
    assert list((tmp_path / "profiles/wx-alt/capture-state/messages").glob("*.json"))
