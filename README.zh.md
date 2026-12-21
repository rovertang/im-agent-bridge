# im-agent-bridge

把 IM 聊天接到本机的编程助手上：支持 **飞书 / Lark**、**微信 iLink（ClawBot）** 与 **微信客服（WeCom Kefu）**
三条通路，后端可以是
**Claude Code**、**Codex CLI** 或 **DeepSeek Harness（DSH）**。一条聊天消息会变成一次本机 agent 运行，
运行事件渲染回聊天，会话按聊天作用域持久化。

本仓库是 [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)
的 fork。包名与 CLI 仍是 `lark-channel-bridge`，上游的命令、斜杠命令与配置字段全部照旧可用；上游功能
完整保留，本 fork 是功能超集。

维护者：**罗孚传说（Rover Tang）** · <https://rovertang.com>

[English README](./README.md) · [完整使用手册](./USAGE.zh.md) · [上游原版 README](./README.upstream.zh.md)

2026-12-06 已核对[上游基准 `5898681`](https://github.com/zarazhangrui/lark-coding-agent-bridge/commit/589868119ce9a0a860aaf4936b5f9bac14e72681)，本仓库对应提交 `f13a262` 的 Git 文件树与其完全一致，后续扩展建立在该基准之上。

## 本 fork 增加了什么

- **DeepSeek Harness 后端。** `dsh` 与 `claude`、`codex` 并列：用 DSH 自己的 session id 续接会话，
  provider / 模型通过生成的 `--patch` 覆盖文件传递，API Key 留在 DSH 自己的凭据存储里——bridge 不复制密钥。
- **微信 iLink 渠道。** 与飞书并列的第二条通路：私聊文字、图片/语音/视频/文件附件、typing 提示、引用上下文、
  进度消息、发送限流，以及温和的会话轮次提醒。附件按同一条消息内的接收顺序下载，Agent 拿到本地路径、原文件名、
  类型和逐项下载结果，临时文件保留到本次运行结束。
- **微信客服（WeCom Kefu）渠道。** 第三条通路：微信用户从客服链接进入会话，企业微信把事件回调到本机
  bridge，bridge 拉取消息交给 agent，再用 `kf/send_msg` 回复。适合对外提供"扫码即用"的客服入口。
- **渠道抽象（`ChannelPort`）。** 飞书、微信、微信客服是同一套端口的三个实现，以后加第四种 IM 是小范围改动。

- **Profile 脚本模式与 capture 插件。** 独立于 Agent 运行本地消息处理程序，支持持久化任务、文字、链接和媒体收集；capture 是纯采集，不调用模型。参见[脚本模式使用手册](docs/SCRIPT_PLUGINS.zh.md)。

- **随手记（前缀路由）。** 微信里以「随手记」开头的一句话，在进模型之前就被直接写进按天聚合的 Markdown，原文不改、不追问、只回一个 ✓。和「想法」并列：想法负责梳理，随手记负责先把话放下。参见[随手记](docs/MEMO.zh.md)。

- **人设与记忆（Persona & Memory）。** 按 profile 显式开启的系统级外置记忆：工作区根目录维护 `SOUL.md`（人设）、`USER.md`（用户画像与边界）和 `MEMORY.md`（跨会话记忆）三份纯文本 Markdown；支持私聊强隔离、增量注入、超水位线后台自动精简与快照一键回滚（`profile persona` / `persona`）。参见[人设与记忆](docs/PERSONA.zh.md)。

- **Agent 能力包（kits）。** 把「记想法、记账、待办（支持自定义分类增删改查）、收集、定时报告」这些成熟的 Agent 业务规则、工具和数据打成能力包，随 profile 自动装进工作区即可在聊天里使用；`kit install/update/uninstall` 只维护工作区，不碰脚本插件的执行链路。参见[Agent 能力包文档](docs/AGENT_KITS.zh.md)。

## 三条通路，互相独立

| 维度 | 飞书 / Lark | 微信 iLink | 微信客服（WeCom Kefu） |
|---|---|---|---|
| 绑定方式 | 扫码创建 PersonalAgent 应用，或已有 App ID + Secret | 终端扫码登录 ClawBot 账号 | 企业微信后台建客服账号 + 填回调 URL |
| 传输 | WebSocket | HTTP 长轮询 | 企业微信事件回调（也可用轮询兜底） |
| 消息形态 | 卡片、markdown、流式、撤回、reaction | 纯文本回复、脚本模式入站媒体、typing | 纯文本回复、单条 ≤2048 字节、脚本模式入站媒体 |
| 聊天命令 | 完整命令集：`/new`、`/cd`、`/ws`、`/status`、`/config`、`/invite`、`/stop` 等 | `/help`、`/new`、`/reset`、`/stop`、`/status` | `/help`、`/new`、`/reset`、`/stop`、`/status` |
| 群聊与文档 | 群聊、话题群、云文档评论 | 仅私聊、单账号 | 仅一对一客服会话 |
| 访问控制 | 用户 / 群 / 管理员 | `weixin.ownerId` + `weixin.allowedUsers` | `wecomKf` 配置文件里的 owner / allow-list（首次消息绑定 owner 需显式启用） |
| 后台服务 | `start/stop/restart/status/unregister`；支持 `--web-ui` 控制面 | 同样的命令，不支持 `--web-ui` | 同样的命令，不支持 `--web-ui`；回调需公网可达 |

一个 profile 只属于一条通路，可使用 Agent 或脚本处理器。**三条通路的 session 不互通**：`/new`、`/stop` 只作用于各自
渠道。两个 profile 可以指向同一个 workspace（文件共享），但不建议这样做。

## 环境要求

- Node.js **>= 20.12.0**，pnpm 10。
- Agent 模式需至少安装并登录一个 agent：`claude`、`codex` 或 `dsh`（DSH 需 `dsh --version` 能跑通）。
- capture 插件需 Python 3.12+ 及其声明的依赖。
- 飞书 / Lark：一个 PersonalAgent 应用（扫码向导可以创建并绑定）。
- 微信：微信客户端 + ClawBot / iLink 能力；登录二维码需要 TTY。
- 微信客服：企业微信管理后台的微信客服账号（corpid + 客服 Secret），以及一个**公网 HTTPS 回调地址**
  （企业微信要能主动访问；本机可用 Caddy/nginx 反代到 bridge 的本地监听端口）。

## 安装

本 fork 未发布到 npm，需要从源码构建：

```bash
git clone https://github.com/rovertang/im-agent-bridge.git
cd im-agent-bridge
pnpm install
pnpm build
npm link        # 可选；不做全局安装时用：node bin/lark-channel-bridge.mjs <cmd>
```

`start` 会记录 CLI 路径，所以使用后台服务命令前请先做全局安装。

## 快速开始

### 飞书 / Lark

```bash
lark-channel-bridge profile create feishu --agent dsh   # 扫码向导：创建并绑定应用
lark-channel-bridge run --profile feishu                # 前台运行，确认能正常回复
lark-channel-bridge start --profile feishu              # 安装为后台服务
```

已有应用时加 `--app-id cli_xxxxxxxxxxxx` 跳过应用创建（Lark 国际版再加 `--tenant lark`）。要使用其他后端
就改成 `--agent claude` 或 `--agent codex`。

### 微信 iLink

```bash
lark-channel-bridge profile create wx --channel weixin --agent dsh
lark-channel-bridge weixin login --profile wx           # 扫二维码，必要时输入手机上的数字验证码
lark-channel-bridge run --profile wx                    # 前台运行，打印"微信渠道已上线"
lark-channel-bridge start --profile wx                  # 安装为后台服务
```

### 微信客服（WeCom Kefu）

```bash
lark-channel-bridge profile create kf --channel wecom-kf --agent dsh
# 创建后会生成模板：<profileDir>/wecom-kf/config.json（0600），手工填写 corpId / openKfId / secret
lark-channel-bridge kf config --profile kf              # 查看还缺哪些字段，并打印回调后台要填的值
lark-channel-bridge kf callback --profile kf            # 仅启动回调校验服务（首次在企微后台保存回调 URL 用）
lark-channel-bridge kf check --profile kf               # 校验 API 凭证是否可用
lark-channel-bridge run --profile kf                    # 前台运行完整收发
lark-channel-bridge start --profile kf                  # 安装为后台服务
```

回调地址形如 `https://<你的域名>/wecom-kf/callback`，需要反代到 bridge 的 `127.0.0.1:8787`。当 Token /
EncodingAESKey 为空时，`kf config` 会自动生成（纯字母数字，避开企微后台不接受的 `+` `/` `-` `_`）并打印
出来给你复制；已有值不会被覆盖。两处必须完全一致。

访问控制默认 fail-closed：请在渠道配置文件里填 `ownerId`（或 `allowedUsers` 白名单）。
`bindFirstUserAsOwner` 是**显式可选项、默认关闭**——客服链接是公开的，不要让第一个进来的人继承一个能执行
命令的 agent。想知道自己的 `external_userid`：先给客服发一条消息，再跑 `kf sync --profile kf`。

### 后台服务与多 profile

```bash
lark-channel-bridge start|stop|restart|status|unregister [--profile <name>]
lark-channel-bridge profile list|use|remove|export <name>
```

服务按 profile 隔离：macOS launchd、Linux systemd 用户单元、Windows 计划任务。可以同时跑多个 profile
（例如一个飞书、一个微信 iLink、一个微信客服），每个 profile 有独立的凭据、会话、工作目录和日志。`profile list` 会显示每个
profile 的通路、agent 和运行中的 pid。

## 文档

- **[USAGE.zh.md](./USAGE.zh.md)** — 完整使用手册：架构与三条通路、绑定与初始化、日常命令表、默认
  workspace、权限与安全、媒体/引用/进度能力、排错、已知限制与数据目录。
- [README.upstream.md](./README.upstream.md) / [README.upstream.zh.md](./README.upstream.zh.md) —
  上游原版文档，原样保留，用于查阅继承来的功能。
- [docs/UPGRADE.zh.md](./docs/UPGRADE.zh.md) — 升级流程、发布包布局（版本目录 + `current` 链接）与回滚。
- [docs/AGENT_KITS.zh.md](./docs/AGENT_KITS.zh.md) — Agent 能力包：和脚本插件的分工、安装与升级、内置包清单、自己写一个包。
- [docs/MEMO.zh.md](./docs/MEMO.zh.md) — 随手记：触发词、落盘格式、配置命令与边界。
- [docs/PERSONA.zh.md](./docs/PERSONA.zh.md) — 人设与记忆：SOUL/USER/MEMORY 三文件、隐私隔离、水位线整理与快照回滚。
- [飞书文档](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e)
- [docs/GIT_COMMIT_RULES.md](./docs/GIT_COMMIT_RULES.md) — 提交/推送规则与密钥扫描。

## 开发

```bash
pnpm test            # 单元 + 集成 + 进程级测试
pnpm typecheck
pnpm build
pnpm hooks:install   # 安装 git-guard 提交/推送钩子（每个克隆一次）
pnpm ci:local        # 推送前完整检查：规则 + 测试 + 类型检查 + 构建
```

## 维护者与许可

本 fork 由 **罗孚传说（Rover Tang）** 维护 · <https://rovertang.com> · 公众号 **罗孚传说**。
与 DSH 后端或微信渠道相关的问题和 PR，欢迎提到
[本 fork](https://github.com/rovertang/im-agent-bridge/issues)；bridge 本身的问题请提到
[上游项目](https://github.com/zarazhangrui/lark-coding-agent-bridge/issues)。

[MIT](./LICENSE)，继承自上游项目。

### 脚本 Profile 与 capture 插件

Profile 可切换为纯脚本模式，直接处理消息及媒体。详见 [脚本模式与插件使用手册](docs/SCRIPT_PLUGINS.zh.md)。

### Agent 能力包（kits）

Agent 模式下的业务能力不必每次从零写：`kits/` 提供可安装的能力包（记想法、记账、待办、收集、定时报告），
安装到工作区后由 agent 按包内 `AGENTS.md` 调用确定性工具。详见 [Agent 能力包文档](docs/AGENT_KITS.zh.md)。
