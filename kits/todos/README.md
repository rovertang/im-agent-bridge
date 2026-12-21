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

## 分类管理

待办分类保存在 `todos.db` 中并按 ID 关联。新工作区默认只创建一个兜底分类（初始名为 `未分类`）；默认分类**不可删除但可以改名**，改名后依然承担默认兜底角色（未指定分类的待办以及删除其他分类时的待办都会归入默认分类）。

```bash
# 查看全部分类（含默认标记与待办计数）
python3 kits/todos/scripts/todos.py category list
python3 kits/todos/scripts/todos.py category list --json --read-only

# 新增分类
python3 kits/todos/scripts/todos.py category add 微任务

# 重命名分类（普通分类和默认分类均可改名，关联待办自动同步）
python3 kits/todos/scripts/todos.py category rename 微任务 零碎任务
python3 kits/todos/scripts/todos.py category rename 未分类 收集箱

# 删除分类（默认分类不可删；空分类可直接删，非空分类必须显式指定去向）
python3 kits/todos/scripts/todos.py category delete 零碎任务
python3 kits/todos/scripts/todos.py category delete 零碎任务 --to-default
python3 kits/todos/scripts/todos.py category delete 零碎任务 --move-to 工作
```

通过聊天渠道新增、改名或删除分类时，须先复述影响并等待用户确认后执行。

## 新增待办

无日期待办（省略 `--category` 时自动归入当前默认分类）：

```bash
python3 kits/todos/scripts/todos.py add \
  --title '整理会议记录'
```

指定已有分类（先通过 `category add` 创建）：

```bash
python3 kits/todos/scripts/todos.py add \
  --title '买火车票' --category 购物 --due-date 2026-12-15
```

全天待办会默认在当天 08:00 提醒。准确时间默认到点提醒；明确传入 `--remind-at` 时，以显式提醒列表为准：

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
python3 kits/todos/scripts/todos.py list --category 工作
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
- 机器入口：`python3 kits/todos/scripts/todos.py list|search|show|category|verify`。定时回顾用 `list --status all --json --read-only`。

综合日报和月报由 `schedules/` 通过这些公开入口读取待办。

## 备份、恢复与升级

备份时复制整个 `kits/todos/`，至少保留 `data/todos.db`、规则、说明和脚本。恢复后运行 `verify`，再用 `list` 检查待办；Bridge schedule 属于 profile 外部状态，还需要核对每条未触发提醒保存的 schedule ID 是否仍存在。

升级代码用 `node dist/cli.js kit update kits/todos --profile <profile>`：`data/` 不会被改动，但目录里被手工改过的 `AGENTS.md` 会被新版本覆盖。

## 测试

```bash
cd kits/todos && python3 -m unittest discover -s tests -t . -v
```
