import csv
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.ledger import Ledger


class LedgerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "ledger"

    def test_opening_balance_income_expense_and_transfer(self):
        ledger = Ledger(self.root)
        ledger.add_account(
            name="储蓄卡", opening_balance="5000", account_id="salary",
            opening_date="2026-12-01", created_at="2026-12-01T00:00:00+08:00",
        )
        ledger.add_account(
            name="零钱", opening_balance="2000", account_id="savings",
            opening_date="2026-12-01", created_at="2026-12-01T00:00:00+08:00",
        )
        ledger.add(
            date="2026-12-14", direction="收入", amount="10000", account="储蓄卡",
            category="工资", description="十二月工资", transaction_id="salary-in",
            created_at="2026-12-14T09:00:00+08:00",
        )
        ledger.add_transfer(
            date="2026-12-14", amount="3000", from_account="储蓄卡", to_account="零钱",
            description="转存", transaction_id="move-1", created_at="2026-12-14T10:00:00+08:00",
        )
        ledger.add(
            date="2026-12-14", direction="支出", amount="32", account="储蓄卡",
            category="餐饮", description="午饭", transaction_id="lunch-1",
            created_at="2026-12-14T12:30:00+08:00",
        )

        balances = {account.name: balance for account, balance in ledger.balances()}
        self.assertEqual(balances, {"储蓄卡": "11968.00", "零钱": "5000.00"})

        postings = ledger.postings()
        transfer_postings = [posting for posting in postings if posting.transaction_id == "move-1"]
        self.assertEqual(
            {(posting.account, posting.amount_signed) for posting in transfer_postings},
            {("储蓄卡", "-3000.00"), ("零钱", "3000.00")},
        )

        with (self.root / "ledger.csv").open(encoding="utf-8", newline="") as stream:
            rows = list(csv.DictReader(stream))
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[-1]["amount_signed"], "-32.00")
        monthly = (self.root / "2026-12.md").read_text(encoding="utf-8")
        self.assertIn("转存", monthly)
        self.assertIn("-3000.00 CNY", monthly)

        with sqlite3.connect(self.root / "ledger.db") as connection:
            self.assertEqual(
                connection.execute("SELECT COUNT(*) FROM accounts").fetchone()[0], 2
            )
            self.assertEqual(
                connection.execute("SELECT COUNT(*) FROM transactions").fetchone()[0], 3
            )
            self.assertEqual(
                connection.execute("SELECT COUNT(*) FROM postings").fetchone()[0], 4
            )

    def test_correction_requires_existing_transaction(self):
        ledger = Ledger(self.root)
        ledger.add_account(name="现金", account_id="cash", opening_date="2026-12-14")
        with self.assertRaises(ValueError) as caught:
            ledger.add(
                date="2026-12-14", direction="支出", amount=1, account="现金",
                description="修正", correction_of="missing",
            )
        self.assertIn("existing transaction", str(caught.exception))

    def test_transfer_requires_accounts_with_same_currency(self):
        ledger = Ledger(self.root)
        ledger.add_account(name="人民币", currency="CNY", account_id="cny", opening_date="2026-12-14")
        ledger.add_account(name="美元", currency="USD", account_id="usd", opening_date="2026-12-14")
        with self.assertRaises(ValueError) as caught:
            ledger.add_transfer(
                date="2026-12-14", amount=1, from_account="人民币", to_account="美元",
            )
        self.assertIn("currency", str(caught.exception))

    def test_simple_mode_defaults_to_expense_and_exposes_mode(self):
        ledger = Ledger(self.root)
        ledger.init("simple")
        ledger.add_simple(amount="32", description="午饭")
        ledger.add_simple(amount="100", direction="收入", description="收到")

        self.assertEqual(ledger.mode(), "simple")
        self.assertEqual(
            {entry.amount_signed for entry in ledger.simple_entries()},
            {"-32.00", "100.00"},
        )
        self.assertEqual(ledger.simple_total(), "68.00")
        self.assertIn("简单模式", (self.root / "MODE.md").read_text(encoding="utf-8"))
        self.assertTrue((self.root / "ledger.csv").exists())
        self.assertTrue((self.root / "ledger.md").exists())

    def test_standard_date_is_required(self):
        ledger = Ledger(self.root)
        ledger.init("standard")
        ledger.add_account(name="现金", account_id="cash", opening_date="2026-12-14")
        with self.assertRaises(ValueError) as caught:
            ledger.add(
                date=None, direction="支出", amount=1, account="现金", description="缺日期",
            )
        self.assertIn("date is required", str(caught.exception))

    def test_reinitialize_backs_up_and_standard_backup_imports_to_simple(self):
        ledger = Ledger(self.root)
        ledger.init("standard")
        ledger.add_account(name="储蓄卡", account_id="salary", opening_date="2026-12-14")
        ledger.add(
            date="2026-12-14", direction="收入", amount=100, account="储蓄卡", description="工资",
        )
        backup = ledger.reinitialize("simple", confirm=True)
        self.assertTrue(backup.exists())
        self.assertEqual(ledger.mode(), "simple")
        self.assertEqual(ledger.simple_entries(), [])

        self.assertEqual(ledger.import_standard_backup(backup, confirm=True), 1)
        entry = ledger.simple_entries()[0]
        self.assertEqual(entry.amount_signed, "100.00")
        self.assertEqual(entry.account, "储蓄卡")

    def test_simple_backup_cannot_be_imported_as_standard(self):
        ledger = Ledger(self.root)
        ledger.init("simple")
        ledger.add_simple(amount=10, description="支出")
        backup = ledger.reinitialize("standard", confirm=True)
        ledger.reinitialize("simple", confirm=True)
        with self.assertRaises(ValueError) as caught:
            ledger.import_standard_backup(backup, confirm=True)
        self.assertIn("only standard backups", str(caught.exception))

    def test_export_active_rebuilds_simple_views(self):
        ledger = Ledger(self.root)
        ledger.add_simple(amount=32, description="午饭")
        for name in ("ledger.csv", "ledger.md"):
            (self.root / name).unlink()

        ledger.export_active()

        self.assertTrue((self.root / "ledger.csv").exists())
        self.assertIn("午饭", (self.root / "ledger.md").read_text(encoding="utf-8"))

    def test_export_active_rebuilds_standard_views_and_keeps_accounts(self):
        ledger = Ledger(self.root)
        ledger.init("standard")
        ledger.add_account(name="储蓄卡", account_id="salary", opening_date="2026-12-14")
        ledger.add(
            date="2026-12-14", direction="支出", amount=32, account="储蓄卡", description="午饭",
        )
        for name in ("ledger.csv", "ledger.md", "accounts.csv"):
            (self.root / name).unlink()

        ledger.export_active()

        self.assertTrue((self.root / "ledger.csv").exists())
        self.assertTrue((self.root / "accounts.csv").exists())
        self.assertIn("午饭", (self.root / "ledger.md").read_text(encoding="utf-8"))

    def test_reinitialize_preserves_backup_directory(self):
        self.root.mkdir()
        (self.root / "backups").mkdir()
        ledger = Ledger(self.root)
        ledger.init("standard")
        ledger.reinitialize("simple", confirm=True)
        self.assertTrue((self.root / "backups").exists())


if __name__ == "__main__":
    unittest.main()
