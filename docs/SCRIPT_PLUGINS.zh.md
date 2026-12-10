# Profile 脚本模式与插件

Profile 的 `mode` 仍用于 personal/team 部署策略。`handler` 决定消息执行方式。旧配置省略 handler 时使用 Agent。脚本 Profile 可以独立于 Agent 二进制、模型、账户和会话运行。

## 安装 capture

在项目目录执行以下命令。示例使用 Linux、Python 3.12 与 uv。

```bash
pnpm build
node dist/cli.js plugin install plugins/capture
uv venv --python 3.12 ~/.lark-channel/plugins/capture/.venv
uv pip install --python ~/.lark-channel/plugins/capture/.venv/bin/python ~/.lark-channel/plugins/capture
node dist/cli.js plugin list
```

插件源码、安装副本、配置和采集数据分别位于仓库的 `plugins/capture`、Bridge 根目录的 `plugins/capture`、`plugin-settings/capture.json` 和配置所指定的数据目录。Bridge 根目录默认是 `~/.lark-channel`，可用 `LARK_CHANNEL_HOME` 修改。

将以下配置保存到仓库之外的本机 JSON 文件，例如 `~/capture-config.json`。请按实际情况修改绝对路径。

```json
{
  "layout": "bundle",
  "textDir": "/path/to/workspace/memos",
  "clipsDir": "/path/to/workspace/clips",
  "index": "/path/to/state/index.sqlite",
  "stateDir": "/path/to/state/messages",
  "organization": "daily",
  "timezone": "Asia/Shanghai",
  "summary": false,
  "timeout": 20,
  "maxLinks": 10,
  "maxFetchBytes": 15728640,
  "maxImages": 40
}
```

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

多 Profile 共用同一插件时，推荐全局 `config` 只保存公共选项（如 `layout`、`timezone`、`summary`），不写死单个 Profile 的数据路径。Bridge 执行插件时会自动传入当前 Profile 的 `workspace` 和 `profileDir`，`capture` 插件默认将内容写入各自 Profile 的 `<workspace>/memos`、`<workspace>/clips` 及 `<profileDir>/capture-state/`，天然与飞书 Profile 一样按 Profile 隔离。如需为某个 Profile 单独覆写路径或参数，可在 `plugin configure` 时传 `--profile <name>`（或编辑 `plugin-settings/<id>.json` 中的 `profiles.<name>`），未覆盖的字段继承全局 `config`。

新建 Profile 时可以使用 `profile create demo --channel weixin --plugin capture`，再按照微信登录手册完成渠道登录。Lark 和微信客服使用各自原有的渠道配置和凭据。

切回 Agent 模式，先停止 Profile，然后运行 `profile handler demo agent` 并启动。旧 Agent 配置保存在 Profile 中。Web 管理界面的 Profile 详情页提供执行模式与已安装插件选择，切换前需要停止 Profile。已选插件提供就绪状态与 JSON 配置入口。

## 保存行为

- 微信、Lark、微信客服的普通消息进入同一脚本调度器。访问控制和 Lark 群聊提及规则继续生效。
- `layout: "bundle"` 时，所有微信消息按平台发送时间（缺失时用接收时间）倒序写入 `memos/YYYY/MMDD.md`，最新消息在最上方。每条消息有时间标题，延迟到达的消息插入对应时间位置，重试更新原记录。已有正序采集条目在下次写入当天文件时自动调整为倒序。
- 每个链接的原网址保留在当天的 Memo 中，同时采集内容存入 `clips/YYYY/MMDD-标题/index.md`，网页图片、PDF 原文件等存入同目录的 `assets/`。Memo 增加指向 Clip 的相对链接，重复网址引用同一个已收集条目，抓取失败记录存根或错误。
- 微信直接发送的媒体保存在 `memos/YYYY/assets/MMDD/`，图片直接嵌入 Memo，语音、视频和文件以相对链接记录。媒体保持原始字节，下载失败时记录对应错误。
- Bundle 模式在 `summary: false` 时保存原文、来源和时间等采集元数据。摘要、分类和发布可由后续独立程序处理。可通过 `summary: true` 与独立环境变量 `WXLINK_API_BASE`、`WXLINK_MODEL`、`WXLINK_API_KEY` 启用独立 AI 摘要。
- `layout: "flat"` 继续兼容原有的每日或独立文字文件及平铺文章目录，使用 `mediaDir` 配置媒体路径。每日文件的新记录写入文件头部。
- 采集回执使用逻辑相对路径，例如 `/memos/2026/1206.md` 和 `/clips/2026/1206-标题/index.md`。Bridge 在 IM 文本及卡片、流式回复、会议和评论出口过滤常见本机绝对路径。工作目录状态显示目录简称。本机配置和程序间协议使用实际路径。
- `/help`、`/status` 显示脚本模式说明。其他文字（包括未知斜杠命令）交给脚本。

## 管理与恢复

```bash
node dist/cli.js plugin list
node dist/cli.js plugin disable capture
node dist/cli.js plugin enable capture
node dist/cli.js plugin configure capture ~/capture-config.json
node dist/cli.js profile retry-script demo
```

禁用插件后，绑定的 Profile 将在启动或处理下一条任务时提示不可用。重新启用后可以恢复。失败任务在 Profile 的 `script-jobs` 目录保留。停止 Profile 后使用 retry-script 将错误及部分成功任务重新排队，再启动。原消息及已取得的媒体可以重复处理。平台未提供媒体内容的情况需要用户重新发送。脚本成功后的 IM 回复发生失败时保留业务保存记录。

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

可选字段 sentAt 为平台发送时间（毫秒），quote 为已取得的引用文字。附件有 kind、name 和 path，下载失败时携带 error。处理结果为：

```json
{"status":"ok","reply":"已保存"}
```

status 支持 ok、partial、error。退出码非零、超时和无效 JSON 被记录为失败。插件业务写入应按 channel/profile/scope/id 做幂等处理。进程收到停止信号时未完成的任务可在下次启动恢复。插件配置是受信任的本地管理员配置，程序以 Bridge 用户权限运行。

独立仓库插件遵循同一清单格式。参考 `plugins/capture/plugin.json`，声明 id/name/version/protocolVersion/contribution/executable/args 及依赖和配置描述，再通过 plugin install 安装其源码。消息处理贡献当前为 message-handler。

## 渠道媒体

微信 iLink 使用 CDN 下载与协议 AES 解密，语音保持原始编码。微信客服使用媒体 API，Lark 使用已有资源下载机制。下载受渠道、配置附件大小、数量与平台授权限制。未取得文件时返回失败记录。当前功能以保存原始媒体为主，Agent 模式媒体处理保持原有能力。插件任务默认超时 180 秒。
