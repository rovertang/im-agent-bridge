import os
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.todos import SHANGHAI, BridgeScheduler, TodoService


class FakeScheduler:
    def __init__(self):
        self.entries: dict[str, dict] = {}
        self.removed: list[str] = []
        self.fail_next_add = False
        self.fail_remove = False
        self.counter = 0

    def add(self, *, reminder_id, todo_id, title, remind_at):
        if self.fail_next_add:
            self.fail_next_add = False
            raise ValueError("schedule capacity reached")
        self.counter += 1
        schedule_id = f"sch_{self.counter:08x}"
        self.entries[schedule_id] = {
            "reminder_id": reminder_id,
            "todo_id": todo_id,
            "title": title,
            "remind_at": remind_at,
        }
        return schedule_id

    def remove(self, schedule_id):
        if self.fail_remove:
            raise ValueError("remove failed")
        self.entries.pop(schedule_id, None)
        self.removed.append(schedule_id)


def fixed(value="2026-12-14T10:00:00+08:00"):
    moment = datetime.fromisoformat(value).astimezone(SHANGHAI)
    return lambda: moment


class TodosTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def service(self, scheduler=None, now=None):
        return TodoService(
            self.root / "data", scheduler=scheduler or FakeScheduler(), now=now or fixed()
        )

    def test_undated_todo_has_no_reminder_and_exports_markdown(self):
        scheduler = FakeScheduler()
        todos = self.service(scheduler)
        todo, failures = todos.add(title="整理会议记录", category="工作")
        self.assertEqual(failures, [])
        self.assertEqual(todo.due_at, "")
        self.assertEqual(todos._reminders(todo.id), [])
        self.assertEqual(scheduler.entries, {})
        self.assertIn(
            todo.title, (self.root / "data" / "todos.md").read_text(encoding="utf-8")
        )

    def test_date_only_defaults_to_eight_oclock_reminder(self):
        scheduler = FakeScheduler()
        todos = self.service(scheduler)
        todo, failures = todos.add(title="买火车票", category="购物", due_date="2026-12-15")
        self.assertEqual(failures, [])
        self.assertEqual(todo.all_day, 1)
        reminder = todos._reminders(todo.id)[0]
        self.assertEqual(reminder.remind_at, "2026-12-15T08:00:00+08:00")
        self.assertEqual(reminder.cron, "0 8 15 12 *")
        self.assertEqual(reminder.status, "scheduled")
        self.assertIn(reminder.bridge_schedule_id, scheduler.entries)

    def test_explicit_reminders_replace_default(self):
        scheduler = FakeScheduler()
        todos = self.service(scheduler)
        todo, failures = todos.add(
            title="与客户沟通", due="2026-12-15T15:00:00+08:00",
            remind_at=["2026-12-15T14:50:00+08:00", "2026-12-15T15:00:00+08:00"],
        )
        self.assertEqual(failures, [])
        self.assertEqual(
            [item.remind_at for item in todos._reminders(todo.id)],
            ["2026-12-15T14:50:00+08:00", "2026-12-15T15:00:00+08:00"],
        )
        self.assertEqual(len(scheduler.entries), 2)

    def test_completion_removes_schedule_and_writes_history(self):
        scheduler = FakeScheduler()
        todos = self.service(scheduler)
        todo, _ = todos.add(title="买票", due_date="2026-12-15")
        schedule_id = todos._reminders(todo.id)[0].bridge_schedule_id
        completed, failures = todos.close(todo.id, "completed")
        self.assertEqual(failures, [])
        self.assertEqual(completed.status, "completed")
        self.assertIn(schedule_id, scheduler.removed)
        self.assertIn(
            "已完成",
            (self.root / "data" / "history" / "2026-12.md").read_text(encoding="utf-8"),
        )

    def test_reschedule_add_failure_keeps_old_time_and_schedule(self):
        scheduler = FakeScheduler()
        todos = self.service(scheduler)
        todo, _ = todos.add(title="买票", due_date="2026-12-15")
        old_due = todo.due_at
        old_schedule = todos._reminders(todo.id)[0].bridge_schedule_id
        scheduler.fail_next_add = True
        unchanged, failures = todos.reschedule(todo.id, due_date="2026-12-16")
        self.assertTrue(failures)
        self.assertEqual(unchanged.due_at, old_due)
        self.assertIn(old_schedule, scheduler.entries)
        self.assertEqual(len(todos._reminders(todo.id)), 1)

    def test_fire_returns_message_marks_triggered_and_removes_schedule(self):
        scheduler = FakeScheduler()
        clock = [datetime.fromisoformat("2026-12-14T10:00:00+08:00").astimezone(SHANGHAI)]
        todos = self.service(scheduler, lambda: clock[0])
        todo, _ = todos.add(title="开会", note="带上方案", due="2026-12-15T15:00:00+08:00")
        reminder = todos._reminders(todo.id)[0]
        self.assertEqual(todos.fire(reminder.id), "NO_REMINDER")
        clock[0] = datetime.fromisoformat("2026-12-15T15:00:00+08:00").astimezone(SHANGHAI)
        message = todos.fire(reminder.id)
        self.assertIn("待办提醒", message)
        self.assertIn("开会", message)
        self.assertIn("带上方案", message)
        fired = todos._reminders(todo.id)[0]
        self.assertEqual(fired.status, "triggered")
        self.assertIn(reminder.bridge_schedule_id, scheduler.removed)

    def test_fire_suppresses_expired_annual_slot_and_retries_cleanup(self):
        scheduler = FakeScheduler()
        now = [datetime.fromisoformat("2026-12-15T07:00:00+08:00")]
        todos = self.service(scheduler, lambda: now[0])
        todo, errors = todos.add(title="开会", due_date="2026-12-16")
        self.assertFalse(errors)
        reminder = todos._reminders(todo.id)[0]

        now[0] = datetime.fromisoformat("2027-12-16T08:00:00+08:00")
        scheduler.fail_remove = True
        self.assertEqual(todos.fire(reminder.id), "NO_REMINDER")
        stale = todos._reminders(todo.id)[0]
        self.assertEqual(stale.status, "cancel_failed")
        self.assertEqual(stale.bridge_schedule_id, reminder.bridge_schedule_id)
        self.assertFalse(stale.triggered_at)

        scheduler.fail_remove = False
        self.assertEqual(todos.fire(reminder.id), "NO_REMINDER")
        self.assertIn(reminder.bridge_schedule_id, scheduler.removed)
        self.assertEqual(todos._reminders(todo.id)[0].status, "cancelled")
        self.assertEqual(todos.list()[0].id, todo.id)

    def test_fire_accepts_a_queued_reminder_after_new_year_midnight(self):
        scheduler = FakeScheduler()
        now = [datetime.fromisoformat("2026-12-31T23:57:00+08:00")]
        todos = self.service(scheduler, lambda: now[0])
        todo, errors = todos.add(title="跨年待办", due="2026-12-31T23:59:00+08:00")
        self.assertFalse(errors)
        reminder = todos._reminders(todo.id)[0]

        now[0] = datetime.fromisoformat("2027-01-01T00:02:00+08:00")
        self.assertIn("跨年待办", todos.fire(reminder.id))
        self.assertEqual(todos._reminders(todo.id)[0].status, "triggered")
        self.assertIn(reminder.bridge_schedule_id, scheduler.removed)

    def test_category_and_past_reminder_are_rejected(self):
        todos = self.service()
        with self.assertRaises(ValueError) as caught:
            todos.add(title="错误分类", category="重要")
        self.assertIn("category", str(caught.exception))
        with self.assertRaises(ValueError) as caught:
            todos.add(title="过去提醒", due="2026-12-14T09:00:00+08:00")
        self.assertIn("future", str(caught.exception))

    def test_verify_checks_database_and_cron(self):
        todos = self.service()
        todo, _ = todos.add(title="检查", due_date="2026-12-15")
        self.assertEqual(todo.status, "pending")
        self.assertEqual(todos.verify(), [])

    def test_bridge_prompt_uses_workspace_paths(self):
        with mock.patch.dict(
            os.environ,
            {
                "LARK_CHANNEL_NODE": "node",
                "LARK_CHANNEL_CLI": "cli.js",
                "LARK_CHANNEL_PROFILE": "wx",
            },
            clear=False,
        ):
            scheduler = BridgeScheduler()
            with mock.patch("scripts.todos.subprocess.run") as run:
                run.return_value = mock.Mock(returncode=0, stdout="sch_abc123", stderr="")
                schedule_id = scheduler.add(
                    reminder_id="rem_1", todo_id="todo_1", title="开会",
                    remind_at=datetime.fromisoformat("2026-12-15T15:00:00+08:00"),
                )
        self.assertEqual(schedule_id, "sch_abc123")
        command = run.call_args.args[0]
        prompt = command[command.index("--prompt") + 1]
        self.assertIn("kits/todos/AGENTS.md", prompt)
        self.assertIn(
            "python3 kits/todos/scripts/todos.py fire --reminder-id rem_1", prompt
        )
        self.assertEqual(command[:3], ["node", "cli.js", "schedule"])
        self.assertIn("--cron", command)

    def test_bridge_scheduler_refuses_to_run_without_environment(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            for name in ("LARK_CHANNEL_NODE", "LARK_CHANNEL_CLI", "LARK_CHANNEL_PROFILE"):
                os.environ.pop(name, None)
            scheduler = BridgeScheduler()
            with self.assertRaises(ValueError):
                scheduler.add(
                    reminder_id="rem_test", todo_id="todo_test", title="测试",
                    remind_at=datetime.fromisoformat("2026-12-15T10:00:00+08:00"),
                )


if __name__ == "__main__":
    unittest.main()
