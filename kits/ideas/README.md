# 记想法（ideas）

这个能力包负责把对话中的想法轻量整理、确认并保存为普通人可直接阅读的 Markdown。强制行为规则见 `AGENTS.md`，面向使用者。

安装到工作区后位于 `kits/ideas/`，所有命令都在工作区根目录执行。

## 目录

```text
kits/ideas/
├── kit.json
├── AGENTS.md
├── README.md
├── scripts/
│   └── ideas.py
├── data/
│   └── YYYY/
│       └── YYYYMMDD-HHMMSS-标题.md
└── tests/
    └── test_ideas.py
```

每条想法一个文件，只按年归档。想法是经过用户确认的纯文本，不使用每条一个目录，也不引入附件、review、发布或待办结构。

## 保存

正文从标准输入传入；不传 `--created` 时使用当前 Asia/Shanghai 时间：

```bash
printf '%s\n' '这是确认后的正文。' | \
  python3 kits/ideas/scripts/ideas.py save --title '一个想法'
```

用户明确给出标签时，可以重复传入 `--tag`：

```bash
printf '%s\n' '这是确认后的正文。' | \
  python3 kits/ideas/scripts/ideas.py save --title '一个想法' --tag AI --tag 工作
```

命令成功后输出相对于工作区的保存路径。脚本会清理文件名中的非法字符、限制文件名标题长度，并在同秒重名时自动增加数字后缀，绝不覆盖已有文件。

## 查看与校验

```bash
# 全部想法
python3 kits/ideas/scripts/ideas.py list

# 指定日期或月份
python3 kits/ideas/scripts/ideas.py list --date 2026-12-14
python3 kits/ideas/scripts/ideas.py list --month 2026-12

# 校验目录、文件名、元数据和正文
python3 kits/ideas/scripts/ideas.py verify
```

## 对外的公开入口

- 正式数据：`kits/ideas/data/YYYY/*.md`
- 按日期筛选：`python3 kits/ideas/scripts/ideas.py list --date YYYY-MM-DD`
- 按月份筛选：`python3 kits/ideas/scripts/ideas.py list --month YYYY-MM`
- 完整性检查：`python3 kits/ideas/scripts/ideas.py verify`

其他能力包只能读取确认后的想法。日报、月报和其他分析由 `schedules` 等外部能力包完成，不属于本包。

## 备份、恢复与升级

备份时复制整个 `kits/ideas/`，至少保留 `data/`、`AGENTS.md`、`README.md` 和保存脚本。恢复后运行 `verify`，确认所有文件都能通过检查。

升级代码用 `node dist/cli.js kit update kits/ideas --profile <profile>`：`data/` 不会被改动，但目录里被手工改过的 `AGENTS.md` 会被新版本覆盖。

缓存和临时 `.part` 文件不是正式数据。

## 测试

```bash
cd kits/ideas && python3 -m unittest discover -s tests -t .
```
