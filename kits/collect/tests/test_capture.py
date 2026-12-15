from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import unquote


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "capture.py"


class CaptureTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.data = self.root / "data"

    def run_raw(self, *args, content=b"", env=None, isolated=False, data_root=True, script=None):
        """Run the CLI in a subprocess. `isolated` adds -S, hiding site-packages."""
        command = [sys.executable, "-B"]
        if isolated:
            command.append("-S")
        command.append(str(script or SCRIPT))
        if data_root:
            command.extend(["--data-root", str(self.data)])
        command.extend(map(str, args))
        return subprocess.run(command, cwd=self.root, input=content, capture_output=True, env=env)

    def run_capture(self, *args, content=b"", expected_code=0, **options):
        process = self.run_raw(*args, content=content, **options)
        self.assertEqual(process.returncode, expected_code, process.stderr.decode())
        return json.loads(process.stdout) if process.stdout else None

    def test_excerpt_preserves_exact_original_after_summary(self):
        original = "  第一段，保留空格。\r\n\r\n第二段。\n".encode()
        result = self.run_capture("text", "--title", "会议摘录", "--source", "会议发言",
                                  "--overview-pending", content=original)
        self.assertEqual(result["status"], "overview_pending")
        self.run_capture("overview", result["path"], content="概览第一段与第二段。".encode())
        document = (self.data / result["path"]).read_bytes()
        self.assertTrue(document.endswith(original))
        self.assertIn("## 概览\n\n概览第一段与第二段。".encode(), document)
        self.assertLess(document.index("## 概览".encode()), document.index("## 原文".encode()))
        self.run_capture("overview", result["path"], content=b"duplicate", expected_code=2)
        self.assertEqual((self.data / result["path"]).read_bytes(), document)

    def test_short_excerpt_has_no_summary_block(self):
        result = self.run_capture("text", "--title", "一句话", content="保留原句。".encode())
        self.assertNotIn("## 概览", (self.data / result["path"]).read_text())

    def test_media_can_be_staged_then_saved_as_a_partial_batch(self):
        first = self.root / "original.tmp"
        first.write_bytes(b"\x89PNG\r\n\x1a\nfixture")
        staged = self.run_capture("stage", "--name", "第一张.png", first)
        draft = self.data / staged["items"][0]["path"]
        first.unlink()
        result = self.run_capture(
            "media", "images", "--name", "第一张.png", "--name", "第二张.jpg",
            draft, self.root / "missing",
        )
        self.assertEqual(result["status"], "partial")
        saved = self.data / result["items"][0]["path"]
        self.assertRegex(saved.name, r"^\d{8}-\d{6}-01-第一张\.png$")
        self.assertEqual(saved.read_bytes(), draft.read_bytes())
        self.assertEqual(result["items"][1]["status"], "failed")
        self.assertEqual(list(saved.parent.glob("*.md")), [])

    def test_document_links_to_preserved_original_and_extracted_text(self):
        original = self.root / "输入.txt"
        original.write_bytes("全文\r\n下一行。".encode())
        result = self.run_capture("document", "--name", "extracted.txt", original)
        self.assertEqual(result["status"], "overview_pending")
        index = self.data / result["path"]
        link = re.search(r"\[打开原件\]\((.+?)\)", index.read_text())[1]
        self.assertEqual((index.parent / unquote(link)).read_bytes(), original.read_bytes())
        self.assertIn("下一行", (self.data / result["extracted"]).read_text())

    def test_bridge_mixed_batch_preserves_order_after_temporary_files_disappear(self):
        payloads = {1: b"first image", 3: b"second image", 4: b"video", 5: "正文".encode()}
        records = [
            {"index": 1, "kind": "image", "name": "第一张.png", "result": "ok"},
            {"index": 2, "kind": "image", "name": "失败.jpg", "result": "failed", "error": "媒体下载 HTTP 403"},
            {"index": 3, "kind": "image", "name": "第二张.jpg", "result": "ok"},
            {"index": 4, "kind": "video", "name": "视频", "result": "ok"},
            {"index": 5, "kind": "file", "name": "文档.txt", "result": "ok"},
        ]
        files = []
        for record in records:
            if record["result"] == "ok":
                number = record["index"]
                source = self.root / f"temp-{number}{'.mp4' if number == 4 else '.tmp'}"
                source.write_bytes(payloads[number])
                record.update(path=str(source), size=source.stat().st_size)
                files.append(source)

        draft = self.run_capture("stage-weixin", content=json.dumps(records).encode())
        self.assertEqual(draft["status"], "partial")
        self.assertEqual([item["number"] for item in draft["items"]], [1, 2, 3, 4, 5])
        self.assertEqual(draft["items"][1]["reason"], "媒体下载 HTTP 403")
        self.assertEqual(draft["items"][3]["name"], "视频.mp4")
        for source in files:
            source.unlink()
        self.assertFalse((self.data / "images").exists())
        self.assertFalse((self.data / "videos").exists())
        self.assertFalse((self.data / "documents").exists())

        first, _, second, video, document = draft["items"]
        images = self.run_capture(
            "media", "images", "--name", first["name"], "--name", second["name"],
            self.data / first["path"], self.data / second["path"],
        )
        for item, number in zip(images["items"], (1, 3), strict=True):
            self.assertEqual((self.data / item["path"]).read_bytes(), payloads[number])
        saved_video = self.run_capture("media", "videos", "--name", video["name"], self.data / video["path"])
        self.assertEqual((self.data / saved_video["items"][0]["path"]).read_bytes(), payloads[4])
        saved_document = self.run_capture("document", "--name", document["name"], self.data / document["path"])
        self.assertEqual((self.data / saved_document["extracted"]).read_bytes(), payloads[5])

    def test_bridge_download_failure_never_uses_the_path(self):
        existing = self.root / "unused.png"
        existing.write_bytes(b"unused")
        records = [{"index": 1, "kind": "image", "name": "unused.png", "result": "failed", "path": str(existing)}]
        result = self.run_capture("stage-weixin", content=json.dumps(records).encode(), expected_code=2)
        self.assertEqual(result["status"], "failed")
        self.assertFalse(self.data.exists())

    def test_stage_attachments_accepts_bridge_payload_in_array_order(self):
        image = self.root / "a.jpg"
        image.write_bytes(b"first image")
        payload = [
            {"kind": "image", "name": "a.jpg", "path": str(image), "size": image.stat().st_size},
            {"kind": "image", "name": "b.jpg", "error": "下载超时"},
        ]
        result = self.run_capture("stage-attachments", content=json.dumps(payload).encode())
        self.assertEqual(result["status"], "partial")
        self.assertEqual([item["number"] for item in result["items"]], [1, 2])
        first, second = result["items"]
        self.assertEqual(first["status"], "staged")
        self.assertEqual(first["kind"], "image")
        self.assertEqual(second["status"], "failed")
        self.assertEqual(second["reason"], "下载超时")
        draft = self.data / first["path"]
        self.assertEqual(draft.read_bytes(), b"first image")
        self.assertEqual(draft.name, "01-a.jpg")

    def test_stage_weixin_alias_accepts_wx_alt_payload(self):
        image = self.root / "one.png"
        image.write_bytes(b"image")
        records = [
            {"index": 1, "kind": "image", "name": "one.png", "result": "ok", "path": str(image)},
            {"index": 2, "kind": "video", "name": "bad.mp4", "result": "failed", "error": "媒体下载 HTTP 403"},
        ]
        result = self.run_capture("stage-weixin", content=json.dumps(records).encode())
        self.assertEqual(result["status"], "partial")
        self.assertEqual([item["number"] for item in result["items"]], [1, 2])
        self.assertEqual(result["items"][0]["status"], "staged")
        self.assertEqual(result["items"][1]["reason"], "媒体下载 HTTP 403")

    def test_voice_attachment_stages_and_archives_into_voices(self):
        payload_bytes = b"#!SILK_V3" + b"\x00" * 16
        voice = self.root / "voice.silk"
        voice.write_bytes(payload_bytes)
        records = [{"index": 1, "kind": "voice", "name": "voice.silk", "result": "ok", "path": str(voice)}]
        staged = self.run_capture("stage-attachments", content=json.dumps(records).encode())
        self.assertEqual(staged["status"], "staged")
        self.assertEqual(staged["items"][0]["kind"], "voice")
        draft = self.data / staged["items"][0]["path"]
        voice.unlink()
        result = self.run_capture("media", "voices", "--name", "语音.silk", draft)
        self.assertEqual(result["status"], "saved")
        saved = self.data / result["items"][0]["path"]
        self.assertTrue(saved.is_relative_to(self.data / "voices"))
        self.assertEqual(saved.read_bytes(), payload_bytes)

    def test_unsupported_attachment_kind_is_reported_not_archived(self):
        audio = self.root / "clip.mp3"
        audio.write_bytes(b"ID3")
        records = [{"index": 1, "kind": "audio", "name": "clip.mp3", "path": str(audio), "result": "ok"}]
        result = self.run_capture("stage-attachments", content=json.dumps(records).encode(), expected_code=2)
        self.assertEqual(result["status"], "failed")
        self.assertIn("图片、视频、语音和文档", result["items"][0]["reason"])

    def test_link_without_wxlink_reports_the_optional_dependency(self):
        home = self.root / "home"
        home.mkdir()
        env = {
            "HOME": str(home),
            "LARK_CHANNEL_HOME": str(home / "bridge"),
            "PATH": "",
            "PYTHONIOENCODING": "utf-8",
        }
        process = self.run_raw("link", "https://example.invalid/article", env=env, isolated=True)
        self.assertEqual(process.returncode, 2)
        message = process.stderr.decode()
        self.assertIn("wxlink", message)
        self.assertIn("只支持保存链接与附件", message)
        self.assertFalse(self.data.exists())
        # Nothing else depends on wxlink: offline text still archives normally.
        saved = self.run_capture("text", "--title", "离线摘录", content="正文".encode(), env=env, isolated=True)
        self.assertEqual(saved["status"], "saved")

    def test_default_paths_are_workspace_relative(self):
        module = self.root / "kits" / "collect"
        (module / "scripts").mkdir(parents=True)
        script = module / "scripts" / "capture.py"
        shutil.copyfile(SCRIPT, script)
        env = {**os.environ, "LARK_CHANNEL_WORKSPACE": str(self.root)}
        env.pop("LARK_CHANNEL_KIT_COLLECT_REEXEC", None)

        saved = self.run_raw("text", "--title", "路径约定", content="正文".encode(),
                             env=env, script=script, data_root=False)
        receipt = json.loads(saved.stdout)
        self.assertRegex(receipt["path"], r"^kits/collect/data/texts/\d{4}/\d{8}-\d{6}-路径约定\.md$")
        self.assertTrue((self.root / receipt["path"]).is_file())

        attachment = self.root / "a.jpg"
        attachment.write_bytes(b"image")
        payload = [{"kind": "image", "name": "a.jpg", "path": str(attachment), "size": 5}]
        staged = self.run_raw("stage-attachments", content=json.dumps(payload).encode(),
                              env=env, script=script, data_root=False)
        item = json.loads(staged.stdout)["items"][0]
        self.assertRegex(item["path"], r"^inbox/collect/draft-[^/]+/01-a\.jpg$")
        self.assertEqual((self.root / item["path"]).read_bytes(), b"image")

    def test_media_retry_reuses_successful_files_from_a_partial_batch(self):
        image = self.root / "same.jpg"
        image.write_bytes(b"image")
        missing = self.root / "second.jpg"
        first = self.run_capture("media", "images", image, missing)
        self.assertEqual(first["status"], "partial")
        missing.write_bytes(b"second image")
        retry = self.run_capture("media", "images", image, missing)
        self.assertEqual(retry["status"], "saved")
        self.assertEqual(first["items"][0]["path"], retry["items"][0]["path"])
        self.assertTrue(retry["items"][0]["reused"])
        self.assertEqual(len(list((self.data / "images").rglob("*.jpg"))), 2)

    def test_concurrent_video_retries_publish_once(self):
        video = self.root / "sample.mp4"
        video.write_bytes(b"video")
        command = ("media", "videos", video)
        with ThreadPoolExecutor(max_workers=2) as executor:
            first, second = list(executor.map(lambda _: self.run_capture(*command), range(2)))
        self.assertEqual(first["items"][0]["path"], second["items"][0]["path"])
        self.assertEqual(sum(item["items"][0].get("reused", False) for item in (first, second)), 1)
        self.assertEqual(len(list((self.data / "videos").rglob("*.mp4"))), 1)

    def test_document_retry_keeps_completed_overview(self):
        document = self.root / "doc.txt"
        document.write_text("原文", encoding="utf-8")
        first = self.run_capture("document", document)
        self.run_capture("overview", first["path"], content="概览".encode())
        record = self.data / first["path"]
        before = record.read_bytes()
        retry = self.run_capture("document", document, "--title", "别名")
        self.assertTrue(retry["reused"])
        self.assertEqual(retry["status"], "saved")
        self.assertEqual(retry["path"], first["path"])
        self.assertEqual(retry["extracted"], first["extracted"])
        self.assertEqual(record.read_bytes(), before)
        self.assertEqual(len(list((self.data / "documents").rglob("index.md"))), 1)

    def test_identical_attachments_from_distinct_drafts_save_separately(self):
        original = self.root / "sample.jpg"
        original.write_bytes(b"image")
        drafts = [self.run_capture("stage", original)["items"][0]["path"] for _ in range(2)]
        result = self.run_capture(
            "media", "images", "--name", original.name, "--name", original.name,
            *(self.data / path for path in drafts),
        )
        self.assertEqual(result["status"], "saved")
        self.assertEqual(len({item["path"] for item in result["items"]}), 2)

    def test_unreadable_document_still_archives_original(self):
        original = self.root / "broken.pdf"
        original.write_bytes(b"broken fixture")
        result = self.run_capture("document", original)
        index = self.data / result["path"]
        self.assertEqual(result["status"], "original_only")
        self.assertIn("原件", index.read_text())
        self.assertEqual((index.parent / original.name).read_bytes(), original.read_bytes())


if __name__ == "__main__":
    unittest.main()
