# 记账能力包的 agent 规则

本包是独立的能力包，只提供账本记录、存储和导出，不改 Bridge 的消息接收、路由或回复逻辑。人类使用说明和命令示例见同目录 `README.md`；代码在 `kits/ledger/scripts/`，正式数据和生成物在 `kits/ledger/data/`。命令一律在工作区根目录执行。

## 状态和数据源

- `kits/ledger/data/ledger.db` 是当前活动账本的唯一正式数据源。
- `kits/ledger/data/mode.json` 是程序读取的当前模式配置；`kits/ledger/data/MODE.md` 是给人查看的模式说明。
- 标准模式和简单模式使用不同的 SQLite 表结构，但活动数据库路径始终是 `kits/ledger/data/ledger.db`。
- 当前模式的查看文件统一使用 `kits/ledger/data/ledger.csv`、`kits/ledger/data/ledger.md` 和 `kits/ledger/data/YYYY-MM.md`；标准模式另外提供 `kits/ledger/data/accounts.csv`。
- 所有 CSV、Markdown 和 `MODE.md` 都是自动生成或状态展示文件，不要手工编辑。

## 写入前的强制流程

1. 明确触发词包括「记账」「记一笔」「记收入」「记支出」「这笔帮我记上」。用户没有说触发词但明显是在描述消费、收入或转账时，先询问「这笔要记账吗？」；得到肯定后再继续。
2. 判断当前业务是记账，并读取 `kits/ledger/data/MODE.md` 或调用 `python3 kits/ledger/scripts/ledger.py mode`。
3. 先复述待写入内容，等待用户明确回复“确认 / 落盘 / 可以”等确认词。
4. 未确认内容只留在对话或草稿中，不能调用写入 API，也不能直接改 SQLite。
5. 标准模式用 `python3 kits/ledger/scripts/ledger.py add` 或 `transfer`；简单模式用 `python3 kits/ledger/scripts/ledger.py simple-add`。
6. 写入后只报告相对于工作区的路径，例如 `kits/ledger/data/ledger.md`，不输出绝对路径或内部状态。

## 模式规则

简单模式：

- 金额是核心字段；正数是收入，负数是支出。
- 日期没说时用当天。
- 方向没说时默认支出；只有明确说收入、进账等才记正数。
- 账户、类别、用途、对方和备注可为空。
- 不维护账户余额、期初期末余额或账户间转账。
- 收入、退款、进账等记为正数；消费和转出记为负数。

标准模式：

- 账本以“账户、交易、账户变化”三层保存。
- 账户变化使用带正负号的金额；内部转账必须产生转出负数和转入正数两条变化。
- `opening_balance` 是期初余额，期末余额等于期初余额加账户变化。
- 日期未说明时必须先询问是否按当天；用户确认日期后才能落盘，不能自行默认。
- 账户名称、类型、币种和期初余额由用户首次初始化时确认并写入；不知道就问，不要编造。
- 支付渠道不单独建立账户；需要时在备注中注明实际渠道。
- 期末余额按“期初余额 + 所有账户变化”计算，不能把期初余额重复计入余额。
- 内部转账必须先确认转出和转入两个账户名称；不能因为当前只有一个账户就猜测第二个账户。
- 不能编造账户、金额、日期或分类。

两种模式都遵守：已确认记录不覆盖、不删除；修正、退款或冲销用新记录，并通过 `correction_of` 关联原记录。

## 重建查看文件

- `ledger.csv`、`ledger.md` 和按月 `YYYY-MM.md` 在每次写入后自动重建，不要手工编辑。
- 用户说导出文件坏了、丢了，或要刷新查看文件时，运行 `python3 kits/ledger/scripts/ledger.py export`。
  它跟随当前模式：简单模式重建简单视图，标准模式额外重建 `accounts.csv`，不修改 `ledger.db`。
- 不要用 `export` 代替记账：它不新增、不修改任何账目。

## 重新初始化和导入

- “切换模式”和“重新初始化”是同一功能。
- 操作前必须说明会先备份当前账本、再清空活动数据，并等待明确确认。
- 确认后调用 `switch` 或 `reinitialize`，必须带 `--confirm`；备份保存在 `kits/ledger/data/backups/`。
- 标准备份可以在简单模式中按明确指令导入；简单备份不能导入标准模式。
- 导入标准备份后要提醒用户：标准账户变化（尤其内部转账）转换为简单收支后，统计可能失真。
- 重新初始化只能清理 `kits/ledger/data/` 中的数据库、模式标记和生成的查看文件，必须保留 `kits/ledger/data/backups/`；能力包代码和说明不参与数据清理。
