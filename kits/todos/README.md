# 记待办（todos）

这个能力包保存可完成、可取消、可改期的待办，并通过 Bridge 自带 schedule 管理与待办直接关联的提醒。强制行为规则见 `AGENTS.md`。

安装到工作区后位于 `kits/todos/`，所有命令都在工作区根目录执行。

## 目录

```text
kits/todos/
├── kit.json
├── AGENTS.md
├── README.md
├── scripts/
│   └── todos.py
├── data/
│   ├── todos.db
│   ├── todos.md
│   └── history/YYYY-MM.md
└── tests/
    └── test_todos.py
```

`kits/todos/data/todos.db` 是正式数据源；Markdown 是自动生成的人类可读视图。

## 新增待办

无日期待办：

```bash
python3 kits/todos/scripts/todos.py add \
  --title '整理会议记录' --category 工作
```

全天待办会默认在当天 08:00 提醒：

```bash
python3 kits/todos/scripts/todos.py add \
  --title '买火车票' --category 购物 --due-date 2026-12-15
```

准确时间默认到点提醒；明确传入 `--remind-at` 时，以显式提醒列表为准：

```bash
python3 kits/todos/scripts/todos.py add \
  --title '与客户沟通' --note '确认拜访时间和参与人员' --category 工作 \
  --due 2026-12-15T15:00:00+08:00 \
  --remind-at 2026-12-15T14:50:00+08:00 \
  --remind-at 2026-12-15T15:00:00+08:00
```

不需要默认提醒时加 `--no-default-reminder`。所有命令都使用 Asia/Shanghai，时间必须带时区。

## 查看和操作

```bash
python3 kits/todos/scripts/todos.py list
python3 kits/todos/scripts/todos.py list --status pending --date 2026-12-15
python3 kits/todos/scripts/todos.py search 客户
python3 kits/todos/scripts/todos.py show <todo-id>

python3 kits/todos/scripts/todos.py edit <todo-id> --title '新标题' --category 工作
python3 kits/todos/scripts/todos.py reschedule <todo-id> \
  --due 2026-12-16T15:00:00+08:00

python3 kits/todos/scripts/todos.py complete <todo-id>
python3 kits/todos/scripts/todos.py cancel <todo-id>
python3 kits/todos/scripts/todos.py verify
```

`edit` 只改文字和分类；`reschedule` 负责日期与提醒。完成、取消和改期都会同步处理关联的 Bridge schedule。

## 提醒的实现边界

- 只调用 `lark-channel-bridge schedule`，不使用 systemd。
- 一次提醒对应一条 Bridge schedule，并在数据库保存 schedule ID。
- Bridge cron 按月、日、时、分匹配。一次性提醒有效触发后会删除对应任务。错过原时间的提醒到了次年同一时刻会被静默清理，待办继续保留。
- Bridge 停机错过时间不会补跑，微信发送也可能失败。待办仍保留，后续 review 可以看到逾期项。
- Bridge profile 最多 50 条 schedule；达到上限时脚本会保留待办并把提醒标记为失败。

## 对其他能力包的公开入口

- 当前待办视图：`kits/todos/data/todos.md`
- 月度历史：`kits/todos/data/history/YYYY-MM.md`
- 机器入口：`python3 kits/todos/scripts/todos.py list|search|show|verify`。定时回顾用 `list --status all --json --read-only`。

综合日报和月报由 `schedules/` 通过这些公开入口读取待办。

## 备份、恢复与升级

备份时复制整个 `kits/todos/`，至少保留 `data/todos.db`、规则、说明和脚本。恢复后运行 `verify`，再用 `list` 检查待办；Bridge schedule 属于 profile 外部状态，还需要核对每条未触发提醒保存的 schedule ID 是否仍存在。

升级代码用 `node dist/cli.js kit update kits/todos --profile <profile>`：`data/` 不会被改动，但目录里被手工改过的 `AGENTS.md` 会被新版本覆盖。

## 测试

```bash
cd kits/todos && python3 -m unittest discover -s tests -t . -v
```
