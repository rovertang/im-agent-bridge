# 收集（collect）

这个能力包负责收集用户指定的网页、文字摘录、原始文档、图片和视频，按类型和上海时间的年份归档到 `kits/collect/data/`。强制行为规则见 `AGENTS.md`，本文面向使用者。

它是 Agent 模式的能力包，和脚本模式的采集插件 `plugins/capture`（一条消息一个 note）是两件事：两者可以同时安装，互不影响，也不共用数据目录。

安装到工作区后位于 `kits/collect/`，所有命令都在工作区根目录执行。

## 目录

```text
kits/collect/
├── kit.json
├── AGENTS.md
├── README.md
├── scripts/
│   └── capture.py
├── data/                  # 正式数据
│   └── YYYY/
└── tests/
    ├── __init__.py
    └── test_capture.py
```

暂存区在工作区的 `inbox/collect/`，只存跨轮草稿；确认后才归档进 `kits/collect/data/`。

## 归档布局

| 内容 | 文件 |
| --- | --- |
| 文字 | `kits/collect/data/texts/YYYY/YYYYMMDD-HHMMSS-标题.md`，原文及可选概览 |
| 网页 | `kits/collect/data/links/YYYY/YYYYMMDD-HHMMSS-标题/index.md`，原文和概览同一页，资源在 `assets/` |
| 文档 | `kits/collect/data/documents/YYYY/YYYYMMDD-HHMMSS-标题/`，包含原件、`index.md`，可提取时还有 `extracted.txt` |
| 图片、视频、语音 | `kits/collect/data/images/YYYY/`、`videos/YYYY/`、`voices/YYYY/`，同批共用时间前缀并带顺序号 |

数据根目录由脚本按自身位置推断，默认就是 `kits/collect/data/`。Bridge 运行 agent 时会设置 `LARK_CHANNEL_WORKSPACE`，回执因此始终是工作区相对路径，例如 `kits/collect/data/texts/2026/20261214-103522-标题.md`。

## 命令

```bash
python3 kits/collect/scripts/capture.py text --title '一句摘录' < 原文.txt
python3 kits/collect/scripts/capture.py text --title '讲话摘录' --source '会议发言' --overview-pending < 原文.txt
python3 kits/collect/scripts/capture.py link 'https://example.org/article'
python3 kits/collect/scripts/capture.py document -- '来源.pdf'
python3 kits/collect/scripts/capture.py media images -- '第一张.jpg' '第二张.png'
python3 kits/collect/scripts/capture.py media videos -- '来源.mp4'
python3 kits/collect/scripts/capture.py media voices -- '语音.silk'
python3 kits/collect/scripts/capture.py overview 'kits/collect/data/texts/YYYY/某篇.md' < 概览.txt

语音只归档原始音频，不做语音识别和转写：需要文字内容时请用户补充文字，或把音频当普通文件用 `document`
归档，不要声称已经把语音转成了文字。
```

`text` 和 `overview` 从标准输入读取 UTF-8 内容。已有概览时可在保存命令上加 `--summary`。测试或隔离验收可加全局参数 `--data-root`，此时回执以指定目录为基准。

## 从 Bridge 交接附件

Bridge 在 agent 本轮结束时清理临时附件，所以要在同一轮里先暂存。把本轮 `<attachments>` 块中的 JSON 列表从标准输入传给 `stage-attachments`：

```bash
python3 kits/collect/scripts/capture.py stage-attachments < attachments.json
```

Bridge 当前格式（按消息顺序排列，字段 `index`、`kind`、`name`、`result`；成功项带 `path` 和 `size`，失败项带 `error`）：

```json
[{"index": 1, "kind": "image", "name": "a.jpg", "path": "/tmp/x", "size": 123, "result": "ok"}]
```

没有 `index`、`result` 的简化格式也接受；`stage-weixin` 是 `stage-attachments` 的别名：

```bash
python3 kits/collect/scripts/capture.py stage-weixin < records.json
```

归一规则：缺 `index` 时按数组顺序从 1 编号；缺 `result` 时「有 `path` 且无 `error`」为成功；失败原因优先取 `error`。暂存回执保留原始次序、名称、类型及逐项结果。

确认后，把暂存回执里的草稿路径交给 `media` 或 `document`，并用 `--name` 携带原文件名：

```bash
python3 kits/collect/scripts/capture.py media images --name 'a.jpg' 'inbox/collect/draft-xxxx/01-a.jpg'
python3 kits/collect/scripts/capture.py document --name '合同.pdf' 'inbox/collect/draft-xxxx/02-合同.pdf'
```

手工处理本地文件也可以先用 `stage -- 文件路径…` 暂存。

## 处理与回执

- `saved` 表示完成保存，`overview_pending` 表示原件或正文已存、可填写概览。
- `link_only` 表示只取得来源链接，`original_only` 表示只归档了文档原件。文档有提取结果时，回执提供文本路径和阅读范围。
- 图片、视频或暂存的 `partial` 表示部分成功：回执逐项列出成功路径或失败说明，整批失败时返回非零状态。
- 同一类别下重复归档同一暂存路径的相同原件时，`reused: true` 表示回执沿用已有归档；分开暂存的附件分别归档。
- 文档提取依赖可选库 `pypdf` 和 `python-docx`。支持带文本的 PDF、DOCX 主文档和常见纯文本格式；扫描件、旧版 `.doc` 与其他未支持格式只归档原件，并在回执里说明读取范围。概览由当前会话的 agent 根据原文填写。

## 可选依赖 wxlink

网页抓取需要 wxlink（由 `plugins/capture` 插件安装）：

- 先尝试当前解释器能否 `import wxlink`；
- 否则依次查找 `$LARK_CHANNEL_HOME/plugins/capture/.venv/bin/python`、`$LARK_CHANNEL_HOME/plugins/capture/.venv/bin/wxlink`（`LARK_CHANNEL_HOME` 默认 `~/.lark-channel`），以及 PATH 上的 `wxlink`，找到后自动用那个解释器重跑本命令；
- 都找不到时 `link` 返回非零并输出「网页抓取需要已安装 capture 插件（wxlink）；当前只支持保存链接与附件」，不崩溃、不静默失败。

`text`、`document`、`media`、`stage`、`stage-attachments`、`overview` 都不依赖 wxlink，在没装 capture 插件的机器上照常工作。

## 备份、恢复与升级

备份可直接复制整个 `kits/collect/`，其中 `data/.attachment-archives.sqlite3` 保存附件归档记录。恢复后打开网页或文档的 `index.md`，检查原件与相对链接。其他能力包读取正式资料以 `kits/collect/data/` 为公开入口。

升级代码用 `node dist/cli.js kit update kits/collect --profile <profile>`：`data/` 不会被改动，但目录里被手工改过的 `AGENTS.md` 会被新版本覆盖。`inbox/collect/` 是跨轮暂存区，不属于正式数据。

## 测试

```bash
cd kits/collect && python3 -m unittest discover -s tests -t . -v
```

测试只用标准库 `unittest`，不访问网络；wxlink 缺失场景通过隔离环境验证。
