#!/usr/bin/env python3
"""SQLite ledger for an agent workspace.

The bridge should call this module only after a user confirms a pending
record. A transaction describes the business event; postings describe its
signed effect on one or more accounts.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import shutil
import sqlite3
import sys
import tarfile
import tempfile
import uuid
from dataclasses import dataclass, fields
from datetime import date as date_type
from datetime import datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Iterable, Sequence


TRANSACTION_FIELDS = (
    "transaction_id", "date", "transaction_type", "amount", "currency",
    "category", "description", "counterparty", "note", "created_at",
    "correction_of",
)
POSTING_FIELDS = (
    "posting_id", "transaction_id", "date", "transaction_type", "currency",
    "category", "description", "account", "amount_signed", "counterparty",
    "note", "created_at", "correction_of",
)
ACCOUNT_FIELDS = (
    "id", "name", "type", "currency", "opening_balance", "opening_date",
    "created_at", "note", "active",
)
SIMPLE_FIELDS = (
    "entry_id", "date", "amount_signed", "currency", "category", "description",
    "account", "counterparty", "note", "created_at", "correction_of",
)
MODES = {"standard", "simple"}

MODULE_ROOT = Path(__file__).resolve().parents[1]
# Installed as <workspace>/kits/<id>; the bridge exports the actual run
# directory so a run started after a `/cd` still yields workspace paths.
WORKSPACE_ROOT = Path(os.environ.get("LARK_CHANNEL_WORKSPACE") or MODULE_ROOT.parent.parent)
DEFAULT_DATA_ROOT = MODULE_ROOT / "data"

TRANSACTION_TYPES = {
    "expense": "支出", "income": "收入", "transfer": "转账",
    "refund": "退款", "loan": "借款", "repayment": "还款",
}
TYPE_ALIASES = {
    **{key: key for key in TRANSACTION_TYPES},
    **{value: key for key, value in TRANSACTION_TYPES.items()},
    "消费": "expense", "进账": "income", "收款": "income",
    "内部转账": "transfer", "还钱": "repayment",
}


@dataclass(frozen=True)
class Account:
    id: str
    name: str
    type: str
    currency: str
    opening_balance: str
    opening_date: str
    created_at: str
    note: str
    active: int = 1

    def as_dict(self) -> dict[str, str]:
        return {field.name: str(getattr(self, field.name)) for field in fields(self)}


@dataclass(frozen=True)
class Posting:
    posting_id: str
    transaction_id: str
    date: str
    transaction_type: str
    currency: str
    category: str
    description: str
    account: str
    amount_signed: str
    counterparty: str
    note: str
    created_at: str
    correction_of: str

    def as_dict(self) -> dict[str, str]:
        return {field.name: str(getattr(self, field.name)) for field in fields(self)}


@dataclass(frozen=True)
class SimpleEntry:
    entry_id: str
    date: str
    amount_signed: str
    currency: str
    category: str
    description: str
    account: str
    counterparty: str
    note: str
    created_at: str
    correction_of: str

    def as_dict(self) -> dict[str, str]:
        return {field.name: str(getattr(self, field.name)) for field in fields(self)}


def _normalise_date(value: str) -> str:
    try:
        return date_type.fromisoformat(value).isoformat()
    except (TypeError, ValueError) as exc:
        raise ValueError("date must use YYYY-MM-DD") from exc


def _normalise_mode(value: str) -> str:
    mode = str(value).strip().lower()
    if mode not in MODES:
        raise ValueError("mode must be one of: standard, simple")
    return mode


def _normalise_amount(value: str | Decimal | int | float) -> Decimal:
    try:
        amount = Decimal(str(value)).quantize(Decimal("0.01"))
    except (InvalidOperation, ValueError) as exc:
        raise ValueError("amount must be a valid number") from exc
    if amount <= 0:
        raise ValueError("amount must be greater than zero")
    return amount


def _normalise_signed(value: str | Decimal | int | float) -> Decimal:
    try:
        amount = Decimal(str(value)).quantize(Decimal("0.01"))
    except (InvalidOperation, ValueError) as exc:
        raise ValueError("signed amount must be a valid number") from exc
    if amount == 0:
        raise ValueError("signed amount must not be zero")
    return amount


def _amount_text(value: Decimal) -> str:
    return format(value.quantize(Decimal("0.01")), "f")


def _normalise_type(value: str) -> str:
    transaction_type = TYPE_ALIASES.get(value.strip().lower())
    if transaction_type is None:
        raise ValueError("transaction_type must be one of: " + ", ".join(TRANSACTION_TYPES))
    return transaction_type


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _escape_markdown(value: str) -> str:
    return value.replace("\\", "\\\\").replace("|", "\\|").replace("\n", "<br>")


def _display_path(path: Path) -> str:
    """Return a workspace-relative path when possible, else the absolute path."""
    resolved = Path(path).resolve()
    try:
        return resolved.relative_to(WORKSPACE_ROOT.resolve()).as_posix()
    except ValueError:
        return str(resolved)


class Ledger:
    """Own accounts, transactions, postings, and generated views."""

    def __init__(self, root: str | Path | None = None) -> None:
        if root is None:
            self.root = DEFAULT_DATA_ROOT
        else:
            candidate = Path(root).expanduser()
            # Resolve a relative root against the workspace, not the shell cwd,
            # so commands behave the same no matter where they are invoked.
            self.root = candidate if candidate.is_absolute() else WORKSPACE_ROOT / candidate
        self.db_path = self.root / "ledger.db"
        self.mode_path = self.root / "mode.json"
        self.mode_marker_path = self.root / "MODE.md"
        self.backup_dir = self.root / "backups"
        self.ledger_csv_path = self.root / "ledger.csv"
        self.accounts_csv_path = self.root / "accounts.csv"
        self.ledger_md_path = self.root / "ledger.md"

    def mode(self) -> str:
        """Return the active mode, treating pre-mode ledgers as standard."""
        if not self.mode_path.exists():
            if not self.db_path.exists():
                return "simple"
            with sqlite3.connect(self.db_path) as connection:
                tables = {
                    row[0] for row in connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                    )
                }
            return "simple" if "simple_entries" in tables else "standard"
        try:
            payload = json.loads(self.mode_path.read_text(encoding="utf-8"))
            return _normalise_mode(payload["mode"])
        except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
            raise ValueError(f"invalid mode configuration: {self.mode_path}") from exc

    def _write_mode(self, mode: str, *, initialized_at: str | None = None) -> None:
        mode = _normalise_mode(mode)
        initialized_at = initialized_at or _now()
        self.root.mkdir(parents=True, exist_ok=True)
        self.mode_path.write_text(
            json.dumps(
                {"mode": mode, "initialized_at": initialized_at},
                ensure_ascii=False, indent=2,
            ) + "\n",
            encoding="utf-8",
        )
        label = "标准模式" if mode == "standard" else "简单模式"
        rules = (
            "账户、余额、转账和期初余额均按标准账本规则维护。"
            if mode == "standard" else
            "日期默认当天；金额默认按支出；收入需明确说明；账户和用途均为可选。"
        )
        self.mode_marker_path.write_text(
            "# 当前记账模式\n\n"
            f"- 模式：{label}\n"
            f"- 初始化时间：{initialized_at}\n"
            f"- 规则：{rules}\n\n"
            "更换模式会先备份当前账本，再清空当前环境并重新开始。\n",
            encoding="utf-8",
        )

    def _require_mode(self, expected: str) -> None:
        if not self.mode_path.exists() and not self.db_path.exists():
            return
        actual = self.mode()
        if actual != expected:
            label = "标准" if expected == "standard" else "简单"
            raise ValueError(f"当前为{actual}模式，不能执行{label}模式操作")

    def connect(self) -> sqlite3.Connection:
        self.root.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.db_path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        return connection

    def init(self, mode: str = "simple") -> None:
        mode = _normalise_mode(mode)
        if self.mode_path.exists() and self.mode() != mode:
            raise ValueError("active mode differs; use reinitialize before changing mode")
        if not self.mode_path.exists() and self.db_path.exists():
            with sqlite3.connect(self.db_path) as existing:
                tables = {
                    row[0] for row in existing.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                    )
                }
            if mode == "simple" and "accounts" in tables:
                raise ValueError("existing standard ledger requires reinitialize before simple mode")
            if mode == "standard" and "simple_entries" in tables:
                raise ValueError("existing simple ledger requires reinitialize before standard mode")
        if self.db_path.exists() and self.mode() == "simple" and mode == "standard":
            raise ValueError("simple ledger cannot be opened as standard")
        self.root.mkdir(parents=True, exist_ok=True)
        with self.connect() as connection:
            if mode == "standard":
                connection.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS accounts (
                        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
                        type TEXT NOT NULL DEFAULT 'asset',
                        currency TEXT NOT NULL DEFAULT 'CNY',
                        opening_balance TEXT NOT NULL DEFAULT '0.00',
                        opening_date TEXT NOT NULL, created_at TEXT NOT NULL,
                        note TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1
                    );
                    CREATE TABLE IF NOT EXISTS transactions (
                        id TEXT PRIMARY KEY, date TEXT NOT NULL,
                        transaction_type TEXT NOT NULL, amount TEXT NOT NULL,
                        currency TEXT NOT NULL DEFAULT 'CNY',
                        category TEXT NOT NULL DEFAULT '', description TEXT NOT NULL,
                        counterparty TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
                        created_at TEXT NOT NULL, correction_of TEXT NOT NULL DEFAULT ''
                    );
                    CREATE TABLE IF NOT EXISTS postings (
                        id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL REFERENCES transactions(id),
                        account_id TEXT NOT NULL REFERENCES accounts(id),
                        amount_signed TEXT NOT NULL, currency TEXT NOT NULL,
                        posting_order INTEGER NOT NULL DEFAULT 0,
                        UNIQUE(transaction_id, account_id)
                    );
                    CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
                    CREATE INDEX IF NOT EXISTS idx_postings_account ON postings(account_id);
                    """
                )
            else:
                connection.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS simple_entries (
                        id TEXT PRIMARY KEY, date TEXT NOT NULL,
                        amount_signed TEXT NOT NULL CHECK (CAST(amount_signed AS DECIMAL) <> 0),
                        currency TEXT NOT NULL DEFAULT 'CNY',
                        category TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
                        account TEXT NOT NULL DEFAULT '', counterparty TEXT NOT NULL DEFAULT '',
                        note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
                        correction_of TEXT NOT NULL DEFAULT ''
                    );
                    CREATE INDEX IF NOT EXISTS idx_simple_entries_date ON simple_entries(date);
                    """
                )
        if not self.mode_path.exists():
            self._write_mode(mode)
        elif not self.mode_marker_path.exists():
            payload = json.loads(self.mode_path.read_text(encoding="utf-8"))
            self._write_mode(mode, initialized_at=payload.get("initialized_at"))

    def add_account(
        self, *, name: str, opening_balance: str | Decimal | int | float = 0,
        account_type: str = "asset", currency: str = "CNY",
        opening_date: str | None = None, note: str = "",
        account_id: str | None = None, created_at: str | None = None,
    ) -> Account:
        self._require_mode("standard")
        self.init("standard")
        name = name.strip()
        if not name:
            raise ValueError("account name must not be empty")
        try:
            opening = Decimal(str(opening_balance)).quantize(Decimal("0.01"))
        except (InvalidOperation, ValueError) as exc:
            raise ValueError("opening_balance must be a valid number") from exc
        account = Account(
            id=account_id or uuid.uuid4().hex, name=name,
            type=account_type.strip() or "asset",
            currency=currency.strip().upper() or "CNY",
            opening_balance=_amount_text(opening),
            opening_date=_normalise_date(opening_date or date_type.today().isoformat()),
            created_at=created_at or _now(), note=note.strip(),
        )
        with self.connect() as connection:
            connection.execute(
                "INSERT INTO accounts (id, name, type, currency, opening_balance, opening_date, created_at, note, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                tuple(account.as_dict()[field] for field in ACCOUNT_FIELDS),
            )
        self.export()
        return account

    def accounts(self, *, active_only: bool = False) -> list[Account]:
        self._require_mode("standard")
        self.init("standard")
        query = "SELECT " + ", ".join(ACCOUNT_FIELDS) + " FROM accounts"
        if active_only:
            query += " WHERE active = 1"
        query += " ORDER BY name, id"
        with self.connect() as connection:
            rows = connection.execute(query).fetchall()
        return [Account(**dict(row)) for row in rows]

    def _account(self, connection: sqlite3.Connection, value: str) -> sqlite3.Row:
        row = connection.execute(
            "SELECT * FROM accounts WHERE id = ? OR name = ?", (value, value)
        ).fetchone()
        if row is None:
            raise ValueError(f"account does not exist: {value}")
        return row

    def add(
        self, *, date: str | None, direction: str, amount: str | Decimal | int | float,
        account: str, currency: str = "CNY", category: str = "",
        description: str, counterparty: str = "", note: str = "",
        signed_amount: str | Decimal | int | float | None = None,
        correction_of: str = "", transaction_id: str | None = None,
        created_at: str | None = None,
    ) -> str:
        """Add a confirmed one-account event such as income or expense."""
        self._require_mode("standard")
        self.init("standard")
        if not date:
            raise ValueError(
                "date is required in standard mode; ask the user whether the date is today"
            )
        transaction_type = _normalise_type(direction)
        if transaction_type == "transfer":
            raise ValueError("use add_transfer for an internal transfer")
        if not description.strip():
            raise ValueError("description must not be empty")
        positive = _normalise_amount(amount)
        if signed_amount is not None:
            posting_amount = _normalise_signed(signed_amount)
        elif transaction_type in {"income", "refund"}:
            posting_amount = positive
        elif transaction_type == "expense":
            posting_amount = -positive
        else:
            raise ValueError("loan and repayment require signed_amount")
        return self._insert_transaction(
            date=date, transaction_type=transaction_type, amount=positive,
            currency=currency, category=category, description=description,
            counterparty=counterparty, note=note, postings=[(account, posting_amount)],
            correction_of=correction_of, transaction_id=transaction_id, created_at=created_at,
        )

    def add_transfer(
        self, *, date: str | None, amount: str | Decimal | int | float,
        from_account: str, to_account: str, currency: str = "CNY",
        description: str = "账户间转账", category: str = "", note: str = "",
        correction_of: str = "", transaction_id: str | None = None,
        created_at: str | None = None,
    ) -> str:
        """Add one internal transfer with a negative and positive posting."""
        self._require_mode("standard")
        self.init("standard")
        if not date:
            raise ValueError(
                "date is required in standard mode; ask the user whether the date is today"
            )
        if from_account == to_account:
            raise ValueError("from_account and to_account must differ")
        value = _normalise_amount(amount)
        return self._insert_transaction(
            date=date, transaction_type="transfer", amount=value, currency=currency,
            category=category, description=description, counterparty="", note=note,
            postings=[(from_account, -value), (to_account, value)],
            correction_of=correction_of, transaction_id=transaction_id, created_at=created_at,
        )

    def add_simple(
        self, *, amount: str | Decimal | int | float,
        description: str = "", date: str | None = None,
        direction: str = "expense", currency: str = "CNY", category: str = "",
        account: str = "", counterparty: str = "", note: str = "",
        correction_of: str = "", entry_id: str | None = None,
        created_at: str | None = None,
    ) -> str:
        """Add a simple signed entry; omitted dates mean today."""
        self._require_mode("simple")
        self.init("simple")
        value = _normalise_amount(amount)
        direction_key = _normalise_type(direction) if direction else "expense"
        if direction_key in {"income", "refund"}:
            signed = value
        elif direction_key == "expense":
            signed = -value
        else:
            raise ValueError("simple mode only accepts income or expense")
        return self._insert_simple(
            date=date or date_type.today().isoformat(), amount_signed=signed,
            currency=currency, category=category, description=description,
            account=account, counterparty=counterparty, note=note,
            correction_of=correction_of, entry_id=entry_id, created_at=created_at,
        )

    def _insert_simple(
        self, *, date: str, amount_signed: Decimal, currency: str, category: str,
        description: str, account: str, counterparty: str, note: str,
        correction_of: str, entry_id: str | None, created_at: str | None,
    ) -> str:
        self._require_mode("simple")
        self.init("simple")
        date = _normalise_date(date)
        entry_id = entry_id or uuid.uuid4().hex
        created_at = created_at or _now()
        if correction_of:
            with self.connect() as connection:
                exists = connection.execute(
                    "SELECT 1 FROM simple_entries WHERE id = ?", (correction_of,)
                ).fetchone()
            if exists is None:
                raise ValueError("correction_of does not reference an existing simple entry")
        with self.connect() as connection:
            connection.execute(
                """INSERT INTO simple_entries
                (id, date, amount_signed, currency, category, description, account,
                 counterparty, note, created_at, correction_of)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    entry_id, date, _amount_text(_normalise_signed(amount_signed)),
                    currency.strip().upper() or "CNY", category.strip(), description.strip(),
                    account.strip(), counterparty.strip(), note.strip(), created_at,
                    correction_of.strip(),
                ),
            )
        self.export_simple()
        return entry_id

    def simple_entries(self) -> list[SimpleEntry]:
        self._require_mode("simple")
        self.init("simple")
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT id AS entry_id, date, amount_signed, currency, category, description, "
                "account, counterparty, note, created_at, correction_of "
                "FROM simple_entries ORDER BY date, created_at, id"
            ).fetchall()
        return [SimpleEntry(**dict(row)) for row in rows]

    def simple_total(self) -> str:
        entries = self.simple_entries()
        return _amount_text(sum((Decimal(entry.amount_signed) for entry in entries), Decimal("0")))

    def export_simple(self) -> None:
        self._require_mode("simple")
        self.init("simple")
        entries = self.simple_entries()
        with self.ledger_csv_path.open("w", encoding="utf-8", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=SIMPLE_FIELDS)
            writer.writeheader()
            writer.writerows(entry.as_dict() for entry in entries)
        self.ledger_md_path.write_text(
            self._simple_markdown(entries, "简单账本"), encoding="utf-8"
        )
        by_month: dict[str, list[SimpleEntry]] = {}
        for entry in entries:
            by_month.setdefault(entry.date[:7], []).append(entry)
        for month, month_entries in by_month.items():
            (self.root / f"{month}.md").write_text(
                self._simple_markdown(month_entries, f"{month} 简单账本"), encoding="utf-8"
            )

    @staticmethod
    def _simple_markdown(entries: Sequence[SimpleEntry], title: str) -> str:
        lines = [
            f"# {title}", "",
            "<!-- Generated from ledger.db; edit pending entries before confirmation instead. -->",
            "",
            "| 日期 | 金额 | 内容 | 账户 | 类别 | 对方 | 备注 |",
            "| --- | ---: | --- | --- | --- | --- | --- |",
        ]
        for entry in entries:
            values = (
                entry.date, f"{entry.amount_signed} {entry.currency}", entry.description,
                entry.account, entry.category, entry.counterparty, entry.note,
            )
            lines.append("| " + " | ".join(_escape_markdown(value) for value in values) + " |")
        lines.append("")
        return "\n".join(lines)

    def reinitialize(self, mode: str, *, confirm: bool = False) -> Path:
        """Back up the active ledger and start an empty ledger in ``mode``."""
        mode = _normalise_mode(mode)
        if not confirm:
            raise ValueError("reinitialize requires explicit confirmation")
        self.root.mkdir(parents=True, exist_ok=True)
        old_mode = self.mode()
        timestamp = datetime.now().astimezone().strftime("%Y%m%d-%H%M%S-%f")
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        archive = self.backup_dir / f"{timestamp}-{old_mode}.tar.gz"
        with tarfile.open(archive, "w:gz") as stream:
            for path in sorted(self.root.iterdir()):
                if path.name == self.backup_dir.name:
                    continue
                stream.add(path, arcname=path.name)
        for path in list(self.root.iterdir()):
            if path.name == self.backup_dir.name:
                continue
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            else:
                path.unlink()
        self.init(mode)
        return archive

    def switch_mode(self, mode: str, *, confirm: bool = False) -> Path:
        """User-facing alias for reinitializing the ledger in another mode."""
        return self.reinitialize(mode, confirm=confirm)

    def import_standard_backup(self, backup: str | Path, *, confirm: bool = False) -> int:
        """Import postings from a standard backup into the active simple ledger."""
        self._require_mode("simple")
        if not confirm:
            raise ValueError("import requires explicit confirmation")
        backup = Path(backup).expanduser()
        if not backup.is_absolute():
            backup = WORKSPACE_ROOT / backup
        if not backup.exists():
            raise ValueError(f"backup does not exist: {_display_path(backup)}")
        with tempfile.TemporaryDirectory() as temporary:
            temporary_path = Path(temporary)
            try:
                with tarfile.open(backup, "r:gz") as stream:
                    try:
                        stream.extractall(temporary_path, filter="data")
                    except TypeError:
                        # Extraction filters only exist from 3.10.12/3.11.4 on.
                        stream.extractall(temporary_path)
            except (tarfile.TarError, OSError) as exc:
                raise ValueError("backup must be a readable .tar.gz ledger backup") from exc
            mode_file = temporary_path / "mode.json"
            source_mode = "standard"
            if mode_file.exists():
                try:
                    source_mode = _normalise_mode(json.loads(mode_file.read_text(encoding="utf-8"))["mode"])
                except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
                    raise ValueError("backup has an invalid mode marker") from exc
            if source_mode != "standard":
                raise ValueError("only standard backups can be imported into simple mode")
            source_db = temporary_path / "ledger.db"
            if not source_db.exists():
                raise ValueError("backup does not contain ledger.db")
            connection = sqlite3.connect(source_db)
            connection.row_factory = sqlite3.Row
            try:
                rows = connection.execute(
                    """SELECT p.amount_signed, p.currency, t.date, t.category,
                    t.description, a.name AS account, t.counterparty, t.note,
                    t.id AS transaction_id
                    FROM postings p JOIN transactions t ON t.id = p.transaction_id
                    JOIN accounts a ON a.id = p.account_id
                    ORDER BY t.date, t.created_at, t.id, p.posting_order, p.id"""
                ).fetchall()
            except sqlite3.Error as exc:
                raise ValueError("backup does not contain a standard ledger") from exc
            finally:
                connection.close()
            for row in rows:
                signed = _normalise_signed(row["amount_signed"])
                self._insert_simple(
                    date=row["date"], amount_signed=signed, currency=row["currency"],
                    category=row["category"], description=row["description"],
                    account=row["account"], counterparty=row["counterparty"],
                    note=(row["note"] + "；由标准账本导入；原交易 " + row["transaction_id"]).strip("；"),
                    correction_of="", entry_id=None, created_at=None,
                )
            return len(rows)

    def _insert_transaction(
        self, *, date: str, transaction_type: str, amount: Decimal, currency: str,
        category: str, description: str, counterparty: str, note: str,
        postings: Sequence[tuple[str, Decimal]], correction_of: str,
        transaction_id: str | None, created_at: str | None,
    ) -> str:
        self._require_mode("standard")
        self.init("standard")
        date = _normalise_date(date)
        currency = currency.strip().upper() or "CNY"
        transaction_id = transaction_id or uuid.uuid4().hex
        created_at = created_at or _now()
        with self.connect() as connection:
            resolved: list[tuple[str, Decimal]] = []
            for account, signed_amount in postings:
                row = self._account(connection, account.strip())
                if row["currency"] != currency:
                    raise ValueError("transaction currency must match every account")
                resolved.append((row["id"], _normalise_signed(signed_amount)))
            if correction_of:
                exists = connection.execute(
                    "SELECT 1 FROM transactions WHERE id = ?", (correction_of,)
                ).fetchone()
                if exists is None:
                    raise ValueError("correction_of does not reference an existing transaction")
            connection.execute(
                "INSERT INTO transactions (id, date, transaction_type, amount, currency, category, description, counterparty, note, created_at, correction_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (transaction_id, date, transaction_type, _amount_text(amount), currency,
                 category.strip(), description.strip(), counterparty.strip(), note.strip(),
                 created_at, correction_of.strip()),
            )
            for posting_order, (account_id, signed_amount) in enumerate(resolved):
                connection.execute(
                    "INSERT INTO postings (id, transaction_id, account_id, amount_signed, currency, posting_order) VALUES (?, ?, ?, ?, ?, ?)",
                    (uuid.uuid4().hex, transaction_id, account_id,
                     _amount_text(signed_amount), currency, posting_order),
                )
        self.export()
        return transaction_id

    def postings(self) -> list[Posting]:
        self._require_mode("standard")
        self.init("standard")
        query = """
            SELECT p.id AS posting_id, t.id AS transaction_id, t.date,
                   t.transaction_type, t.currency, t.category, t.description,
                   a.name AS account, p.amount_signed, t.counterparty,
                   t.note, t.created_at, t.correction_of
            FROM postings p JOIN transactions t ON t.id = p.transaction_id
            JOIN accounts a ON a.id = p.account_id
            ORDER BY t.date, t.created_at, t.id, p.posting_order, p.id
        """
        with self.connect() as connection:
            rows = connection.execute(query).fetchall()
        return [Posting(**dict(row)) for row in rows]

    def balances(self) -> list[tuple[Account, str]]:
        self._require_mode("standard")
        self.init("standard")
        result: list[tuple[Account, str]] = []
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT " + ", ".join(ACCOUNT_FIELDS) + " FROM accounts ORDER BY name, id"
            ).fetchall()
            for row in rows:
                change = connection.execute(
                    "SELECT COALESCE(SUM(CAST(amount_signed AS DECIMAL)), 0) FROM postings WHERE account_id = ?",
                    (row["id"],),
                ).fetchone()[0]
                balance = Decimal(row["opening_balance"]) + Decimal(str(change))
                result.append((Account(**dict(row)), _amount_text(balance)))
        return result

    def export_active(self) -> None:
        """Regenerate the derived views for whichever mode is active.

        Writes already refresh the views, so this exists to rebuild them when
        they were deleted or edited by hand. It used to be standard-only, which
        made `export` fail in simple mode for no user-visible reason.
        """
        if self.mode() == "simple":
            self.export_simple()
        else:
            self.export()

    def export(self) -> None:
        """Regenerate total CSV, account CSV, total Markdown, and monthly views."""
        self._require_mode("standard")
        self.init("standard")
        postings = self.postings()
        self.root.mkdir(parents=True, exist_ok=True)
        with self.ledger_csv_path.open("w", encoding="utf-8", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=POSTING_FIELDS)
            writer.writeheader()
            writer.writerows(posting.as_dict() for posting in postings)
        with self.accounts_csv_path.open("w", encoding="utf-8", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=ACCOUNT_FIELDS + ("balance",))
            writer.writeheader()
            for account, balance in self.balances():
                row = account.as_dict()
                row["balance"] = balance
                writer.writerow(row)
        self.ledger_md_path.write_text(self._markdown(postings, "总账本"), encoding="utf-8")
        by_month: dict[str, list[Posting]] = {}
        for posting in postings:
            by_month.setdefault(posting.date[:7], []).append(posting)
        for month, month_postings in by_month.items():
            (self.root / f"{month}.md").write_text(
                self._markdown(month_postings, f"{month} 账本"), encoding="utf-8"
            )

    @staticmethod
    def _markdown(postings: Sequence[Posting], title: str) -> str:
        lines = [
            f"# {title}", "",
            "<!-- Generated from ledger.db; edit pending entries before confirmation instead. -->",
            "",
            "| 日期 | 类型 | 内容 | 账户 | 金额变化 | 类别 | 对方 | 备注 |",
            "| --- | --- | --- | --- | ---: | --- | --- | --- |",
        ]
        for posting in postings:
            values = (
                posting.date,
                TRANSACTION_TYPES.get(posting.transaction_type, posting.transaction_type),
                posting.description, posting.account,
                f"{posting.amount_signed} {posting.currency}", posting.category,
                posting.counterparty, posting.note,
            )
            lines.append("| " + " | ".join(_escape_markdown(value) for value in values) + " |")
        lines.append("")
        return "\n".join(lines)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="SQLite account ledger")
    parser.add_argument(
        "--root", default=None,
        help=f"ledger data directory (default: {_display_path(DEFAULT_DATA_ROOT)})",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    init = subparsers.add_parser("init")
    init.add_argument("--mode", choices=sorted(MODES), default="simple")
    subparsers.add_parser("export")
    subparsers.add_parser("balances")
    subparsers.add_parser("list")
    subparsers.add_parser("mode")
    reinitialize = subparsers.add_parser("reinitialize")
    reinitialize.add_argument("--mode", choices=sorted(MODES), required=True)
    reinitialize.add_argument("--confirm", action="store_true")
    switch = subparsers.add_parser("switch")
    switch.add_argument("--mode", choices=sorted(MODES), required=True)
    switch.add_argument("--confirm", action="store_true")
    import_standard = subparsers.add_parser("import-standard")
    import_standard.add_argument("--backup", required=True)
    import_standard.add_argument("--confirm", action="store_true")
    account = subparsers.add_parser("add-account")
    account.add_argument("--name", required=True)
    account.add_argument("--opening-balance", default="0")
    account.add_argument("--type", dest="account_type", default="asset")
    account.add_argument("--currency", default="CNY")
    account.add_argument("--opening-date")
    account.add_argument("--note", default="")
    account.add_argument("--id", dest="account_id")
    add = subparsers.add_parser("add")
    add.add_argument("--date", required=True)
    add.add_argument("--direction", required=True)
    add.add_argument("--amount", required=True)
    add.add_argument("--account", required=True)
    add.add_argument("--currency", default="CNY")
    add.add_argument("--category", default="")
    add.add_argument("--description", required=True)
    add.add_argument("--counterparty", default="")
    add.add_argument("--note", default="")
    add.add_argument("--signed-amount")
    add.add_argument("--correction-of", default="")
    add.add_argument("--id", dest="transaction_id")
    transfer = subparsers.add_parser("transfer")
    transfer.add_argument("--date", required=True)
    transfer.add_argument("--amount", required=True)
    transfer.add_argument("--from", dest="from_account", required=True)
    transfer.add_argument("--to", dest="to_account", required=True)
    transfer.add_argument("--currency", default="CNY")
    transfer.add_argument("--description", default="账户间转账")
    transfer.add_argument("--category", default="")
    transfer.add_argument("--note", default="")
    transfer.add_argument("--correction-of", default="")
    transfer.add_argument("--id", dest="transaction_id")
    simple_add = subparsers.add_parser("simple-add")
    simple_add.add_argument("--amount", required=True)
    simple_add.add_argument("--direction", default="expense")
    simple_add.add_argument("--date")
    simple_add.add_argument("--currency", default="CNY")
    simple_add.add_argument("--category", default="")
    simple_add.add_argument("--description", default="")
    simple_add.add_argument("--account", default="")
    simple_add.add_argument("--counterparty", default="")
    simple_add.add_argument("--note", default="")
    simple_add.add_argument("--correction-of", default="")
    simple_add.add_argument("--id", dest="entry_id")
    subparsers.add_parser("simple-list")
    subparsers.add_parser("simple-total")
    return parser


def main(argv: Iterable[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    ledger = Ledger(args.root)
    try:
        if args.command == "init":
            ledger.init(args.mode)
            print(f"initialized {_display_path(ledger.db_path)}")
        elif args.command == "mode":
            print(ledger.mode())
        elif args.command in {"reinitialize", "switch"}:
            archive = ledger.reinitialize(args.mode, confirm=args.confirm)
            print(
                f"backed up and initialized {ledger.mode()} at "
                f"{_display_path(archive)}"
            )
        elif args.command == "import-standard":
            count = ledger.import_standard_backup(args.backup, confirm=args.confirm)
            print(f"imported {count} entries")
        elif args.command == "export":
            ledger.export_active()
            print(
                "exported "
                f"{_display_path(ledger.ledger_csv_path)}, "
                f"{_display_path(ledger.ledger_md_path)}"
            )
        elif args.command == "add-account":
            account = ledger.add_account(
                name=args.name, opening_balance=args.opening_balance,
                account_type=args.account_type, currency=args.currency,
                opening_date=args.opening_date, note=args.note, account_id=args.account_id,
            )
            print(f"saved account {account.id}")
        elif args.command == "add":
            transaction_id = ledger.add(
                date=args.date, direction=args.direction, amount=args.amount,
                account=args.account, currency=args.currency, category=args.category,
                description=args.description, counterparty=args.counterparty, note=args.note,
                signed_amount=args.signed_amount, correction_of=args.correction_of,
                transaction_id=args.transaction_id,
            )
            print(f"saved transaction {transaction_id}")
        elif args.command == "transfer":
            transaction_id = ledger.add_transfer(
                date=args.date, amount=args.amount, from_account=args.from_account,
                to_account=args.to_account, currency=args.currency,
                description=args.description, category=args.category, note=args.note,
                correction_of=args.correction_of, transaction_id=args.transaction_id,
            )
            print(f"saved transaction {transaction_id}")
        elif args.command == "balances":
            for account, balance in ledger.balances():
                print(f"{account.name}\t{balance} {account.currency}")
        elif args.command == "list":
            writer = csv.writer(sys.stdout)
            writer.writerow(POSTING_FIELDS)
            for posting in ledger.postings():
                writer.writerow([posting.as_dict()[field] for field in POSTING_FIELDS])
        elif args.command == "simple-add":
            entry_id = ledger.add_simple(
                amount=args.amount, direction=args.direction, date=args.date,
                currency=args.currency, category=args.category,
                description=args.description, account=args.account,
                counterparty=args.counterparty, note=args.note,
                correction_of=args.correction_of, entry_id=args.entry_id,
            )
            print(f"saved simple entry {entry_id}")
        elif args.command == "simple-list":
            writer = csv.writer(sys.stdout)
            writer.writerow(SIMPLE_FIELDS)
            for entry in ledger.simple_entries():
                writer.writerow([entry.as_dict()[field] for field in SIMPLE_FIELDS])
        elif args.command == "simple-total":
            print(ledger.simple_total())
    except (ValueError, sqlite3.IntegrityError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
