# 记账能力包（ledger）

这是 im-agent-bridge 工作区里的独立记账能力包。它只负责账本数据、数据库和导出文件，不负责接收 IM 消息；消息入口由 Bridge 调用方负责。命令一律在工作区根目录执行，路径相对工作区。

本文件面向人和维护者；给 agent 的强制行为规则见同目录的 `AGENTS.md`。

## 先看当前状态

```bash
python3 kits/ledger/scripts/ledger.py mode
sed -n '1,120p' kits/ledger/data/MODE.md
```

`kits/ledger/data/MODE.md` 是给人看的当前模式说明，`kits/ledger/data/mode.json` 是程序读取的配置。当前活动数据库始终是 `kits/ledger/data/ledger.db`，但数据库里的表结构由模式决定。

代码入口是 `kits/ledger/scripts/ledger.py`。不传 `--root` 时，命令自动使用本包的 `data/`；测试或迁移时可以显式指定其他数据根目录（相对路径按工作区解析）。

## 两种模式

### 简单模式（默认）

适合只想长期坚持记录的人：

- 记录核心是金额；正数表示收入，负数表示支出。
- 没有日期时默认当天。
- 没有明确说收入、进账等词时，金额默认按支出处理。
- 账户、类别、用途、对方和备注都是可选项。
- 不维护账户余额、期初余额、期末余额，也不处理账户间转账。
- 月度统计只看正数合计、负数合计和净额。

手工测试一笔简单记录：

```bash
python3 kits/ledger/scripts/ledger.py simple-add --amount 32 --description 午饭
python3 kits/ledger/scripts/ledger.py simple-add --amount 100 --direction 收入 --description 收到现金
python3 kits/ledger/scripts/ledger.py simple-list
python3 kits/ledger/scripts/ledger.py simple-total
```

通过聊天渠道使用本包时，仍然先整理并向用户确认，确认后才写入。

### 标准模式

适合需要账户、余额和转账核对的人：

- 有账户、交易、账户变化三层结构。
- 账户有期初余额，期末余额等于期初余额加所有账户变化。
- 账户间转账产生转出负数和转入正数两条变化。
- 标准交易的日期必须明确；用户没说日期时，要先问是否按当天，不能直接落盘。
- 收入和退款通常为正数，支出通常为负数。

标准模式示例（账户名称、币种和期初余额都由用户初始化时确认，下面只是占位）：

```bash
python3 kits/ledger/scripts/ledger.py init --mode standard
python3 kits/ledger/scripts/ledger.py add-account --name 储蓄卡 --opening-balance 5000
python3 kits/ledger/scripts/ledger.py add-account --name 零钱 --opening-balance 0
python3 kits/ledger/scripts/ledger.py add \
  --date 2026-12-14 --direction 收入 --amount 10000 \
  --category 工资 --description 十二月工资 --account 储蓄卡
python3 kits/ledger/scripts/ledger.py transfer \
  --date 2026-12-14 --amount 3000 --from 储蓄卡 --to 零钱 \
  --description 转存
python3 kits/ledger/scripts/ledger.py balances
```

## 日常查看和导出

标准模式的查看文件：

- `kits/ledger/data/accounts.csv`：账户、期初余额和当前余额。
- `kits/ledger/data/ledger.csv`：每个账户变化一行，适合表格工具。
- `kits/ledger/data/ledger.md`：总账本的人类阅读版本。
- `kits/ledger/data/YYYY-MM.md`：标准模式月度账本。

简单模式的查看文件：

- `kits/ledger/data/ledger.csv`：简单记录的表格版本。
- `kits/ledger/data/ledger.md`：简单账本总览。
- `kits/ledger/data/YYYY-MM.md`：简单模式月度账本。

这些文件都是自动生成的，不要手工修改；需要改账时追加修正、退款或冲销记录。

每次写入都会自动重建这些文件。如果文件被手工删掉或改坏，用下面的命令重建（跟随当前模式，简单模式只重建简单视图，标准模式额外重建 `accounts.csv`；不碰 `ledger.db`）：

```bash
python3 kits/ledger/scripts/ledger.py export
```

## 对其他能力包的公开入口

- 查看当前模式：`python3 kits/ledger/scripts/ledger.py mode`
- 查看简单账本记录：`python3 kits/ledger/scripts/ledger.py simple-list`
- 查看标准账本账户变化：`python3 kits/ledger/scripts/ledger.py list`
- 读取统一导出：`kits/ledger/data/ledger.csv` 和 `kits/ledger/data/ledger.md`

其他能力包和定时任务只能使用这些公开入口，不直接依赖 Python 内部类或 SQLite 表结构，也不能写入自动生成文件。

## 更换模式和历史数据

“切换模式”和“重新初始化”是同一个高风险操作：

```bash
python3 kits/ledger/scripts/ledger.py switch --mode simple --confirm
python3 kits/ledger/scripts/ledger.py reinitialize --mode standard --confirm
```

执行前会把当前账本压缩备份到 `kits/ledger/data/backups/`，然后清空活动数据库并按新模式重新开始。没有 `--confirm` 时不会执行。

标准备份可以在已经初始化好的简单模式中明确导入：

```bash
python3 kits/ledger/scripts/ledger.py import-standard \
  --backup kits/ledger/data/backups/某个标准备份.tar.gz --confirm
```

导入会把标准账本的账户变化转换成简单模式记录。由于标准账本可能包含个人账户之间的转账，导入后的简单模式收入和支出可能失真，这是已知限制。简单账本不能导入标准模式。

迁移或恢复后，至少执行 `mode`、当前模式的列表命令和总额/余额命令，并检查数据库完整性及导出行数。

## 给 agent 的最小调用契约

1. 先读 `kits/ledger/data/MODE.md` 或调用 `python3 kits/ledger/scripts/ledger.py mode` 判断当前模式。
2. 先把用户原话整理成待确认内容；普通记录只有收到“确认 / 落盘 / 可以”等明确确认后才能写入。
3. 简单模式：日期省略用当天，金额方向省略按支出，其他字段不主动追问。
4. 标准模式：日期省略必须先询问是否按当天；账户、金额、方向等必要字段不能猜。
5. 修改不覆盖旧记录，使用修正、退款或冲销记录，并关联原记录。
6. 切换或重新初始化必须先说明“备份后清空”，等待明确确认，再调用带 `--confirm` 的操作。
7. 不直接编辑 `ledger.db`、CSV 或 Markdown 生成文件，也不要在未确认时调用写入 API。
