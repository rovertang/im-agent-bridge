import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.ideas import iter_ideas, save_idea, verify


CREATED = "2026-12-14T10:35:22+08:00"


class IdeasTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def test_save_uses_year_and_human_readable_filename(self):
        target = save_idea(
            title="不用 Script 的方式也挺好",
            body="我觉得这种方式也挺好。",
            created=CREATED,
            data_root=self.root / "data",
        )
        self.assertEqual(
            target.relative_to(self.root).as_posix(),
            "data/2026/20261214-103522-不用-Script-的方式也挺好.md",
        )
        text = target.read_text(encoding="utf-8")
        self.assertIn('title: "不用 Script 的方式也挺好"', text)
        self.assertIn("created: 2026-12-14T10:35:22+08:00", text)
        self.assertTrue(text.endswith("我觉得这种方式也挺好。\n"))

    def test_same_second_and_title_never_overwrite(self):
        first = save_idea(title="同一个标题", body="第一条", created=CREATED, data_root=self.root)
        second = save_idea(title="同一个标题", body="第二条", created=CREATED, data_root=self.root)
        self.assertEqual(first.name, "20261214-103522-同一个标题.md")
        self.assertEqual(second.name, "20261214-103522-同一个标题-02.md")
        self.assertIn("第一条", first.read_text(encoding="utf-8"))
        self.assertIn("第二条", second.read_text(encoding="utf-8"))

    def test_filename_is_sanitized_but_full_title_is_preserved(self):
        target = save_idea(
            title="脚本/数据：怎么放？", body="正文", created=CREATED, data_root=self.root,
        )
        self.assertNotIn("/", target.name)
        self.assertNotIn(":", target.name)
        self.assertIn('title: "脚本/数据：怎么放？"', target.read_text(encoding="utf-8"))

    def test_tags_only_appear_when_explicit(self):
        plain = save_idea(title="无标签", body="正文", created=CREATED, data_root=self.root)
        tagged = save_idea(
            title="有标签", body="正文", created="2026-12-15T10:35:22+08:00",
            tags=["AI", "AI", "工作"], data_root=self.root,
        )
        self.assertNotIn("tags:", plain.read_text(encoding="utf-8"))
        text = tagged.read_text(encoding="utf-8")
        self.assertEqual(text.count('  - "AI"'), 1)
        self.assertIn('  - "工作"', text)

    def test_list_and_verify_use_created_time(self):
        first = save_idea(title="第一条", body="正文", created=CREATED, data_root=self.root)
        save_idea(
            title="第二条", body="正文", created="2027-01-01T00:00:00+08:00",
            data_root=self.root,
        )
        rows = list(iter_ideas(self.root))
        self.assertEqual(rows[0][0], first)
        self.assertEqual(
            [row[1].strftime("%Y-%m-%d") for row in rows],
            ["2026-12-14", "2027-01-01"],
        )
        self.assertEqual(verify(self.root), [])

    def test_naive_created_time_is_rejected(self):
        with self.assertRaises(ValueError) as caught:
            save_idea(
                title="缺时区", body="正文", created="2026-12-14T10:35:22",
                data_root=self.root,
            )
        self.assertIn("timezone", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
