# Profile 脚本模式与插件

> 脚本插件处理「一条消息 → 一个结果」的确定性任务；需要多轮对话、先草稿后确认的业务能力请用 [Agent 能力包](AGENT_KITS.zh.md)（`kits/`）。两者可以同时安装，互不影响。
>
> 只想让「随手记」开头的文字不过模型、其余消息照旧交给 Agent，见 [随手记](MEMO.zh.md)：它不切换 handler，而是在 Agent 模式里加一条前缀路由。

Profile 的 `mode` 仍用于 personal/team 部署策略。采集文件的完整契约见 [CAPTURE_CONTRACT.zh.md](CAPTURE_CONTRACT.zh.md)。`handler` 决定消息执行方式。旧配置省略 handler 时使用 Agent。脚本 Profile 可以独立于 Agent 二进制、模型、账户和会话运行。

## 安装 capture

在项目目录执行以下命令。示例使用 Linux、Python 3.12 与 uv。

```bash
pnpm build
node dist/cli.js plugin install plugins/capture
uv venv --python 3.12 ~/.lark-channel/plugins/capture/.venv
uv pip install --python ~/.lark-channel/plugins/capture/.venv/bin/python ~/.lark-channel/plugins/capture
node dist/cli.js plugin list
```

插件源码、安装副本、配置和采集数据分别位于仓库的 `plugins/capture`、Bridge 根目录的 `plugins/capture`、`plugin-settings/capture.json` 和各 Profile 的 `<workspace>/capture/`。Bridge 根目录默认是 `~/.lark-channel`，可用 `LARK_CHANNEL_HOME` 修改。

将以下配置保存到仓库之外的本机 JSON 文件，例如 `~/capture-config.json`。

```json
{
  "timezone": "Asia/Shanghai",
  "timeout": 20,
  "maxLinks": 10,
  "maxFetchBytes": 15728640,
  "maxImages": 40
}
```

`captureDir` 可选，默认是 `<workspace>/capture`，仅用于测试或非标准部署。采集状态（索引、receipt、锁）固定在 `<profileDir>/capture-state/`，不写进 vault。

```bash
node dist/cli.js plugin configure capture ~/capture-config.json
node dist/cli.js plugin configure capture ~/capture-alt-config.json --profile alt
node dist/cli.js plugin enable capture
node dist/cli.js stop --profile demo
node dist/cli.js profile handler demo script --plugin capture
node dist/cli.js start --profile demo
node dist/cli.js profile list
node dist/cli.js plugin list
```

多 Profile 共用同一插件时，推荐全局 `config` 只保存公共选项（如 `timezone`、`timeout`、`maxLinks`），不写死单个 Profile 的数据路径。Bridge 执行插件时会自动传入当前 Profile 的 `workspace` 和 `profileDir`，`capture` 插件将内容写入各自的 `<workspace>/capture/`，状态写入 `<profileDir>/capture-state/`，天然按 Profile 隔离。如需为某个 Profile 单独覆写参数，可在 `plugin configure` 时传 `--profile <name>`（或编辑 `plugin-settings/<id>.json` 中的 `profiles.<name>`），未覆盖的字段继承全局 `config`。

新建 Profile 时可以使用 `profile create demo --channel weixin --plugin capture`，再按照微信登录手册完成渠道登录。Lark 和微信客服使用各自原有的渠道配置和凭据。

切回 Agent 模式，先停止 Profile，然后运行 `profile handler demo agent` 并启动。旧 Agent 配置保存在 Profile 中。Web 管理界面的 Profile 详情页提供执行模式与已安装插件选择，切换前需要停止 Profile。已选插件提供就绪状态与 JSON 配置入口。

## 保存行为

- 微信、Lark、微信客服的普通消息进入同一脚本调度器。访问控制和 Lark 群聊提及规则继续生效。
- **一条消息一个 note，一个链接一个 clip**。目录固定为 `<workspace>/capture/notes/YYYY/MM/` 与 `<workspace>/capture/clips/YYYY/MM/`；媒体和文件作为 note 或 clip 的 `<stem>.assets/` 同级目录保存。不再写 `memos/YYYY/MMDD.md` 日聚合，也没有 `flat`/`bundle` 两套布局。
- 文件名格式为 `YYYY-MM-DDTHH-MM-SS_<slug>_<id8>.md`：完整日期、时间、可读 slug 和 8 位稳定 ID。`date` 是发送时间，`captured_at` 是文件提交时间；正文和 frontmatter 保留原始内容、来源和附件引用。
- 文本 note 正文逐字保留原文，引用放在 blockquote；链接和附件以相对路径列出。clip 保存文章正文、原始 URL、作者/站点/发布时间，PDF 原文件存入 clip 的 `.assets/`。
- 链接抓取失败时**不写 stub 文件**，只在 note 的 `links` 中记录 `status: failed` 和错误；笔记仍会落盘。媒体/文件下载失败时 note 标记 `status: partial` 并记录 `attachments[].error`。
- 同一消息重投按 `capture_id` 幂等；同一 canonical URL 按 `link_id` 去重；重试不会改变 `captured_at`，只更新 `updated_at`。
- **capture 不调用任何 LLM**，不生成摘要、标签、分类或回顾。AI 只在 agent 模式或下游处理程序中出现。
- 采集回执使用逻辑路径，例如 `/capture/notes/2026/12/2026-12-13T07-51-06_...md`。Bridge 在 IM 文本及卡片、流式回复、会议和评论出口过滤常见本机绝对路径。状态目录、索引和 receipt 不写进 vault。
- `/help`、`/status` 显示脚本模式说明。其他文字（包括未知斜杠命令）交给脚本。

## 管理与恢复

```bash
node dist/cli.js plugin list
node dist/cli.js plugin disable capture
node dist/cli.js plugin enable capture
node dist/cli.js plugin configure capture ~/capture-config.json
node dist/cli.js profile retry-script demo
```

安装后可以离线校验采集结果：

```bash
~/.lark-channel/plugins/capture/.venv/bin/wxlink verify <workspace>/capture
```

禁用插件后，绑定的 Profile 将在启动或处理下一条任务时提示不可用。重新启用后可以恢复。任务在 Profile 的 `script-jobs` 目录保留：成功后压缩为仅含完成标记的最小 JSON（不保留消息正文、附件路径和回复路由），失败/部分成功任务保留完整消息供重试；完成或失败的任务标记 7 天后自动清理。停止 Profile 后使用 retry-script 将错误及部分成功任务重新排队，再启动。原消息及已取得的媒体可以重复处理。平台未提供媒体内容的情况需要用户重新发送。脚本成功后的 IM 回复发生失败时保留业务保存记录。

升级插件先停止所有使用它的 Profile，再执行：

```bash
node dist/cli.js plugin update plugins/capture
uv pip install --reinstall-package wxlink --python ~/.lark-channel/plugins/capture/.venv/bin/python ~/.lark-channel/plugins/capture
```

卸载前解除所有 Profile 绑定，运行 `plugin uninstall capture`。插件配置与业务目录可供以后重新安装时继续使用。

## 接入自定义脚本

管理员可配置绝对路径和固定参数。

```bash
node dist/cli.js profile handler demo script \
  --executable /path/to/program --arg process-message --timeout-ms 180000
```

每个 Profile 串行处理任务。脚本从 stdin 读取一条 UTF-8 JSON 消息，stdout 返回一个 JSON 对象。例如：

```json
{
  "protocolVersion": 1,
  "profile": "demo",
  "channel": "weixin",
  "id": "message-id",
  "scope": "sender-or-conversation",
  "receivedAt": 1700000000000,
  "text": "原始内容",
  "attachments": [],
  "config": {}
}
```

可选字段 sentAt 为平台发送时间（毫秒），quote 为已取得的引用文字。附件有 kind、name、path 和 size（下载成功时的字节数），下载失败时携带 error。处理结果为：

```json
{"status":"ok","reply":"已保存"}
```

status 支持 ok、partial、error。退出码非零、超时和无效 JSON 被记录为失败。插件业务写入应按 channel/profile/scope/id 做幂等处理。进程收到停止信号时未完成的任务可在下次启动恢复。插件配置是受信任的本地管理员配置，程序以 Bridge 用户权限运行。

独立仓库插件遵循同一清单格式。参考 `plugins/capture/plugin.json`，声明 id/name/version/protocolVersion/contribution/executable/args 及依赖和配置描述，再通过 plugin install 安装其源码。消息处理贡献当前为 message-handler。

## 渠道媒体

微信 iLink 使用 CDN 下载与协议 AES 解密，语音保持原始编码。微信客服使用媒体 API，Lark 使用已有资源下载机制。下载受渠道、配置附件大小、数量与平台授权限制。未取得文件时返回失败记录。插件任务默认超时 180 秒。

微信 iLink 的 Agent 模式复用同一套下载解密能力：同一条消息内的附件按接收顺序交给 Agent，prompt 的
`<attachments>` 块给出本地路径、原文件名、类型和逐项下载结果；纯附件消息也会触发运行。临时文件保留到该次
Agent 运行结束（含失败和 `/stop` 中断）后清理。
