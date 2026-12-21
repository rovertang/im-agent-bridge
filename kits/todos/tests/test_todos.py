import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.todos import (
    DEFAULT_CATEGORY_ID,
    INITIAL_DEFAULT_CATEGORY,
    SHANGHAI,
    BridgeScheduler,
    TodoService,
    main,
)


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
        todos.add_category("工作")
        todo, failures = todos.add(title="整理会议记录", category="工作")
        self.assertEqual(failures, [])
        self.assertEqual(todo.due_at, "")
        self.assertEqual(todos._reminders(todo.id), [])
        self.assertEqual(scheduler.entries, {})
        md = (self.root / "data" / "todos.md").read_text(encoding="utf-8")
        self.assertIn(todo.title, md)
        self.assertIn("当前分类：工作、未分类（默认）", md)

    def test_date_only_defaults_to_eight_oclock_reminder(self):
        scheduler = FakeScheduler()
        todos = self.service(scheduler)
        todos.add_category("购物")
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
        self.assertEqual(todo.category, INITIAL_DEFAULT_CATEGORY)
        self.assertEqual(todo.category_id, DEFAULT_CATEGORY_ID)
        self.assertEqual(todos.verify(), [])

    def test_fresh_database_seeds_only_default_category(self):
        todos = self.service()
        categories = todos.list_categories()
        self.assertEqual(len(categories), 1)
        self.assertEqual(categories[0].id, DEFAULT_CATEGORY_ID)
        self.assertEqual(categories[0].name, INITIAL_DEFAULT_CATEGORY)
        self.assertEqual(categories[0].is_default, 1)
        self.assertEqual(categories[0].pending_count, 0)
        self.assertEqual(categories[0].history_count, 0)

    def test_category_add_validation_and_ordering(self):
        todos = self.service()
        c1 = todos.add_category("微任务")
        c2 = todos.add_category("项目")
        self.assertEqual([c.name for c in todos.list_categories()], ["微任务", "项目", "未分类"])
        self.assertTrue(c1.id.startswith("cat_"))
        self.assertEqual(c2.is_default, 0)

        for bad in ("", "   ", "含|竖线", "含\n换行", "一二三四五六七八九十一二三四五六七八九十一"):
            with self.assertRaises(ValueError):
                todos.add_category(bad)
        with self.assertRaises(ValueError):
            todos.add_category("微任务")

    def test_default_category_can_be_renamed_and_remains_default(self):
        scheduler = FakeScheduler()
        todos = self.service(scheduler)
        pending_todo, _ = todos.add(title="默认待办")
        done_todo, _ = todos.add(title="历史默认待办")
        todos.close(done_todo.id, "completed")

        renamed, pending_count, history_count = todos.rename_category("未分类", "收集箱")
        self.assertEqual(renamed.id, DEFAULT_CATEGORY_ID)
        self.assertEqual(renamed.name, "收集箱")
        self.assertEqual(renamed.is_default, 1)
        self.assertEqual((pending_count, history_count), (1, 1))

        self.assertEqual(todos._todo(pending_todo.id).category, "收集箱")
        self.assertEqual(todos._todo(done_todo.id).category, "收集箱")
        self.assertIn("收集箱（默认）", (self.root / "data" / "todos.md").read_text(encoding="utf-8"))
        self.assertIn("收集箱", (self.root / "data" / "history" / "2026-12.md").read_text(encoding="utf-8"))

        # New todos without explicit category land in the renamed default category.
        new_todo, _ = todos.add(title="无分类新待办")
        self.assertEqual(new_todo.category, "收集箱")
        self.assertEqual(new_todo.category_id, DEFAULT_CATEGORY_ID)

        # Default category still cannot be deleted even after rename.
        with self.assertRaises(ValueError) as caught:
            todos.delete_category("收集箱", to_default=True)
        self.assertIn("default category", str(caught.exception))
        self.assertEqual(todos.verify(), [])

    def test_rename_normal_category_syncs_pending_history_and_fire(self):
        scheduler = FakeScheduler()
        clock = [datetime.fromisoformat("2026-12-14T10:00:00+08:00").astimezone(SHANGHAI)]
        todos = self.service(scheduler, lambda: clock[0])
        todos.add_category("微任务")
        pending, _ = todos.add(
            title="发邮件", category="微任务", due="2026-12-15T15:00:00+08:00"
        )
        done, _ = todos.add(title="回消息", category="微任务")
        todos.close(done.id, "completed")
        reminder = todos._reminders(pending.id)[0]

        updated, p_count, h_count = todos.rename_category("微任务", "零碎任务")
        self.assertEqual(updated.name, "零碎任务")
        self.assertEqual((p_count, h_count), (1, 1))
        self.assertEqual(todos._todo(pending.id).category, "零碎任务")
        self.assertEqual(todos._todo(done.id).category, "零碎任务")
        self.assertIn("零碎任务", (self.root / "data" / "todos.md").read_text(encoding="utf-8"))
        self.assertIn("零碎任务", (self.root / "data" / "history" / "2026-12.md").read_text(encoding="utf-8"))

        clock[0] = datetime.fromisoformat("2026-12-15T15:00:00+08:00").astimezone(SHANGHAI)
        self.assertIn("分类：零碎任务", todos.fire(reminder.id))
        self.assertEqual(todos.verify(), [])

    def test_delete_category_empty_to_default_and_move_to(self):
        todos = self.service()
        todos.add_category("空分类")
        todos.add_category("微任务")
        todos.add_category("工作")
        todos.rename_category("未分类", "收集箱")

        # Empty category can be deleted directly.
        removed, target, p_count, h_count = todos.delete_category("空分类")
        self.assertEqual(removed.name, "空分类")
        self.assertIsNone(target)
        self.assertEqual((p_count, h_count), (0, 0))

        # Non-empty category requires explicit --to-default or --move-to.
        t1, _ = todos.add(title="待办一", category="微任务")
        t2, _ = todos.add(title="待办二", category="微任务")
        todos.close(t2.id, "completed")
        with self.assertRaises(ValueError) as caught:
            todos.delete_category("微任务")
        self.assertIn("--to-default", str(caught.exception))
        self.assertIn("收集箱", str(caught.exception))

        # Moving to default moves both pending and history todos to current default category.
        removed, target, p_count, h_count = todos.delete_category("微任务", to_default=True)
        self.assertEqual(removed.name, "微任务")
        self.assertEqual(target.name, "收集箱")
        self.assertEqual((p_count, h_count), (1, 1))
        self.assertEqual(todos._todo(t1.id).category, "收集箱")
        self.assertEqual(todos._todo(t2.id).category, "收集箱")
        self.assertIn("收集箱", (self.root / "data" / "history" / "2026-12.md").read_text(encoding="utf-8"))

        # Moving to another category works and rejects moving to self.
        todos.add_category("临时")
        t3, _ = todos.add(title="待办三", category="临时")
        with self.assertRaises(ValueError):
            todos.delete_category("临时", move_to="临时")
        removed, target, p_count, h_count = todos.delete_category("临时", move_to="工作")
        self.assertEqual(target.name, "工作")
        self.assertEqual((p_count, h_count), (1, 0))
        self.assertEqual(todos._todo(t3.id).category, "工作")
        self.assertEqual(todos.verify(), [])

    def test_list_filter_and_edit_category(self):
        todos = self.service()
        todos.add_category("微任务")
        todos.add_category("工作")
        t1, _ = todos.add(title="买咖啡", category="微任务")
        t2, _ = todos.add(title="写周报", category="工作")

        self.assertEqual([t.id for t in todos.list(category="微任务")], [t1.id])
        self.assertEqual([t.id for t in todos.list(category="工作")], [t2.id])
        with self.assertRaises(ValueError):
            todos.list(category="不存在")

        edited = todos.edit(t1.id, category="工作")
        self.assertEqual(edited.category, "工作")
        self.assertEqual([t.id for t in todos.list(category="微任务")], [])
        self.assertEqual(len(todos.list(category="工作")), 2)
        with self.assertRaises(ValueError):
            todos.edit(t1.id, category="不存在")
        self.assertEqual(todos.verify(), [])

    def test_legacy_v1_database_migrates_cleanly_and_supports_read_only(self):
        data_dir = self.root / "legacy"
        data_dir.mkdir(parents=True)
        db_path = data_dir / "todos.db"
        conn = sqlite3.connect(db_path)
        try:
            with conn:
                conn.executescript(
                    """
                    CREATE TABLE todos (
                      id TEXT PRIMARY KEY,
                      title TEXT NOT NULL,
                      note TEXT NOT NULL DEFAULT '',
                      category TEXT NOT NULL,
                      due_at TEXT NOT NULL DEFAULT '',
                      all_day INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0, 1)),
                      status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'cancelled')),
                      created_at TEXT NOT NULL,
                      updated_at TEXT NOT NULL,
                      completed_at TEXT NOT NULL DEFAULT '',
                      cancelled_at TEXT NOT NULL DEFAULT ''
                    );
                    CREATE TABLE reminders (
                      id TEXT PRIMARY KEY,
                      todo_id TEXT NOT NULL REFERENCES todos(id),
                      remind_at TEXT NOT NULL,
                      cron TEXT NOT NULL,
                      status TEXT NOT NULL,
                      bridge_schedule_id TEXT NOT NULL DEFAULT '',
                      error TEXT NOT NULL DEFAULT '',
                      created_at TEXT NOT NULL,
                      triggered_at TEXT NOT NULL DEFAULT '',
                      cancelled_at TEXT NOT NULL DEFAULT ''
                    );
                    INSERT INTO todos (id, title, note, category, status, created_at, updated_at)
                    VALUES ('todo_old1', '老工作待办', '', '工作', 'pending', '2026-12-01T10:00:00+08:00', '2026-12-01T10:00:00+08:00');
                    INSERT INTO todos (id, title, note, category, status, created_at, updated_at, completed_at)
                    VALUES ('todo_old2', '老购物待办', '', '购物', 'completed', '2026-12-02T10:00:00+08:00', '2026-12-02T10:00:00+08:00', '2026-12-02T11:00:00+08:00');
                    """
                )
        finally:
            conn.close()

        # Read-only mode works before migration without altering DB.
        ro = TodoService(data_dir, scheduler=FakeScheduler(), now=fixed(), read_only=True)
        self.assertEqual([t.id for t in ro.list(status="all")], ["todo_old1", "todo_old2"])
        self.assertEqual([t.id for t in ro.list(status="all", category="工作")], ["todo_old1"])
        ro_cats = {c.name: (c.is_default, c.pending_count, c.history_count) for c in ro.list_categories()}
        self.assertEqual(ro_cats, {"工作": (0, 1, 0), "购物": (0, 0, 1), "未分类": (1, 0, 0)})

        # Normal open triggers migration: keeps used categories + default, does not seed unused ones.
        migrated = TodoService(data_dir, scheduler=FakeScheduler(), now=fixed())
        cats = migrated.list_categories()
        self.assertEqual([c.name for c in cats], ["工作", "购物", "未分类"])
        self.assertEqual(cats[-1].is_default, 1)
        self.assertEqual(migrated._todo("todo_old1").category, "工作")
        self.assertEqual(migrated._todo("todo_old2").category, "购物")
        self.assertEqual(migrated.verify(), [])

    def test_cli_category_crud_flow(self):
        data_arg = ["--data-root", str(self.root / "cli_data")]

        def run_cli(*args):
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                code = main([*data_arg, *args])
            return code, out.getvalue(), err.getvalue()

        code, out, _ = run_cli("category", "list", "--read-only", "--json")
        self.assertEqual(code, 0)
        parsed = json.loads(out)
        self.assertEqual(len(parsed), 1)
        self.assertEqual(parsed[0]["name"], "未分类")
        self.assertTrue(parsed[0]["is_default"])

        code, out, _ = run_cli("category", "add", "微任务")
        self.assertEqual(code, 0)
        self.assertIn("已新增分类：微任务", out)

        code, out, _ = run_cli("add", "--title", "整理桌面", "--category", "微任务")
        self.assertEqual(code, 0)
        self.assertIn("分类：微任务", out)

        code, out, _ = run_cli("list", "--category", "微任务")
        self.assertEqual(code, 0)
        self.assertIn("整理桌面", out)

        code, out, _ = run_cli("category", "rename", "未分类", "杂项")
        self.assertEqual(code, 0)
        self.assertIn("未分类 -> 杂项（默认分类）", out)

        code, _, err = run_cli("category", "delete", "微任务")
        self.assertEqual(code, 2)
        self.assertIn("--to-default", err)

        code, out, _ = run_cli("category", "delete", "微任务", "--to-default")
        self.assertEqual(code, 0)
        self.assertIn("已迁移待办至「杂项」：未完成 1 条，历史 0 条", out)

        code, out, _ = run_cli("verify")
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "ok")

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
