# Capture 采集契约（script 模式）

本文档定义 `capture` 插件在 script 模式下写出的文件契约。目标是让采集、蒸馏和展示三方只通过文件耦合：采集只负责原文可追溯，蒸馏与展示各自读取同一批文件，不共享数据库或运行时。

`capture` 是纯采集：**不调用 LLM，不生成摘要、标签、分类或回顾**。AI 只属于 agent 模式或下游处理程序。

## 目录

```text
<workspace>/capture/
├── notes/YYYY/MM/YYYY-MM-DDTHH-MM-SS_<slug>_<id8>.md
├── notes/YYYY/MM/YYYY-MM-DDTHH-MM-SS_<slug>_<id8>.assets/
├── clips/YYYY/MM/YYYY-MM-DDTHH-MM-SS_<slug>_<id8>.md
└── clips/YYYY/MM/YYYY-MM-DDTHH-MM-SS_<slug>_<id8>.assets/
```

- 一条入站消息生成一个 note；一个 canonical URL 生成一个 clip。
- 媒体和文件不是独立记录，而是 note 或 clip 的同名 `.assets/` 附件。
- 不存在日聚合 `memos/`、全局 `media/`、`.stub.md` 或半成品文件。
- `capture/` 是原始区；`articles/`、`reviews/` 等衍生区不属于本契约。

## 身份与文件名

```text
capture_id = sha256(json([channel, profile, scope, message_id]))
link_id    = sha256(canonical_url)
```

- 完整 64 位 hex 只写 frontmatter，是唯一身份。
- 文件名使用前 8 位；它只是稳定提示，不承担人类语义。
- 文件名日期用 `date`（发送时间，缺失用接收时间）；`captured_at` 是提交时间。
- `slug` 清洗后最多 32 字符，空格转 `-`；没有标题时省略。
- 同一秒多条消息靠 `id8` 区分；重复投递命中同一路径。

## frontmatter

note：

```yaml
---
schema: 1
kind: note
capture_id: <64 hex>
title: <可读标题>
date: <发送时间，ISO8601 带时区>
captured_at: <提交时间，ISO8601 带时区>
updated_at: <可选，补充链接/附件时>
channel: weixin
profile: wx
status: ok | partial
tags: [capture/note, source/weixin]
links:
  - url: https://...
    title: ...
    status: pending | saved | duplicate | failed | skipped
    path: clips/YYYY/MM/....md
    error: ""
attachments:
  - kind: image | audio | video | file
    name: image.jpg
    path: notes/YYYY/MM/....assets/0-image.jpg
    mime: image/jpeg
    bytes: 12345
    sha256: "..."
    error: ""
---
```

clip：

```yaml
---
schema: 1
kind: clip
link_id: <64 hex>
capture_id: <首次收录它的消息>
title: <文章标题>
source_url: <canonical URL>
source_title: <文章标题>
source_author: <作者>
source_site: <站点>
published: <发布日期或空>
date: <收藏/发送时间>
captured_at: <抓取成功并落盘的时间>
channel: weixin
profile: wx
status: saved
tags: [capture/clip, source/weixin]
word_count: 2030
---
```

- 默认不写 `scope`、sender openid；群聊需要区分发送者时另加 `sender_hash`。
- `kind` 归一为 `image|audio|video|file`；微信 `voice` 归入 `audio`。
- 正常 clip 只有 `saved`，没有 `stub`。

## 正文

- note 正文逐字保留原文；引用用 blockquote；随后按需追加 `## 链接` 和 `## 附件` 两节，用相对 Markdown 链接。
- clip 正文以文章标题开始，包含作者/站点/发布时间、原文 URL、收藏时间，然后 `## 原文` 和文章正文。
- 不写摘要、标签、分节总结；不写合成来源行（clip 保留原文 URL）。
- 图片用 `![]()`，语音/视频/文件用 `[]()`；不使用 `file://` 或绝对路径。

## AI 边界

- capture 入口不导入、不调用 `summarize`；不设置 `WXLINK_API_*`。
- 独立 `wxlink` CLI 可保留手动摘要能力，但 script 模式的 capture 永远不启用。
- 摘要、标签、分类、回顾、文章分析全部由下游（distilld 或其他程序）负责。

## 写入与幂等

1. 保存附件到 note 的 `.assets/`。
2. 先写 note（原文、引用、附件、链接占位），`captured_at` 固定。
3. 逐个处理链接：成功写 clip，失败只记录，不写 stub。
4. 重写 note 更新链接状态和 `status`、`updated_at`。
5. 写 receipt（只含状态和路径，不含正文）。
6. 同一 `capture_id` 已 `ok` 时直接返回重复；`partial` 允许补齐。
7. 同一 `link_id` 复用已有 clip，不重复抓取。

## 状态与隐私

- 状态在 `<profileDir>/capture-state/`：`index.sqlite`、`receipts/`、`.capture.lock`。
- receipt 保留 30 天；索引用于 URL 去重；不写正文。
- vault 只保留最终 note/clip/assets；`.part`/临时文件启动时清理。
- Bridge 的 `script-jobs` 在成功后压缩为最小状态，partial/failed 保留有限时间供重试。

## 验证

`wxlink verify` 应检查：

- 文件名包含完整日期和 8 位 ID；
- note/clip 的 `schema`、`kind`、`capture_id`、`date`、`captured_at` 存在；
- `attachments[].path`、`links[].path` 指向的文件存在；
- 同一 `capture_id`/`link_id` 不重复；
- 没有 `.stub.md`、`.part`、绝对路径或 `file://` 链接。
