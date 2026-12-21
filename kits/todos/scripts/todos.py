#!/usr/bin/env python3
"""Stateful todos and Bridge-backed reminders in the workspace."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import os
import re
import sqlite3
import subprocess
import sys
import uuid
from dataclasses import dataclass
from datetime import date, datetime, time
from pathlib import Path
from typing import Callable, Iterable, Iterator, Protocol, Sequence
from zoneinfo import ZoneInfo


MODULE_ROOT = Path(__file__).resolve().parents[1]
# Installed as <workspace>/kits/<id>; the bridge exports the actual run
# directory so a run started after a `/cd` still yields workspace paths.
WORKSPACE_ROOT = Path(os.environ.get("LARK_CHANNEL_WORKSPACE") or MODULE_ROOT.parent.parent)
DEFAULT_DATA_ROOT = MODULE_ROOT / "data"
SHANGHAI = ZoneInfo("Asia/Shanghai")
DEFAULT_CATEGORY_ID = "cat_default"
INITIAL_DEFAULT_CATEGORY = "未分类"
DEFAULT_CATEGORY_SORT_ORDER = 1_000_000
MAX_CATEGORY_LENGTH = 20
TODO_STATUSES = ("pending", "completed", "cancelled")
REMINDER_ACTIVE = ("creating", "scheduled", "failed")
REMINDER_CANCELABLE = (*REMINDER_ACTIVE, "cancel_failed")


def now_shanghai() -> datetime:
    return datetime.now(SHANGHAI).replace(microsecond=0)


def parse_moment(value: str) -> datetime:
    text = value.strip().replace("Z", "+00:00")
    try:
        moment = datetime.fromisoformat(text)
    except ValueError as exc:
        raise ValueError("time must be an ISO 8601 datetime") from exc
    if moment.tzinfo is None or moment.utcoffset() is None:
        raise ValueError("time must include a timezone")
    return moment.astimezone(SHANGHAI).replace(second=0, microsecond=0)


def parse_due_date(value: str) -> datetime:
    try:
        day = date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError("due date must use YYYY-MM-DD") from exc
    return datetime.combine(day, time.min, SHANGHAI)


def iso(moment: datetime | None) -> str:
    return "" if moment is None else moment.isoformat(timespec="seconds")


def clean(value: str, field: str, *, allow_empty: bool = False) -> str:
    result = " ".join(str(value).split()).strip()
    if not result and not allow_empty:
        raise ValueError(f"{field} must not be empty")
    return result


def clean_category_name(value: str) -> str:
    raw = str(value)
    if "\n" in raw or "\r" in raw:
        raise ValueError("category name must not contain line breaks")
    result = " ".join(raw.split()).strip()
    if not result:
        raise ValueError("category name must not be empty")
    if "|" in result:
        raise ValueError("category name must not contain '|'")
    if len(result) > MAX_CATEGORY_LENGTH:
        raise ValueError(f"category name must be at most {MAX_CATEGORY_LENGTH} characters")
    return result


def markdown(value: str) -> str:
    return value.replace("\\", "\\\\").replace("|", "\\|").replace("\n", "<br>")


def cron_for(moment: datetime) -> str:
    local = moment.astimezone(SHANGHAI)
    return f"{local.minute} {local.hour} {local.day} {local.month} *"


def display_path(path: Path) -> str:
    try:
        return path.resolve().relative_to(WORKSPACE_ROOT.resolve()).as_posix()
    except ValueError:
        return str(path.resolve())


class Scheduler(Protocol):
    def add(self, *, reminder_id: str, todo_id: str, title: str, remind_at: datetime) -> str: ...
    def remove(self, schedule_id: str) -> None: ...


class BridgeScheduler:
    def __init__(self) -> None:
        self.node = os.environ.get("LARK_CHANNEL_NODE", "").strip()
        self.cli = os.environ.get("LARK_CHANNEL_CLI", "").strip()
        self.profile = os.environ.get("LARK_CHANNEL_PROFILE", "").strip()

    def _base(self) -> list[str]:
        if not self.node or not self.cli:
            raise ValueError("Bridge CLI environment is unavailable")
        return [self.node, self.cli, "schedule"]

    def add(self, *, reminder_id: str, todo_id: str, title: str, remind_at: datetime) -> str:
        prompt = (
            "这是 todos 能力包的一次性待办提醒。不要反问、不要等待确认。"
            "先读取 kits/todos/AGENTS.md，然后运行 "
            f"python3 kits/todos/scripts/todos.py fire --reminder-id {reminder_id}。"
            "如果命令输出 NO_REMINDER，不发送任何用户可见内容；否则将命令输出原样作为本次微信回复。"
        )
        label = f"待办提醒 {reminder_id} {title}"[:80]
        command = self._base() + ["add"]
        if self.profile:
            command += ["--profile", self.profile]
        command += ["--cron", cron_for(remind_at), "--prompt", prompt, "--title", label]
        result = subprocess.run(command, text=True, capture_output=True, timeout=30)
        output = (result.stdout + "\n" + result.stderr).strip()
        if result.returncode != 0:
            raise ValueError(output or "Bridge schedule add failed")
        match = re.search(r"\bsch_[0-9a-f]+\b", output)
        if match is None:
            raise ValueError("Bridge did not return a schedule id")
        return match.group(0)

    def remove(self, schedule_id: str) -> None:
        command = self._base() + ["remove"]
        if self.profile:
            command += ["--profile", self.profile]
        command.append(schedule_id)
        result = subprocess.run(command, text=True, capture_output=True, timeout=30)
        output = (result.stdout + "\n" + result.stderr).strip()
        if result.returncode != 0 and "未找到定时任务" not in output:
            raise ValueError(output or f"Bridge schedule remove failed: {schedule_id}")


@dataclass(frozen=True)
class Category:
    id: str
    name: str
    is_default: int
    sort_order: int
    created_at: str
    updated_at: str
    pending_count: int = 0
    history_count: int = 0

    @property
    def total_count(self) -> int:
        return self.pending_count + self.history_count

    def to_dict(self) -> dict[str, object]:
        return {
            "id": self.id,
            "name": self.name,
            "is_default": bool(self.is_default),
            "sort_order": self.sort_order,
            "pending_count": self.pending_count,
            "history_count": self.history_count,
            "total_count": self.total_count,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


@dataclass(frozen=True)
class Todo:
    id: str
    title: str
    note: str
    category: str
    due_at: str
    all_day: int
    status: str
    created_at: str
    updated_at: str
    completed_at: str
    cancelled_at: str
    category_id: str = ""


@dataclass(frozen=True)
class Reminder:
    id: str
    todo_id: str
    remind_at: str
    cron: str
    status: str
    bridge_schedule_id: str
    error: str
    created_at: str
    triggered_at: str
    cancelled_at: str


SCHEMA = """
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS categories_single_default
  ON categories(is_default) WHERE is_default = 1;
CREATE TABLE IF NOT EXISTS todos (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  category_id TEXT NOT NULL DEFAULT '' REFERENCES categories(id),
  due_at TEXT NOT NULL DEFAULT '',
  all_day INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT NOT NULL DEFAULT '',
  cancelled_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES todos(id),
  remind_at TEXT NOT NULL,
  cron TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('creating', 'scheduled', 'failed', 'triggered', 'cancelled', 'cancel_failed')),
  bridge_schedule_id TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  triggered_at TEXT NOT NULL DEFAULT '',
  cancelled_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS reminders_todo_id ON reminders(todo_id);
CREATE INDEX IF NOT EXISTS reminders_status ON reminders(status);
"""

TODO_SELECT_WITH_CATEGORY = """
SELECT t.id, t.title, t.note, COALESCE(c.name, t.category) AS category,
       t.due_at, t.all_day, t.status, t.created_at, t.updated_at,
       t.completed_at, t.cancelled_at, t.category_id
FROM todos t
LEFT JOIN categories c ON c.id = t.category_id
"""


class TodoService:
    def __init__(
        self, data_root: str | Path | None = None, *, scheduler: Scheduler | None = None,
        now: Callable[[], datetime] = now_shanghai, read_only: bool = False,
    ) -> None:
        self.root = Path(data_root) if data_root is not None else DEFAULT_DATA_ROOT
        self.db_path = self.root / "todos.db"
        self.current_md = self.root / "todos.md"
        self.history_dir = self.root / "history"
        self.scheduler = scheduler or BridgeScheduler()
        self.now = now
        self.read_only = read_only
        if read_only:
            return
        self.root.mkdir(parents=True, exist_ok=True)
        self.history_dir.mkdir(parents=True, exist_ok=True)
        self._init_db()

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        if self.read_only:
            connection = sqlite3.connect(self.db_path.resolve().as_uri() + "?mode=ro", uri=True)
        else:
            connection = sqlite3.connect(self.db_path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def _has_categories_schema(self, connection: sqlite3.Connection) -> bool:
        table = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'categories'"
        ).fetchone()
        if table is None:
            return False
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(todos)").fetchall()}
        return "category_id" in columns

    def _init_db(self) -> None:
        with self.connect() as connection:
            connection.executescript(SCHEMA)
            columns = {row["name"] for row in connection.execute("PRAGMA table_info(todos)").fetchall()}
            if "category_id" not in columns:
                connection.execute("ALTER TABLE todos ADD COLUMN category_id TEXT NOT NULL DEFAULT ''")
            connection.execute("CREATE INDEX IF NOT EXISTS todos_category_id ON todos(category_id)")

            now_text = iso(self.now().astimezone(SHANGHAI))
            default_row = connection.execute(
                "SELECT id, name FROM categories WHERE is_default = 1"
            ).fetchone()
            if default_row is None:
                existing_initial = connection.execute(
                    "SELECT id, name FROM categories WHERE name = ?",
                    (INITIAL_DEFAULT_CATEGORY,),
                ).fetchone()
                if existing_initial is not None:
                    connection.execute(
                        "UPDATE categories SET is_default = 1, sort_order = ?, updated_at = ? WHERE id = ?",
                        (DEFAULT_CATEGORY_SORT_ORDER, now_text, existing_initial["id"]),
                    )
                    default_id, default_name = existing_initial["id"], existing_initial["name"]
                else:
                    connection.execute(
                        """INSERT INTO categories (id, name, is_default, sort_order, created_at, updated_at)
                        VALUES (?, ?, 1, ?, ?, ?)""",
                        (
                            DEFAULT_CATEGORY_ID, INITIAL_DEFAULT_CATEGORY,
                            DEFAULT_CATEGORY_SORT_ORDER, now_text, now_text,
                        ),
                    )
                    default_id, default_name = DEFAULT_CATEGORY_ID, INITIAL_DEFAULT_CATEGORY
            else:
                default_id, default_name = default_row["id"], default_row["name"]

            # Backfill legacy v1.0.0 todos rows that have no category_id yet.
            legacy_names = [
                row["category"]
                for row in connection.execute(
                    "SELECT DISTINCT category FROM todos WHERE category_id = '' ORDER BY category"
                ).fetchall()
            ]
            if legacy_names:
                next_sort = (
                    connection.execute(
                        "SELECT COALESCE(MAX(sort_order), 0) FROM categories WHERE is_default = 0"
                    ).fetchone()[0]
                    + 10
                )
                for raw_name in legacy_names:
                    cleaned = " ".join(str(raw_name).split()).strip()
                    if not cleaned:
                        connection.execute(
                            "UPDATE todos SET category_id = ?, category = ? WHERE category_id = '' AND category = ?",
                            (default_id, default_name, raw_name),
                        )
                        continue
                    cat_row = connection.execute(
                        "SELECT id, name FROM categories WHERE name = ?", (cleaned,)
                    ).fetchone()
                    if cat_row is None:
                        cat_id = "cat_" + uuid.uuid4().hex[:10]
                        connection.execute(
                            """INSERT INTO categories (id, name, is_default, sort_order, created_at, updated_at)
                            VALUES (?, ?, 0, ?, ?, ?)""",
                            (cat_id, cleaned, next_sort, now_text, now_text),
                        )
                        next_sort += 10
                        cat_name = cleaned
                    else:
                        cat_id, cat_name = cat_row["id"], cat_row["name"]
                    connection.execute(
                        "UPDATE todos SET category_id = ?, category = ? WHERE category_id = '' AND category = ?",
                        (cat_id, cat_name, raw_name),
                    )

    def _default_category(self, connection: sqlite3.Connection) -> Category:
        row = connection.execute(
            "SELECT * FROM categories WHERE is_default = 1"
        ).fetchone()
        if row is None:
            raise ValueError("default category is missing")
        return Category(**dict(row))

    def _category_by_name(self, connection: sqlite3.Connection, name: str) -> Category | None:
        cleaned = clean_category_name(name)
        row = connection.execute(
            "SELECT * FROM categories WHERE name = ?", (cleaned,)
        ).fetchone()
        return Category(**dict(row)) if row is not None else None

    def _require_category(self, connection: sqlite3.Connection, name: str) -> Category:
        category = self._category_by_name(connection, name)
        if category is None:
            available = [
                row["name"]
                for row in connection.execute(
                    "SELECT name FROM categories ORDER BY is_default ASC, sort_order ASC, created_at ASC, name ASC"
                ).fetchall()
            ]
            raise ValueError(
                f"category not found: {clean_category_name(name)} (available: {', '.join(available)})"
            )
        return category

    def _category_counts(self, connection: sqlite3.Connection, category_id: str) -> tuple[int, int]:
        row = connection.execute(
            """SELECT
                COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
                COALESCE(SUM(CASE WHEN status IN ('completed', 'cancelled') THEN 1 ELSE 0 END), 0) AS history_count
            FROM todos WHERE category_id = ?""",
            (category_id,),
        ).fetchone()
        return int(row["pending_count"]), int(row["history_count"])

    def list_categories(self) -> list[Category]:
        if self.read_only and not self.db_path.exists():
            return [
                Category(
                    id=DEFAULT_CATEGORY_ID,
                    name=INITIAL_DEFAULT_CATEGORY,
                    is_default=1,
                    sort_order=DEFAULT_CATEGORY_SORT_ORDER,
                    created_at="",
                    updated_at="",
                )
            ]
        with self.connect() as connection:
            if self.read_only and not self._has_categories_schema(connection):
                rows = connection.execute(
                    """SELECT category,
                        COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
                        COALESCE(SUM(CASE WHEN status IN ('completed', 'cancelled') THEN 1 ELSE 0 END), 0) AS history_count
                    FROM todos GROUP BY category ORDER BY category"""
                ).fetchall()
                counts = {row["category"]: (int(row["pending_count"]), int(row["history_count"])) for row in rows}
                result: list[Category] = []
                sort = 10
                for name, (pending_count, history_count) in counts.items():
                    if name == INITIAL_DEFAULT_CATEGORY:
                        continue
                    result.append(
                        Category(
                            id="", name=name, is_default=0, sort_order=sort,
                            created_at="", updated_at="",
                            pending_count=pending_count, history_count=history_count,
                        )
                    )
                    sort += 10
                default_pending, default_history = counts.get(INITIAL_DEFAULT_CATEGORY, (0, 0))
                result.append(
                    Category(
                        id=DEFAULT_CATEGORY_ID, name=INITIAL_DEFAULT_CATEGORY, is_default=1,
                        sort_order=DEFAULT_CATEGORY_SORT_ORDER, created_at="", updated_at="",
                        pending_count=default_pending, history_count=default_history,
                    )
                )
                return result
            rows = connection.execute(
                """SELECT c.id, c.name, c.is_default, c.sort_order, c.created_at, c.updated_at,
                    COALESCE(SUM(CASE WHEN t.status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
                    COALESCE(SUM(CASE WHEN t.status IN ('completed', 'cancelled') THEN 1 ELSE 0 END), 0) AS history_count
                FROM categories c
                LEFT JOIN todos t ON t.category_id = c.id
                GROUP BY c.id
                ORDER BY c.is_default ASC, c.sort_order ASC, c.created_at ASC, c.name ASC"""
            ).fetchall()
        return [Category(**dict(row)) for row in rows]

    def add_category(self, name: str) -> Category:
        cleaned = clean_category_name(name)
        now_text = iso(self.now().astimezone(SHANGHAI))
        with self.connect() as connection:
            if self._category_by_name(connection, cleaned) is not None:
                raise ValueError(f"category already exists: {cleaned}")
            next_sort = (
                connection.execute(
                    "SELECT COALESCE(MAX(sort_order), 0) FROM categories WHERE is_default = 0"
                ).fetchone()[0]
                + 10
            )
            cat_id = "cat_" + uuid.uuid4().hex[:10]
            connection.execute(
                """INSERT INTO categories (id, name, is_default, sort_order, created_at, updated_at)
                VALUES (?, ?, 0, ?, ?, ?)""",
                (cat_id, cleaned, next_sort, now_text, now_text),
            )
            row = connection.execute("SELECT * FROM categories WHERE id = ?", (cat_id,)).fetchone()
        self.export()
        return Category(**dict(row))

    def rename_category(self, old_name: str, new_name: str) -> tuple[Category, int, int]:
        cleaned_old = clean_category_name(old_name)
        cleaned_new = clean_category_name(new_name)
        now_text = iso(self.now().astimezone(SHANGHAI))
        with self.connect() as connection:
            existing = self._category_by_name(connection, cleaned_old)
            if existing is None:
                raise ValueError(f"category not found: {cleaned_old}")
            if cleaned_new == existing.name:
                raise ValueError("new category name is unchanged")
            if self._category_by_name(connection, cleaned_new) is not None:
                raise ValueError(f"category already exists: {cleaned_new}")
            pending_count, history_count = self._category_counts(connection, existing.id)
            connection.execute(
                "UPDATE categories SET name = ?, updated_at = ? WHERE id = ?",
                (cleaned_new, now_text, existing.id),
            )
            connection.execute(
                "UPDATE todos SET category = ? WHERE category_id = ?",
                (cleaned_new, existing.id),
            )
            row = connection.execute("SELECT * FROM categories WHERE id = ?", (existing.id,)).fetchone()
        self.export()
        return Category(**dict(row), pending_count=pending_count, history_count=history_count), pending_count, history_count

    def delete_category(
        self, name: str, *, move_to: str | None = None, to_default: bool = False,
    ) -> tuple[Category, Category | None, int, int]:
        cleaned = clean_category_name(name)
        if move_to is not None and to_default:
            raise ValueError("use either move_to or to_default")
        with self.connect() as connection:
            existing = self._category_by_name(connection, cleaned)
            if existing is None:
                raise ValueError(f"category not found: {cleaned}")
            if existing.is_default:
                raise ValueError(
                    f"cannot delete default category '{existing.name}'; you may rename it instead"
                )
            pending_count, history_count = self._category_counts(connection, existing.id)
            total = pending_count + history_count
            target: Category | None = None
            if move_to is not None:
                target = self._category_by_name(connection, move_to)
                if target is None:
                    raise ValueError(f"target category not found: {clean_category_name(move_to)}")
                if target.id == existing.id:
                    raise ValueError("cannot move todos to the category being deleted")
            elif to_default:
                target = self._default_category(connection)

            if total > 0:
                if target is None:
                    default_cat = self._default_category(connection)
                    raise ValueError(
                        f"category '{existing.name}' still has {total} todo(s) "
                        f"(pending: {pending_count}, history: {history_count}); "
                        f"specify --to-default (moves to '{default_cat.name}') or --move-to <category>"
                    )
                connection.execute(
                    "UPDATE todos SET category_id = ?, category = ? WHERE category_id = ?",
                    (target.id, target.name, existing.id),
                )
            connection.execute("DELETE FROM categories WHERE id = ?", (existing.id,))
        self.export()
        return existing, target, pending_count, history_count

    def _todo(self, todo_id: str) -> Todo:
        with self.connect() as connection:
            if self.read_only and not self._has_categories_schema(connection):
                row = connection.execute("SELECT * FROM todos WHERE id = ?", (todo_id,)).fetchone()
            else:
                row = connection.execute(
                    TODO_SELECT_WITH_CATEGORY + " WHERE t.id = ?", (todo_id,)
                ).fetchone()
        if row is None:
            raise ValueError(f"todo not found: {todo_id}")
        return Todo(**dict(row))

    def _reminders(self, todo_id: str) -> list[Reminder]:
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT * FROM reminders WHERE todo_id = ? ORDER BY remind_at, id", (todo_id,)
            ).fetchall()
        return [Reminder(**dict(row)) for row in rows]

    def add(
        self, *, title: str, note: str = "", category: str | None = None,
        due: str | None = None, due_date: str | None = None,
        remind_at: Sequence[str] = (), no_default_reminder: bool = False,
    ) -> tuple[Todo, list[str]]:
        title = clean(title, "title")
        note = str(note).strip()
        if due and due_date:
            raise ValueError("use either due or due_date")
        due_moment = parse_moment(due) if due else parse_due_date(due_date) if due_date else None
        all_day = int(due_date is not None)
        moments = [parse_moment(value) for value in remind_at]
        if not moments and due_moment is not None and not no_default_reminder:
            moments = [
                due_moment.replace(hour=8, minute=0) if all_day else due_moment
            ]
        moments = sorted(set(moments))
        current = self.now().astimezone(SHANGHAI).replace(second=0, microsecond=0)
        for moment in moments:
            if moment <= current:
                raise ValueError(f"reminder must be in the future: {iso(moment)}")

        todo_id = "todo_" + uuid.uuid4().hex[:10]
        created = iso(self.now().astimezone(SHANGHAI))
        reminder_rows = [
            ("rem_" + uuid.uuid4().hex[:10], moment) for moment in moments
        ]
        with self.connect() as connection:
            resolved_category = (
                self._default_category(connection)
                if category is None
                else self._require_category(connection, category)
            )
            connection.execute(
                """INSERT INTO todos
                (id, title, note, category, category_id, due_at, all_day, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)""",
                (
                    todo_id, title, note, resolved_category.name, resolved_category.id,
                    iso(due_moment), all_day, created, created,
                ),
            )
            for reminder_id, moment in reminder_rows:
                connection.execute(
                    """INSERT INTO reminders
                    (id, todo_id, remind_at, cron, status, created_at)
                    VALUES (?, ?, ?, ?, 'creating', ?)""",
                    (reminder_id, todo_id, iso(moment), cron_for(moment), created),
                )

        failures: list[str] = []
        for reminder_id, moment in reminder_rows:
            try:
                schedule_id = self.scheduler.add(
                    reminder_id=reminder_id, todo_id=todo_id,
                    title=title, remind_at=moment,
                )
                with self.connect() as connection:
                    connection.execute(
                        "UPDATE reminders SET status = 'scheduled', bridge_schedule_id = ?, error = '' WHERE id = ?",
                        (schedule_id, reminder_id),
                    )
            except (OSError, subprocess.SubprocessError, ValueError) as exc:
                error = str(exc)
                failures.append(f"{reminder_id}: {error}")
                with self.connect() as connection:
                    connection.execute(
                        "UPDATE reminders SET status = 'failed', error = ? WHERE id = ?",
                        (error, reminder_id),
                    )
        self.export()
        return self._todo(todo_id), failures

    def list(
        self, *, status: str = "pending", day: str | None = None, category: str | None = None,
    ) -> list[Todo]:
        if status not in (*TODO_STATUSES, "all"):
            raise ValueError("invalid status")
        if day:
            date.fromisoformat(day)
        cleaned_category = clean_category_name(category) if category is not None else None
        if self.read_only and not self.db_path.exists():
            if cleaned_category is not None and cleaned_category != INITIAL_DEFAULT_CATEGORY:
                raise ValueError(
                    f"category not found: {cleaned_category} (available: {INITIAL_DEFAULT_CATEGORY})"
                )
            return []
        with self.connect() as connection:
            if self.read_only and not self._has_categories_schema(connection):
                conditions: list[str] = []
                params: list[object] = []
                if status != "all":
                    conditions.append("status = ?")
                    params.append(status)
                if cleaned_category is not None:
                    existing = {
                        row["category"]
                        for row in connection.execute("SELECT DISTINCT category FROM todos").fetchall()
                    } | {INITIAL_DEFAULT_CATEGORY}
                    if cleaned_category not in existing:
                        raise ValueError(
                            f"category not found: {cleaned_category} (available: {', '.join(sorted(existing))})"
                        )
                    conditions.append("category = ?")
                    params.append(cleaned_category)
                where = f" WHERE {' AND '.join(conditions)}" if conditions else ""
                rows = connection.execute(
                    f"SELECT * FROM todos{where} ORDER BY (due_at = ''), due_at, created_at",
                    tuple(params),
                ).fetchall()
            else:
                conditions = []
                params = []
                if status != "all":
                    conditions.append("t.status = ?")
                    params.append(status)
                if cleaned_category is not None:
                    cat = self._require_category(connection, cleaned_category)
                    conditions.append("t.category_id = ?")
                    params.append(cat.id)
                where = f" WHERE {' AND '.join(conditions)}" if conditions else ""
                rows = connection.execute(
                    f"{TODO_SELECT_WITH_CATEGORY}{where} ORDER BY (t.due_at = ''), t.due_at, t.created_at",
                    tuple(params),
                ).fetchall()
        todos = [Todo(**dict(row)) for row in rows]
        if day:
            todos = [todo for todo in todos if todo.due_at[:10] == day]
        return todos

    def search(self, query: str) -> list[Todo]:
        pattern = "%" + clean(query, "query") + "%"
        with self.connect() as connection:
            if self.read_only and not self._has_categories_schema(connection):
                rows = connection.execute(
                    """SELECT * FROM todos
                    WHERE title LIKE ? OR note LIKE ?
                    ORDER BY status != 'pending', (due_at = ''), due_at, created_at""",
                    (pattern, pattern),
                ).fetchall()
            else:
                rows = connection.execute(
                    TODO_SELECT_WITH_CATEGORY
                    + """ WHERE t.title LIKE ? OR t.note LIKE ?
                    ORDER BY t.status != 'pending', (t.due_at = ''), t.due_at, t.created_at""",
                    (pattern, pattern),
                ).fetchall()
        return [Todo(**dict(row)) for row in rows]

    def edit(
        self, todo_id: str, *, title: str | None = None,
        note: str | None = None, category: str | None = None,
    ) -> Todo:
        todo = self._todo(todo_id)
        if todo.status != "pending":
            raise ValueError("only pending todos can be edited")
        if title is None and note is None and category is None:
            raise ValueError("no changes requested")
        new_title = clean(title, "title") if title is not None else todo.title
        new_note = str(note).strip() if note is not None else todo.note
        updated = iso(self.now().astimezone(SHANGHAI))
        with self.connect() as connection:
            if category is not None:
                resolved = self._require_category(connection, category)
                new_category, new_category_id = resolved.name, resolved.id
            else:
                new_category, new_category_id = todo.category, todo.category_id
            connection.execute(
                """UPDATE todos SET title = ?, note = ?, category = ?, category_id = ?, updated_at = ?
                WHERE id = ?""",
                (new_title, new_note, new_category, new_category_id, updated, todo_id),
            )
        self.export()
        return self._todo(todo_id)

    def reschedule(
        self, todo_id: str, *, due: str | None = None,
        due_date: str | None = None, clear_due: bool = False,
        remind_at: Sequence[str] = (), clear_reminders: bool = False,
        no_default_reminder: bool = False,
    ) -> tuple[Todo, list[str]]:
        todo = self._todo(todo_id)
        if todo.status != "pending":
            raise ValueError("only pending todos can be rescheduled")
        if not any((due, due_date, clear_due, remind_at, clear_reminders, no_default_reminder)):
            raise ValueError("no schedule changes requested")
        if sum(bool(value) for value in (due, due_date, clear_due)) > 1:
            raise ValueError("choose due, due_date, or clear_due")
        if clear_due:
            due_moment = None
            all_day = 0
        elif due:
            due_moment = parse_moment(due)
            all_day = 0
        elif due_date:
            due_moment = parse_due_date(due_date)
            all_day = 1
        else:
            due_moment = parse_moment(todo.due_at) if todo.due_at else None
            all_day = todo.all_day

        moments = [] if clear_reminders else [parse_moment(value) for value in remind_at]
        if not moments and not clear_reminders and due_moment is not None and not no_default_reminder:
            moments = [due_moment.replace(hour=8, minute=0) if all_day else due_moment]
        moments = sorted(set(moments))
        current = self.now().astimezone(SHANGHAI).replace(second=0, microsecond=0)
        for moment in moments:
            if moment <= current:
                raise ValueError(f"reminder must be in the future: {iso(moment)}")

        created = iso(self.now().astimezone(SHANGHAI))
        new_rows = [("rem_" + uuid.uuid4().hex[:10], moment) for moment in moments]
        with self.connect() as connection:
            for reminder_id, moment in new_rows:
                connection.execute(
                    """INSERT INTO reminders
                    (id, todo_id, remind_at, cron, status, created_at)
                    VALUES (?, ?, ?, ?, 'creating', ?)""",
                    (reminder_id, todo_id, iso(moment), cron_for(moment), created),
                )

        created_schedules: list[tuple[str, str]] = []
        failures: list[str] = []
        for reminder_id, moment in new_rows:
            try:
                schedule_id = self.scheduler.add(
                    reminder_id=reminder_id, todo_id=todo_id,
                    title=todo.title, remind_at=moment,
                )
                created_schedules.append((reminder_id, schedule_id))
            except (OSError, subprocess.SubprocessError, ValueError) as exc:
                failures.append(f"{reminder_id}: {exc}")
                break

        if failures:
            residual: dict[str, tuple[str, str]] = {}
            for _, schedule_id in created_schedules:
                try:
                    self.scheduler.remove(schedule_id)
                except Exception as exc:
                    reminder_id = next(
                        reminder for reminder, current_schedule in created_schedules
                        if current_schedule == schedule_id
                    )
                    residual[reminder_id] = (schedule_id, str(exc))
            with self.connect() as connection:
                removable = [row[0] for row in new_rows if row[0] not in residual]
                if removable:
                    connection.execute(
                        "DELETE FROM reminders WHERE id IN (%s)" % ",".join("?" for _ in removable),
                        tuple(removable),
                    )
                for reminder_id, (schedule_id, error) in residual.items():
                    connection.execute(
                        """UPDATE reminders SET status = 'cancel_failed',
                        bridge_schedule_id = ?, error = ? WHERE id = ?""",
                        (schedule_id, error, reminder_id),
                    )
            return todo, failures

        old = [reminder for reminder in self._reminders(todo_id) if reminder.id not in {row[0] for row in new_rows} and reminder.status in REMINDER_CANCELABLE]
        removal_errors: list[str] = []
        for reminder in old:
            if reminder.bridge_schedule_id:
                try:
                    self.scheduler.remove(reminder.bridge_schedule_id)
                except (OSError, subprocess.SubprocessError, ValueError) as exc:
                    removal_errors.append(f"{reminder.id}: {exc}")

        updated = iso(self.now().astimezone(SHANGHAI))
        with self.connect() as connection:
            for reminder_id, schedule_id in created_schedules:
                connection.execute(
                    "UPDATE reminders SET status = 'scheduled', bridge_schedule_id = ? WHERE id = ?",
                    (schedule_id, reminder_id),
                )
            for reminder in old:
                failed = any(item.startswith(reminder.id + ":") for item in removal_errors)
                connection.execute(
                    """UPDATE reminders SET status = ?, cancelled_at = ?, error = ? WHERE id = ?""",
                    (
                        "cancel_failed" if failed else "cancelled", updated,
                        next((item.split(": ", 1)[1] for item in removal_errors if item.startswith(reminder.id + ":")), ""),
                        reminder.id,
                    ),
                )
            connection.execute(
                "UPDATE todos SET due_at = ?, all_day = ?, updated_at = ? WHERE id = ?",
                (iso(due_moment), all_day, updated, todo_id),
            )
        self.export()
        return self._todo(todo_id), removal_errors

    def close(self, todo_id: str, status: str) -> tuple[Todo, list[str]]:
        if status not in ("completed", "cancelled"):
            raise ValueError("invalid closing status")
        todo = self._todo(todo_id)
        if todo.status != "pending":
            raise ValueError(f"todo is already {todo.status}")
        moment = iso(self.now().astimezone(SHANGHAI))
        failures: list[str] = []
        active = [item for item in self._reminders(todo_id) if item.status in REMINDER_CANCELABLE]
        for reminder in active:
            if reminder.bridge_schedule_id:
                try:
                    self.scheduler.remove(reminder.bridge_schedule_id)
                except (OSError, subprocess.SubprocessError, ValueError) as exc:
                    failures.append(f"{reminder.id}: {exc}")
        with self.connect() as connection:
            for reminder in active:
                failed = any(item.startswith(reminder.id + ":") for item in failures)
                connection.execute(
                    "UPDATE reminders SET status = ?, cancelled_at = ?, error = ? WHERE id = ?",
                    (
                        "cancel_failed" if failed else "cancelled", moment,
                        next((item.split(": ", 1)[1] for item in failures if item.startswith(reminder.id + ":")), ""),
                        reminder.id,
                    ),
                )
            field = "completed_at" if status == "completed" else "cancelled_at"
            connection.execute(
                f"UPDATE todos SET status = ?, updated_at = ?, {field} = ? WHERE id = ?",
                (status, moment, moment, todo_id),
            )
        self.export()
        return self._todo(todo_id), failures

    def fire(self, reminder_id: str) -> str:
        with self.connect() as connection:
            row = connection.execute(
                """SELECT r.*, t.title, t.note, COALESCE(c.name, t.category) AS category,
                t.due_at, t.all_day, t.status AS todo_status
                FROM reminders r
                JOIN todos t ON t.id = r.todo_id
                LEFT JOIN categories c ON c.id = t.category_id
                WHERE r.id = ?""",
                (reminder_id,),
            ).fetchone()
        if row is None:
            return "NO_REMINDER"
        schedule_id = row["bridge_schedule_id"]
        if row["status"] in ("cancelled", "triggered", "cancel_failed") or row["todo_status"] != "pending":
            if schedule_id:
                try:
                    self.scheduler.remove(schedule_id)
                except Exception as exc:
                    with self.connect() as connection:
                        connection.execute(
                            "UPDATE reminders SET error = ? WHERE id = ?",
                            (str(exc), reminder_id),
                        )
                else:
                    with self.connect() as connection:
                        connection.execute(
                            """UPDATE reminders SET status = 'cancelled',
                            bridge_schedule_id = '', cancelled_at = ?, error = '' WHERE id = ?""",
                            (iso(self.now().astimezone(SHANGHAI)), reminder_id),
                        )
            return "NO_REMINDER"
        remind_at = parse_moment(row["remind_at"])
        current = self.now().astimezone(SHANGHAI).replace(second=0, microsecond=0)
        if current < remind_at:
            return "NO_REMINDER"
        # Bridge cron has no year. Reject an old reminder once its cron slot
        # rolls over, while allowing a delayed run to cross New Year's Eve.
        rollover = (remind_at.year + 1, *remind_at.timetuple()[1:5])
        if current.timetuple()[:5] >= rollover:
            removal_error = ""
            try:
                if schedule_id:
                    self.scheduler.remove(schedule_id)
            except (OSError, subprocess.SubprocessError, ValueError) as exc:
                removal_error = str(exc)
            with self.connect() as connection:
                connection.execute(
                    """UPDATE reminders SET status = ?, bridge_schedule_id = ?,
                    cancelled_at = ?, error = ? WHERE id = ?""",
                    (
                        "cancel_failed" if removal_error else "cancelled",
                        schedule_id if removal_error else "",
                        iso(current), removal_error, reminder_id,
                    ),
                )
            self.export()
            return "NO_REMINDER"
        removal_error = ""
        if schedule_id:
            try:
                self.scheduler.remove(schedule_id)
            except (OSError, subprocess.SubprocessError, ValueError) as exc:
                removal_error = str(exc)
        triggered = iso(self.now().astimezone(SHANGHAI))
        with self.connect() as connection:
            connection.execute(
                "UPDATE reminders SET status = 'triggered', triggered_at = ?, error = ? WHERE id = ?",
                (triggered, removal_error, reminder_id),
            )
        self.export()
        lines = ["待办提醒", f"标题：{row['title']}"]
        if row["note"]:
            lines.append(f"备注：{row['note']}")
        lines.append(f"分类：{row['category']}")
        if row["due_at"]:
            due = parse_moment(row["due_at"])
            lines.append(f"日期：{due:%Y-%m-%d}" if row["all_day"] else f"时间：{due:%Y-%m-%d %H:%M}")
        lines.append(f"待办ID：{row['todo_id']}")
        return "\n".join(lines)

    def export(self) -> None:
        categories = self.list_categories()
        category_summary = "、".join(
            f"{item.name}（默认）" if item.is_default else item.name for item in categories
        )
        pending = self.list(status="pending")
        lines = [
            "# 当前待办", "",
            "<!-- Generated from todos.db; do not edit manually. -->", "",
            f"当前分类：{category_summary}", "",
        ]
        if not pending:
            lines.extend(["暂无待办。", ""])
        else:
            lines.extend([
                "| ID | 标题 | 分类 | 日期 | 提醒 | 备注 |",
                "| --- | --- | --- | --- | --- | --- |",
            ])
            for todo in pending:
                reminders = [
                    item for item in self._reminders(todo.id)
                    if item.status in ("creating", "scheduled", "failed", "cancel_failed")
                ]
                due = ""
                if todo.due_at:
                    moment = parse_moment(todo.due_at)
                    due = moment.strftime("%Y-%m-%d") if todo.all_day else moment.strftime("%Y-%m-%d %H:%M")
                reminder_text = "、".join(
                    f"{parse_moment(item.remind_at):%m-%d %H:%M}({item.status})" for item in reminders
                )
                values = (todo.id, todo.title, todo.category, due, reminder_text, todo.note)
                lines.append("| " + " | ".join(markdown(value) for value in values) + " |")
            lines.append("")
        self.current_md.write_text("\n".join(lines), encoding="utf-8")

        with self.connect() as connection:
            rows = connection.execute(
                TODO_SELECT_WITH_CATEGORY + " WHERE t.status != 'pending' ORDER BY t.updated_at, t.id"
            ).fetchall()
        by_month: dict[str, list[Todo]] = {}
        for row in rows:
            todo = Todo(**dict(row))
            ended = todo.completed_at or todo.cancelled_at or todo.updated_at
            by_month.setdefault(ended[:7], []).append(todo)
        for month, todos in by_month.items():
            history = [
                f"# {month} 待办历史", "",
                "<!-- Generated from todos.db; do not edit manually. -->", "",
                "| ID | 状态 | 标题 | 分类 | 结束时间 | 备注 |",
                "| --- | --- | --- | --- | --- | --- |",
            ]
            for todo in todos:
                ended = todo.completed_at or todo.cancelled_at or todo.updated_at
                label = "已完成" if todo.status == "completed" else "已取消"
                values = (todo.id, label, todo.title, todo.category, ended[:16].replace("T", " "), todo.note)
                history.append("| " + " | ".join(markdown(value) for value in values) + " |")
            history.append("")
            (self.history_dir / f"{month}.md").write_text("\n".join(history), encoding="utf-8")

    def verify(self) -> list[str]:
        errors: list[str] = []
        with self.connect() as connection:
            integrity = connection.execute("PRAGMA integrity_check").fetchone()[0]
            if integrity != "ok":
                errors.append(f"database integrity: {integrity}")
            defaults = connection.execute(
                "SELECT COUNT(*) FROM categories WHERE is_default = 1"
            ).fetchone()[0]
            if defaults != 1:
                errors.append(f"default category count: expected 1, got {defaults}")
            for row in connection.execute("SELECT id, name FROM categories").fetchall():
                try:
                    if clean_category_name(row["name"]) != row["name"]:
                        errors.append(f"{row['id']}: category name is not normalized")
                except ValueError as exc:
                    errors.append(f"{row['id']}: {exc}")
            orphan_categories = connection.execute(
                """SELECT COUNT(*) FROM todos t
                LEFT JOIN categories c ON c.id = t.category_id WHERE c.id IS NULL"""
            ).fetchone()[0]
            if orphan_categories:
                errors.append(f"todos with missing category_id: {orphan_categories}")
            mismatched_names = connection.execute(
                """SELECT COUNT(*) FROM todos t
                JOIN categories c ON c.id = t.category_id WHERE t.category != c.name"""
            ).fetchone()[0]
            if mismatched_names:
                errors.append(f"todos with stale category name: {mismatched_names}")
            orphan = connection.execute(
                """SELECT COUNT(*) FROM reminders r
                LEFT JOIN todos t ON t.id = r.todo_id WHERE t.id IS NULL"""
            ).fetchone()[0]
            if orphan:
                errors.append(f"orphan reminders: {orphan}")
            rows = connection.execute("SELECT * FROM reminders").fetchall()
            for row in rows:
                if row["status"] == "scheduled" and not row["bridge_schedule_id"]:
                    errors.append(f"{row['id']}: scheduled without Bridge id")
                try:
                    moment = parse_moment(row["remind_at"])
                except ValueError as exc:
                    errors.append(f"{row['id']}: {exc}")
                    continue
                if row["cron"] != cron_for(moment):
                    errors.append(f"{row['id']}: cron does not match remind_at")
        return errors


def category_line(category: Category) -> str:
    details = []
    if category.is_default:
        details.append("默认")
    details.append(f"未完成 {category.pending_count} 条")
    details.append(f"历史 {category.history_count} 条")
    return f"- {category.name}（{'；'.join(details)}）"


def todo_text(todo: Todo, reminders: Sequence[Reminder] = ()) -> str:
    lines = [f"ID：{todo.id}", f"标题：{todo.title}", f"备注：{todo.note or '无'}", f"分类：{todo.category}"]
    if todo.due_at:
        moment = parse_moment(todo.due_at)
        lines.append(f"日期：{moment:%Y-%m-%d}（全天）" if todo.all_day else f"时间：{moment:%Y-%m-%d %H:%M}")
    else:
        lines.append("日期：未设置")
    active = [item for item in reminders if item.status in REMINDER_ACTIVE]
    lines.append("提醒：" + ("、".join(f"{parse_moment(item.remind_at):%Y-%m-%d %H:%M} [{item.status}]" for item in active) or "无"))
    lines.append(f"状态：{todo.status}")
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="todos in this workspace")
    parser.add_argument("--data-root", help="todos data directory")
    subparsers = parser.add_subparsers(dest="command", required=True)

    add = subparsers.add_parser("add")
    add.add_argument("--title", required=True)
    add.add_argument("--note", default="")
    add.add_argument("--category", default=None)
    due = add.add_mutually_exclusive_group()
    due.add_argument("--due")
    due.add_argument("--due-date")
    add.add_argument("--remind-at", action="append", default=[])
    add.add_argument("--no-default-reminder", action="store_true")

    listing = subparsers.add_parser("list")
    listing.add_argument("--status", choices=(*TODO_STATUSES, "all"), default="pending")
    listing.add_argument("--date")
    listing.add_argument("--category")
    listing.add_argument("--json", action="store_true")
    listing.add_argument("--read-only", action="store_true", help="read without initializing or modifying data")

    search = subparsers.add_parser("search")
    search.add_argument("query")
    search.add_argument("--json", action="store_true")

    show = subparsers.add_parser("show")
    show.add_argument("todo_id")

    edit = subparsers.add_parser("edit")
    edit.add_argument("todo_id")
    edit.add_argument("--title")
    edit.add_argument("--note")
    edit.add_argument("--category")

    reschedule = subparsers.add_parser("reschedule")
    reschedule.add_argument("todo_id")
    due = reschedule.add_mutually_exclusive_group()
    due.add_argument("--due")
    due.add_argument("--due-date")
    due.add_argument("--clear-due", action="store_true")
    reschedule.add_argument("--remind-at", action="append", default=[])
    reschedule.add_argument("--clear-reminders", action="store_true")
    reschedule.add_argument("--no-default-reminder", action="store_true")

    for name in ("complete", "cancel"):
        command = subparsers.add_parser(name)
        command.add_argument("todo_id")

    category_cmd = subparsers.add_parser("category")
    category_sub = category_cmd.add_subparsers(dest="category_command", required=True)

    cat_list = category_sub.add_parser("list")
    cat_list.add_argument("--json", action="store_true")
    cat_list.add_argument("--read-only", action="store_true", help="read without initializing or modifying data")

    cat_add = category_sub.add_parser("add")
    cat_add.add_argument("name")

    cat_rename = category_sub.add_parser("rename")
    cat_rename.add_argument("old_name")
    cat_rename.add_argument("new_name")

    cat_delete = category_sub.add_parser("delete")
    cat_delete.add_argument("name")
    cat_delete_target = cat_delete.add_mutually_exclusive_group()
    cat_delete_target.add_argument("--to-default", action="store_true")
    cat_delete_target.add_argument("--move-to")

    fire = subparsers.add_parser("fire")
    fire.add_argument("--reminder-id", required=True)

    subparsers.add_parser("export")
    subparsers.add_parser("verify")
    return parser


def main(argv: Iterable[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    service = TodoService(args.data_root, read_only=getattr(args, "read_only", False))
    try:
        if args.command == "add":
            todo, failures = service.add(
                title=args.title, note=args.note, category=args.category,
                due=args.due, due_date=args.due_date, remind_at=args.remind_at,
                no_default_reminder=args.no_default_reminder,
            )
            print(todo_text(todo, service._reminders(todo.id)))
            print(f"视图：{display_path(service.current_md)}")
            if failures:
                print("提醒创建失败：" + "；".join(failures), file=sys.stderr)
                return 3
        elif args.command == "list":
            todos = service.list(status=args.status, day=args.date, category=args.category)
            if args.json:
                print(json.dumps([todo.__dict__ for todo in todos], ensure_ascii=False, indent=2))
            else:
                print("\n\n".join(todo_text(todo, service._reminders(todo.id)) for todo in todos) or "暂无待办。")
        elif args.command == "search":
            todos = service.search(args.query)
            if args.json:
                print(json.dumps([todo.__dict__ for todo in todos], ensure_ascii=False, indent=2))
            else:
                print("\n\n".join(todo_text(todo, service._reminders(todo.id)) for todo in todos) or "没有匹配的待办。")
        elif args.command == "show":
            todo = service._todo(args.todo_id)
            print(todo_text(todo, service._reminders(todo.id)))
        elif args.command == "edit":
            todo = service.edit(args.todo_id, title=args.title, note=args.note, category=args.category)
            print(todo_text(todo, service._reminders(todo.id)))
        elif args.command == "reschedule":
            todo, failures = service.reschedule(
                args.todo_id, due=args.due, due_date=args.due_date,
                clear_due=args.clear_due, remind_at=args.remind_at,
                clear_reminders=args.clear_reminders,
                no_default_reminder=args.no_default_reminder,
            )
            print(todo_text(todo, service._reminders(todo.id)))
            if failures:
                print("提醒调整存在问题：" + "；".join(failures), file=sys.stderr)
                return 3
        elif args.command in ("complete", "cancel"):
            status = "completed" if args.command == "complete" else "cancelled"
            todo, failures = service.close(args.todo_id, status)
            print(todo_text(todo, service._reminders(todo.id)))
            if failures:
                print("部分 Bridge 任务清理失败：" + "；".join(failures), file=sys.stderr)
                return 3
        elif args.command == "category":
            if args.category_command == "list":
                categories = service.list_categories()
                if args.json:
                    print(json.dumps([item.to_dict() for item in categories], ensure_ascii=False, indent=2))
                else:
                    print("\n".join(category_line(item) for item in categories))
            elif args.category_command == "add":
                created = service.add_category(args.name)
                categories = service.list_categories()
                summary = "、".join(
                    f"{item.name}（默认）" if item.is_default else item.name for item in categories
                )
                print(f"已新增分类：{created.name}")
                print(f"当前分类：{summary}")
            elif args.category_command == "rename":
                updated, pending_count, history_count = service.rename_category(
                    args.old_name, args.new_name
                )
                suffix = "（默认分类）" if updated.is_default else ""
                print(f"已重命名分类：{clean_category_name(args.old_name)} -> {updated.name}{suffix}")
                print(f"已同步更新待办：未完成 {pending_count} 条，历史 {history_count} 条")
            elif args.category_command == "delete":
                removed, target, pending_count, history_count = service.delete_category(
                    args.name, move_to=args.move_to, to_default=args.to_default,
                )
                print(f"已删除分类：{removed.name}")
                if pending_count + history_count > 0 and target is not None:
                    print(
                        f"已迁移待办至「{target.name}」：未完成 {pending_count} 条，历史 {history_count} 条"
                    )
        elif args.command == "fire":
            print(service.fire(args.reminder_id))
        elif args.command == "export":
            service.export()
            print(display_path(service.current_md))
        elif args.command == "verify":
            errors = service.verify()
            if errors:
                for error in errors:
                    print(error, file=sys.stderr)
                return 1
            print("ok")
    except (OSError, sqlite3.Error, subprocess.SubprocessError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

