"""Read installed capability kits through their documented public entry points.

Every reader accepts ``(workspace, period)`` and returns a dict with a
``status``, an integer ``count`` and (for list-shaped kits) ``items``.  The
status is one of:

- ``ok``: the kit was read and returned records.
- ``empty``: the kit was read and this period has no records.
- ``unavailable``: the kit is not installed, or its public entry point is
  missing.  This is a normal degraded state, not an exception, so one missing
  kit never fails the whole report.

Readers only call the commands declared in each kit's ``README.md`` and read
the data directories those READMEs publish; they never import another kit's
internal functions.
"""

import csv
import json
import os
import re
import subprocess
import sys
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path


KITS = "kits"
COLLECT_KINDS = ("links", "documents", "texts", "images", "videos", "voices")
# Entry script per kit; ``None`` means the kit publishes data only.
READER_SCRIPTS = {"ideas": "ideas.py", "ledger": "ledger.py", "todos": "todos.py", "collect": None}


def kit_root(workspace, kit_id):
    """Return ``<workspace>/kits/<id>`` resolved against the given workspace."""
    return Path(workspace).resolve() / KITS / kit_id


def kit_available(workspace, kit_id, script=None):
    """Return the kit directory when the kit and its entry point exist."""
    root = kit_root(workspace, kit_id)
    if not (root / "AGENTS.md").is_file():
        return None
    if script is not None and not (root / "scripts" / script).is_file():
        return None
    return root


def reader_available(workspace, kit_id):
    """Return the kit directory when its declared reader can run."""
    return kit_available(workspace, kit_id, script=READER_SCRIPTS.get(kit_id))


def unavailable(kit_id, detail="能力包未安装"):
    """The single shape returned for a missing kit or missing entry point."""
    return {
        "status": "unavailable",
        "count": 0,
        "items": [],
        "reason": f"{detail}：kits/{kit_id}",
    }


def command(workspace, kit_id, *args):
    """Run a kit's public CLI from the workspace root."""
    root = kit_available(workspace, kit_id, script=f"{kit_id}.py")
    if root is None:
        raise FileNotFoundError(f"kits/{kit_id}/scripts/{kit_id}.py")
    workspace = root.parent.parent
    # Make receipts relative to this workspace even when the caller's shell
    # exported a different LARK_CHANNEL_WORKSPACE.
    environment = dict(os.environ, LARK_CHANNEL_WORKSPACE=str(workspace))
    return subprocess.run(
        [sys.executable, "-B", str(root / "scripts" / f"{kit_id}.py"), *args],
        cwd=workspace, capture_output=True, text=True, check=True, timeout=45,
        env=environment,
    ).stdout


def ideas(workspace, period):
    root = reader_available(workspace, "ideas")
    if root is None:
        return unavailable("ideas")
    option = "--date" if period["kind"] == "previous-day" else "--month"
    paths = command(workspace, "ideas", "list", option, period["key"]).splitlines()
    workspace = Path(workspace).resolve()
    source = (root / "data").resolve()
    items = []
    for relative in paths:
        path = (workspace / relative).resolve()
        if not path.is_relative_to(source):
            raise ValueError("想法列表含无效路径")
        items.append({"path": relative, "markdown": path.read_text(encoding="utf-8")})
    return {"status": "ok" if items else "empty", "count": len(items), "items": items}


def ledger(workspace, period):
    root = reader_available(workspace, "ledger")
    if root is None:
        return unavailable("ledger")
    mode = command(workspace, "ledger", "mode").strip()
    if mode not in {"simple", "standard"}:
        raise ValueError("无法识别账本模式")
    data_root = root / "data"
    export = data_root / "ledger.csv"
    rows = []
    if export.exists():
        with export.open(encoding="utf-8-sig", newline="") as stream:
            reader = csv.DictReader(stream)
            fields = {"date", "currency", "amount_signed"} | (
                {"transaction_type", "transaction_id"} if mode == "standard" else {"entry_id"}
            )
            if not fields.issubset(reader.fieldnames or ()):
                raise ValueError("账本导出缺少必要列")
            start, end = period["start"], period["end_exclusive"]
            rows = [row for row in reader if start <= date.fromisoformat(row["date"]).isoformat() < end]
    elif (data_root / "MODE.md").is_file():
        raise FileNotFoundError("活动账本缺少 CSV 导出")

    totals = {}
    transfers = set()
    for row in rows:
        amount = Decimal(row["amount_signed"])
        if not amount.is_finite():
            raise ValueError("账本金额格式错误")
        if mode == "standard" and row["transaction_type"] in {"transfer", "转账"}:
            transfers.add(row["transaction_id"])
            continue
        currency = row["currency"]
        income, expense = totals.get(currency, (Decimal(0), Decimal(0)))
        totals[currency] = income + max(amount, 0), expense - min(amount, 0)
    count = len({row["transaction_id"] if mode == "standard" else row["entry_id"] for row in rows})
    return {
        "status": "ok" if count else "empty", "count": count, "mode": mode,
        "transfer_count": len(transfers), "items": rows,
        "totals": {currency: {"income": str(income), "expense": str(expense), "net": str(income - expense)}
                   for currency, (income, expense) in totals.items()},
    }


def todos(workspace, period):
    root = reader_available(workspace, "todos")
    if root is None:
        return unavailable("todos")
    rows = json.loads(command(workspace, "todos", "list", "--status", "all", "--json", "--read-only"))
    anchor = period["anchor"]
    start, end = period["start"], period["end_exclusive"]
    groups = {name: [] for name in ("due_today", "overdue", "open", "completed", "cancelled")}
    for item in rows:
        due = (item["due_at"] or "")[:10]
        if item["status"] == "pending":
            group = "overdue" if due and due < anchor else "due_today" if due == anchor else "open"
        else:
            group = item["status"]
            if group not in {"completed", "cancelled"}:
                raise ValueError("无法识别待办状态")
            closed = (item[f"{group}_at"] or "")[:10]
            if not start <= closed < end:
                continue
        groups[group].append(item)
    count = sum(map(len, groups.values()))
    return {"status": "ok" if count else "empty", "count": count, "groups": groups, "items": rows}


def collect(workspace, period):
    root = reader_available(workspace, "collect")
    if root is None:
        return unavailable("collect")
    workspace = Path(workspace).resolve()
    data_root = root / "data"
    if data_root.exists() and not data_root.is_dir():
        raise ValueError("收集目录无法读取")
    items = []
    start, end = period["start"], period["end_exclusive"]
    for kind in COLLECT_KINDS:
        directory = data_root / kind / start[:4]
        if not directory.exists():
            continue
        for path in sorted(directory.iterdir()):
            match = re.match(r"^(\d{8})-\d{6}-", path.name)
            if not match or not start <= datetime.strptime(match[1], "%Y%m%d").date().isoformat() < end:
                continue
            if kind in {"links", "documents"}:
                path = path / "index.md"
            if not path.is_file():
                raise ValueError("收集归档缺少文件")
            item = {"kind": kind, "path": path.relative_to(workspace).as_posix()}
            if kind in {"links", "documents", "texts"}:
                text = path.read_text(encoding="utf-8")
                item["title"] = text.splitlines()[0].removeprefix("# ").strip() if text else path.stem
                overview = re.search(r"\n## 概览\n\n(.*?)\n<!-- [^>]*:overview-end -->", text, re.S)
                if overview is not None:
                    item["overview"] = overview.group(1).strip()
            items.append(item)
    return {"status": "ok" if items else "empty", "count": len(items), "items": items}


READERS = {"ideas": ideas, "ledger": ledger, "todos": todos, "collect": collect}
