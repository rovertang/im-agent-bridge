import json
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts import readers, schedules


TASK = {
    "title": "综合日报",
    "period": "previous-day",
    "cron": "0 7 * * *",
    "steps": [
        {
            "id": "todos",
            "module": "todos",
            "title": "待办",
            "instruction": "列出报告日到期和仍逾期的待办。",
            "optional": True,
        },
    ],
}


def write_task(root, task_id, task, *, json_block=True):
    directory = Path(root) / task_id
    directory.mkdir(parents=True, exist_ok=True)
    if json_block:
        text = f"# {task_id}\n\n```json\n{json.dumps(task, ensure_ascii=False, indent=2)}\n```\n"
    else:
        text = f"# {task_id}\n\n没有 JSON 配置。\n"
    (directory / "task.md").write_text(text, encoding="utf-8")


class TemporaryRootTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)


class TaskDefinitionTests(TemporaryRootTest):
    def test_shipped_templates_are_valid(self):
        data = Path(__file__).resolve().parents[1] / "data"
        for task_id in ("daily-review", "monthly-review"):
            task = schedules.task_definition(data, task_id)
            self.assertEqual(
                [step["module"] for step in task["steps"]],
                ["todos", "ledger", "ideas", "collect"],
            )

    def test_valid_task_is_returned(self):
        write_task(self.root, "daily-review", TASK)
        task = schedules.task_definition(self.root, "daily-review")
        self.assertEqual(task["title"], "综合日报")
        self.assertEqual(task["steps"][0]["id"], "todos")

    def test_missing_json_block_is_rejected(self):
        write_task(self.root, "daily-review", TASK, json_block=False)
        with self.assertRaises(ValueError) as caught:
            schedules.task_definition(self.root, "daily-review")
        self.assertIn("JSON", str(caught.exception))

    def test_invalid_period_is_rejected(self):
        write_task(self.root, "daily-review", dict(TASK, period="weekly"))
        with self.assertRaises(ValueError):
            schedules.task_definition(self.root, "daily-review")

    def test_duplicate_step_ids_are_rejected(self):
        step = TASK["steps"][0]
        write_task(self.root, "daily-review", dict(TASK, steps=[step, dict(step)]))
        with self.assertRaises(ValueError) as caught:
            schedules.task_definition(self.root, "daily-review")
        self.assertIn("重复", str(caught.exception))

    def test_unknown_module_needs_a_public_command(self):
        step = dict(TASK["steps"][0], id="notes", module="notes")
        write_task(self.root, "daily-review", dict(TASK, steps=[step]))
        with self.assertRaises(ValueError):
            schedules.task_definition(self.root, "daily-review")
        step["command"] = ["python3", "kits/notes/scripts/notes.py", "list"]
        write_task(self.root, "daily-review", dict(TASK, steps=[step]))
        task = schedules.task_definition(self.root, "daily-review")
        self.assertEqual(task["steps"][0]["command"][-1], "list")


class ReportPeriodTests(unittest.TestCase):
    def test_previous_day_mid_month(self):
        period = schedules.report_period("previous-day", date(2026, 12, 15))
        self.assertEqual(period["key"], "2026-12-14")
        self.assertEqual(period["start"], "2026-12-14")
        self.assertEqual(period["end_exclusive"], "2026-12-15")
        self.assertEqual(period["anchor"], "2026-12-15")

    def test_previous_day_crosses_month_and_year_boundary(self):
        period = schedules.report_period("previous-day", date(2026, 1, 1))
        self.assertEqual(period["key"], "2025-12-31")
        self.assertEqual(period["start"], "2025-12-31")
        self.assertEqual(period["end_exclusive"], "2026-01-01")

    def test_previous_month_crosses_year_boundary(self):
        period = schedules.report_period("previous-month", date(2026, 1, 15))
        self.assertEqual(period["key"], "2025-12")
        self.assertEqual(period["start"], "2025-12-01")
        self.assertEqual(period["end_exclusive"], "2026-01-01")

    def test_previous_month_on_first_day(self):
        period = schedules.report_period("previous-month", date(2026, 3, 1))
        self.assertEqual(period["key"], "2026-02")
        self.assertEqual(period["start"], "2026-02-01")
        self.assertEqual(period["end_exclusive"], "2026-03-01")

    def test_previous_month_handles_leap_february(self):
        period = schedules.report_period("previous-month", date(2024, 3, 31))
        self.assertEqual(period["key"], "2024-02")
        self.assertEqual(period["start"], "2024-02-01")
        self.assertEqual(period["end_exclusive"], "2024-03-01")

    def test_unknown_period_is_rejected(self):
        with self.assertRaises(ValueError):
            schedules.report_period("weekly", date(2026, 12, 15))


class ReaderUnavailableTests(TemporaryRootTest):
    def setUp(self):
        super().setUp()
        self.period = schedules.report_period("previous-day", date(2026, 12, 15))
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()

    def test_missing_kits_degrade_to_unavailable(self):
        for kit_id in ("ideas", "ledger", "todos", "collect"):
            result = readers.READERS[kit_id](self.workspace, self.period)
            self.assertEqual(result["status"], "unavailable", kit_id)
            self.assertEqual(result["count"], 0, kit_id)
            self.assertEqual(result["items"], [], kit_id)
            self.assertIn(f"kits/{kit_id}", result["reason"], kit_id)

    def test_installed_kit_without_entry_point_is_unavailable(self):
        kit = self.workspace / "kits" / "ideas"
        kit.mkdir(parents=True)
        (kit / "AGENTS.md").write_text("# 记想法\n", encoding="utf-8")
        result = readers.ideas(self.workspace, self.period)
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["count"], 0)

    def test_missing_kit_does_not_raise_in_read_step(self):
        step = {"id": "ideas", "module": "ideas", "title": "想法",
                "instruction": "逐条提炼想法。", "optional": True}
        with mock.patch.object(schedules, "WORKSPACE_ROOT", self.workspace):
            result = schedules.read_step(step, self.period)
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["reason"], "能力包未安装")
        self.assertEqual(result["data"], {"count": 0, "items": []})

    def test_collect_reader_reads_kit_data_layout(self):
        kit = self.workspace / "kits" / "collect"
        (kit / "data" / "texts" / "2026").mkdir(parents=True)
        (kit / "AGENTS.md").write_text("# 收集\n", encoding="utf-8")
        note = kit / "data" / "texts" / "2026" / "20261214-103522-标题.md"
        note.write_text(
            "# 标题\n\n## 概览\n\n一段概览。\n\n<!-- capture:overview-end -->\n\n## 原文\n\n正文。\n",
            encoding="utf-8",
        )
        result = readers.collect(self.workspace, self.period)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["count"], 1)
        self.assertEqual(
            result["items"][0]["path"],
            "kits/collect/data/texts/2026/20261214-103522-标题.md",
        )
        self.assertEqual(result["items"][0]["overview"], "一段概览。")

    def test_collect_reader_without_records_is_empty(self):
        kit = self.workspace / "kits" / "collect"
        (kit / "data").mkdir(parents=True)
        (kit / "AGENTS.md").write_text("# 收集\n", encoding="utf-8")
        result = readers.collect(self.workspace, self.period)
        self.assertEqual(result["status"], "empty")
        self.assertEqual(result["count"], 0)


class ReportFlowTests(TemporaryRootTest):
    def setUp(self):
        super().setUp()
        self.workspace = self.root / "workspace"
        self.data = self.workspace / "kits" / "schedules" / "data"
        write_task(self.data, "daily-review", TASK)
        self.task = schedules.task_definition(self.data, "daily-review")

    def test_prepare_and_publish_mark_missing_kits(self):
        with mock.patch.object(schedules, "WORKSPACE_ROOT", self.workspace):
            prepared = schedules.prepare(
                self.data, "daily-review", self.task, date(2026, 12, 15), False,
            )
            self.assertEqual(prepared["status"], "prepared")
            self.assertEqual(
                prepared["input"],
                "kits/schedules/data/daily-review/2026/.2026-12-14.pending.json",
            )
            self.assertEqual(prepared["steps"], [{"id": "todos", "status": "unavailable"}])
            draft = self.data / "daily-review" / "2026" / ".2026-12-14.pending.json"
            snapshot = json.loads(draft.read_text(encoding="utf-8"))
            self.assertEqual(snapshot["steps"][0]["data"]["count"], 0)
            report = schedules.publish(self.data, "daily-review", "2026-12-14", {
                "receipt": prepared["receipt"],
                "summary": "昨日概览。",
                "sections": {},
            })
        self.assertEqual(report["status"], "saved")
        self.assertEqual(
            report["path"], "kits/schedules/data/daily-review/2026/2026-12-14.md",
        )
        text = (self.data / "daily-review" / "2026" / "2026-12-14.md").read_text(encoding="utf-8")
        self.assertIn("## 待办", text)
        self.assertIn("能力包未安装，已跳过。", text)
        self.assertFalse(draft.exists())

    def test_publish_writes_sections_for_read_records(self):
        task = dict(TASK, steps=[{
            "id": "collect",
            "module": "collect",
            "title": "收集",
            "instruction": "列出本期收集。",
            "optional": True,
        }])
        write_task(self.data, "collect-review", task)
        loaded = schedules.task_definition(self.data, "collect-review")
        kit = self.workspace / "kits" / "collect"
        (kit / "data" / "texts" / "2026").mkdir(parents=True)
        (kit / "AGENTS.md").write_text("# 收集\n", encoding="utf-8")
        note = kit / "data" / "texts" / "2026" / "20261214-090000-摘录.md"
        note.write_text("# 摘录\n\n正文。\n", encoding="utf-8")
        section = "- 摘录（kits/collect/data/texts/2026/20261214-090000-摘录.md）"
        with mock.patch.object(schedules, "WORKSPACE_ROOT", self.workspace):
            prepared = schedules.prepare(
                self.data, "collect-review", loaded, date(2026, 12, 15), False,
            )
            self.assertEqual(prepared["steps"], [{"id": "collect", "status": "ok"}])
            report = schedules.publish(self.data, "collect-review", "2026-12-14", {
                "receipt": prepared["receipt"],
                "summary": "本期共收集 1 条。",
                "sections": {"collect": section},
            })
        self.assertEqual(report["status"], "saved")
        text = (self.data / "collect-review" / "2026" / "2026-12-14.md").read_text(encoding="utf-8")
        self.assertIn(section, text)
        self.assertIn("本期共收集 1 条。", report["reply"])
