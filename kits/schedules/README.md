# 定时报告（schedules）

这个能力包按周期读取其它能力包的数据，生成日报或月报，保存 Markdown 并把回执交给 Bridge 发回微信。面向 agent 的强制规则见同目录 `AGENTS.md`。

安装到工作区后位于 `kits/schedules/`，所有命令都在工作区根目录执行，路径写成 `kits/schedules/...`。

## 目录

```text
kits/schedules/
├── kit.json
├── AGENTS.md
├── README.md
├── scripts/
│   ├── schedules.py      # 任务定义、周期计算、输入快照、发布
│   └── readers.py        # 通过公开入口读取其它能力包
├── data/
│   ├── daily-review/task.md
│   └── monthly-review/task.md
└── tests/
    └── test_schedules.py
```

一条 Bridge 任务触发一个 `task.md`。文件内的 JSON 定义 cron、统计周期、来源、章节顺序和每节的撰写要求。`data/任务名/YYYY/` 保存生成后的报告，`task.md` 是用户可直接修改的模板。

## 报告周期和路径

周期按上海时间计算：日报取触发日的昨天，月报取上一个自然月。报告落在：

```text
kits/schedules/data/任务名/YYYY/YYYY-MM-DD.md   # 日报
kits/schedules/data/任务名/YYYY/YYYY-MM.md      # 月报
```

同一周期重试会复用已有报告，不覆盖历史。输入快照 `.周期.pending.json` 只在 `prepare` 和 `publish` 之间短暂存在。

## 一次运行

```bash
# 1. 检查任务定义和来源能力包是否可读
python3 kits/schedules/scripts/schedules.py check daily-review

# 2. 生成给 Bridge 定时任务的触发提示词
python3 kits/schedules/scripts/schedules.py prompt daily-review

# 3. 预览本次输入（不写快照）
python3 kits/schedules/scripts/schedules.py prepare daily-review --anchor 2026-12-15 --preview

# 4. 正式准备：写输入快照并返回 receipt
python3 kits/schedules/scripts/schedules.py prepare daily-review --bridge-id sch_0123abcd
```

`prepare` 返回 `prepared` 时，读取返回的 `input` 文件，按每节的 `instruction` 撰写内容；返回 `reused` 时直接用 `reply` 回复。撰写完成后，把 `receipt`、不超过 1600 字的 `summary` 和以步骤 ID 为键的 `sections` 作为 JSON 从标准输入传给：

```bash
python3 kits/schedules/scripts/schedules.py publish daily-review 2026-12-14 < report.json
```

只提交状态为 `ok` 的章节，`empty`、`unavailable`、`failed` 的章节由脚本写入固定说明。`publish` 保存 Markdown 并返回微信回执 `reply`；Bridge 负责发送，发送失败时本地报告仍可查阅。

## 依赖的能力包

`kit.json` 声明的运行期依赖是 `ideas`、`ledger`、`todos`、`collect`，读取时只使用它们 README 里声明的公开入口：

- 想法：`python3 kits/ideas/scripts/ideas.py list`
- 账本：`python3 kits/ledger/scripts/ledger.py mode` 和 `kits/ledger/data/ledger.csv`
- 待办：`python3 kits/todos/scripts/todos.py list --status all --json --read-only`
- 收集：`kits/collect/data/` 下的正式归档

依赖是运行期的：没装的能力包不会让整份报告失败。读取结果统一带 `status`：

| status | 含义 | 报告中的表现 |
| --- | --- | --- |
| `ok` | 读到记录 | 由 agent 按 `instruction` 撰写 |
| `empty` | 能力包正常但没有记录 | 本期无记录。 |
| `unavailable` | 能力包或公开入口不存在 | 能力包未安装，已跳过。 |
| `failed` | 读取过程出错 | 读取失败，本节未完成。 |

## 新增来源

内置读取入口覆盖上面四个能力包。新增来源的步骤可以配置该能力的公开只读 `command` 参数列表，命令应输出带整数 `count` 的 JSON 对象。可使用 `{key}`、`{start}`、`{end_exclusive}` 或 `{anchor}` 作为日期参数。在配置生效前先用 `prepare --preview` 验证。

## 注册和调整

用 Bridge 注入的 `$LARK_CHANNEL_NODE` 和 `$LARK_CHANNEL_CLI` 注册任务：

```bash
"$LARK_CHANNEL_NODE" "$LARK_CHANNEL_CLI" schedule add \
  --cron "0 7 * * *" --title "综合日报" \
  --prompt "$(python3 kits/schedules/scripts/schedules.py prompt daily-review)"
```

改调度时间时同步更新 Bridge 注册；只改章节时只改 `task.md`。暂停或删除前先确认准确的 Bridge 任务编号。

## 备份和升级

备份时复制整个 `kits/schedules/data/`，包含任务定义和 Markdown 报告。迁移时以 `task.md` 为准在新环境注册 Bridge 任务。

升级代码用 `node dist/cli.js kit update kits/schedules --profile <profile>`：`data/` 不会被改动，但目录里被手工改过的 `AGENTS.md` 会被新版本覆盖。

## 测试

```bash
cd kits/schedules && python3 -m unittest discover -s tests -t . -v
```

测试使用临时目录，不读取也不写入工作区里的正式数据。
