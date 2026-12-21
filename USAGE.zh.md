# lark-channel-bridge（DSH fork）使用文档

> 面向本仓库的维护者和日常使用者：既讲清两条通路（飞书 / 微信 iLink）的架构，也能照着完成绑定与日常使用。
> 命令名、配置键、路径与默认值取自当前代码（`package.json` 版本 `0.11.0`）；若有出入，以代码为准。
> 上游功能的完整说明见 [`README.zh.md`](./README.zh.md)；提交规范见
> [`docs/GIT_COMMIT_RULES.md`](./docs/GIT_COMMIT_RULES.md)。文中 token / 账号 / userId / base URL 一律为占位符。

## 快速开始

```bash
git clone https://github.com/rovertang/im-agent-bridge.git && cd im-agent-bridge
pnpm install && pnpm build && npm link        # 或始终用 node bin/lark-channel-bridge.mjs

# 飞书：扫码建应用（或加 --app-id），然后前台跑起来
lark-channel-bridge profile create feishu --agent dsh && lark-channel-bridge run --profile feishu

# 微信 iLink：创建 profile → 扫码登录 → 前台跑起来
lark-channel-bridge profile create wx --channel weixin --agent dsh
lark-channel-bridge weixin login --profile wx && lark-channel-bridge run --profile wx

# 微信客服：创建 profile → 填写 wecom-kf/config.json → 配好公网回调 → 前台跑起来
lark-channel-bridge profile create kf --channel wecom-kf --agent dsh
lark-channel-bridge kf config --profile kf            # 打印待填字段与回调后台要填的值
lark-channel-bridge run --profile kf
```

## 1. 概览

### 1.1 bridge 是什么

`lark-channel-bridge` 把 IM 聊天接上本机的编程 agent：聊天里的消息被转成一次本机 agent 运行，运行事件被渲染回
聊天消息，会话按作用域持久化，从而支持多轮续接、`/new` 重置、工作目录切换。本 fork 在上游基础上：

1. 增加 **DeepSeek Harness（`dsh`）** 作为第三种 agent，与 `claude`、`codex` 并列；
2. 增加 **微信 iLink（ClawBot）** 作为第二条渠道，与飞书通路并列；
3. 增加 **微信客服（WeCom Kefu）** 作为第三条渠道，用企业微信的事件回调把"客服会话"桥到本机 agent。

一个 profile 只属于一条通路、一种 agent；同一个 `config.json` 可以管理多个 profile。

### 1.2 三条通路

| 维度 | 飞书 / Lark | 微信 iLink | 微信客服（WeCom Kefu） |
|---|---|---|---|
| 配置 | `channel.kind` 缺省（即 `lark`） | `channel.kind: "weixin"` | `channel.kind: "wecom-kf"` |
| 身份 | 飞书 PersonalAgent 应用（`accounts.app`） | 微信 ClawBot 账号（`ilink_bot_id`） | 企业微信 corpid + 客服账号 `open_kfid` |
| 凭据 | `secrets.enc` / 加密 keystore / `${ENV}` | `<profileDir>/weixin/accounts/<safeId>.json`（0600） | `<profileDir>/wecom-kf/config.json`（0600，手工填写） |
| 传输 | WebSocket（`@larksuite/channel`） | HTTP 长轮询（`ilink/bot/getupdates`） | 企微事件回调（`kf_msg_or_event`）+ `kf/sync_msg` 拉取 |
| 消息形态 | 卡片 / markdown / 文本、流式、撤回、reaction | 纯文本、append-only、typing | 纯文本、单条 ≤2048 字节、追加式、可撤回 |
| 能力 | 附件、引用、话题、文档评论、会议、lark-cli、交互卡片 | 私聊文本、引用上下文、typing、进度提示 | 一对一客服文本、客服欢迎语、撤回 |
| 启动 | `run/start --profile X`，支持 `--web-ui` 控制面 | `run/start --profile X`，**不支持** `--web-ui` | `run/start --profile X`，**不支持** `--web-ui`；需公网回调 |
| 聊天命令 | 完整命令集（含卡片类） | `/help` `/new` `/reset` `/stop` `/status` | `/help` `/new` `/reset` `/stop` `/status` |

### 1.3 共同点与差异

共同点：以 profile 为隔离单位（独立的 agent 配置、会话、工作目录、日志、运行锁）；复用
`startRunFlow → RunExecutor → AgentAdapter.run` 与 session / workspace / 访问控制 / 权限策略；都能用 `run`
（前台）或 `start`（launchd / systemd / schtasks）运行；默认工作目录、权限模式、DSH provider 写法一致。

差异：飞书有交互卡片、流式输出和停止按钮；微信 iLink 与微信客服都只能发不可编辑的文本，**没有**卡片、
按钮、`/config` 表单、流式草稿，也没有 `/cd`、`/ws`，工作目录固定为 `workspaces.default`；两者的访问控制
都在各自渠道配置里（fail-closed），没有 `/invite`；两者都不走 supervisor/控制面。

微信 iLink 与微信客服的区别：iLink 是**你主动扫码登录一个 bot 账号**、靠长轮询收消息，只有登录者本人能对话；
微信客服是**对外暴露一个客服入口**，任何人从客服链接进来都能发起会话，因此依赖企业微信的"接收消息服务器"
回调（需要公网 HTTPS 地址），消息单条上限也从 4000 字符降到 **2048 字节**。

## 2. 架构与实现

### 2.1 进程与 profile 模型

```text
~/.lark-channel/{config.json, active-profile, profiles/<profile>/, registry/}

CLI → resolveProfileRuntime()   # 解析 profile、迁移旧配置、补默认 workspace
    → 飞书：Supervisor → startChannel() → LarkChannel（WS）
    → 微信：startWeixinProfile() → startWeixinTransport() → WeixinRunner
```

运行形态：

| 形态 | 命令 | 说明 |
|---|---|---|
| 单 profile 前台 | `run [--profile X]` | 终端前台，Ctrl-C 退出 |
| 单 profile 守护 | `start/stop/restart/status/unregister [--profile X]` | 交给操作系统托管 |
| 机器级控制面 | `run --web-ui` / `start --web-ui` | 一个进程托管所有 profile + Web 控制台；**只支持飞书 profile** |

并发保护：profile 锁（同一 profile 不能起两份，冲突时前台会询问是否停掉占用者）；app/渠道锁
（飞书按 `app_id`、微信按 `weixin:<ilink_bot_id>`，同一身份不能被两个 profile 同时使用）；host 锁
（仅 `--web-ui`，保证一台机器一个 supervisor）。

### 2.2 飞书通路

- **连接**：`createLarkChannel()` 建立 WebSocket，握手完成才算上线；`keepalive` 负责 ping、重连与
  强制重连（`/reconnect`）。
- **入站**：`channel.on({ message, cardAction, comment, … })` → 计算 scope（私聊/群 `chat_id`、话题群
  `chat_id:thread_id`、评论 `doc:` 前缀）→ 访问控制 → 命令分发 → 未命中则进 600ms 静默合并队列，
  合并后批量交给一次 run。
- **出站**：同一条 `RunState` 有四条渲染路径——交互卡片（CardKit 2.0，带停止按钮）、markdown 卡片、
  纯文本、COT 过程气泡。停止按钮、`/config` 表单、`/invite` 选择器都依赖卡片能力。
- **lark-cli**：每个 profile 有独立配置目录，agent 进程通过 `LARKSUITE_CLI_CONFIG_DIR` 指向它；身份策略
  默认 `bot-only`，可在 `/config` 切到 `user-default`。文档评论、视频会议、附件也只在飞书侧实现。
- **云文档评论**：云文档评论按文档权限生效：不需要单独的 workspace 绑定或文档白名单；在支持的文档评论里
  @bot，即可在同一线程内回复。

### 2.3 微信通路（iLink）

协议层 vendor 自官方 `openclaw-weixin`（MIT，v2.4.10），改写为无 openclaw 依赖，位于 `src/channel/weixin/`。

**生命周期与入站**

```text
startWeixinTransport()
  → notifyStart()        # ilink/bot/msg/notifystart；未上线前用户消息不会投递
  → 循环 getUpdates()    # 长轮询（约 35s）
      → 持久化 get_updates_buf 游标 → <profileDir>/weixin/<safeId>.sync.json
      → message_id 去重 → 只处理 message_type=user → 交给 runner
  → stop(): abort 长轮询 → 等循环退出 → 落盘游标 → notifyStop()
```

- 连续失败 3 次进入 30s 退避，单次失败 2s 重试；错误只记日志，不退出循环。
- `ret/errcode = -14` 视为 **token 失效**：状态变 `token-expired`，循环终止，日志出现 `transport-stopped`，
  只能重新 `weixin login`。
- 每条入站消息带一个 `context_token`，回复时原样回传，用于会话关联。
- 同一对端 600ms 内的连续文本合并成一次运行（从首条起最多等 2s）；`/new`、`/stop` 等命令不参与合并，立即处理。
- 入站附件（图片/语音/视频/文件）在 Agent 模式下复用 Script 模式的 CDN 下载与 AES 解密能力：按
  `item_list` 的接收顺序下载到 `<profileDir>/media/`，把本地路径、原文件名、类型和逐项下载结果写入 prompt
  的 `<attachments>` 块。纯附件消息也会触发一次 Agent 运行；临时文件保留到本次运行结束后清理。

**出站（append-only）**

- 没有"编辑 / 撤回 / reaction"接口，`message_state` 只写 `FINISH`；能力位是 `streaming: 'none'`、
  `recall: false`，调用方必须自行降级。
- 每条消息使用**新的 `client_id`**（服务端幂等键）；超过 4000 字符按行切分；同一会话两条出站至少间隔
  300ms（`WEIXIN_MIN_SEND_INTERVAL_MS`），防止服务端限流丢消息。
- 目前只支持文本；`card` / `image` / `file` payload 抛 `ChannelUnsupportedError`（媒体回传未实现）。

**typing**：用 `ilink/bot/getconfig` 取 per-user `typing_ticket`，再调 `sendtyping`；心跳 4s，结束发取消。
typing 只是观感信号，取不到 ticket 或发送失败只记 warning，不影响回复。

**引用缓存**：微信的引用回复只给 `ref_msg.message_item.msg_id`，不带原文。bridge 按"账号 + 对端"维护
500 条环形缓存（`<profileDir>/weixin/quotes.json`，0600），用户消息与 bot 回复都记录；运行时解析成
`<quoted_message id="…" from="user|bot">…</quoted_message>` 拼在消息前。缓存未命中时退回客户端内联文本，
再没有就写"内容不可用"。

**轮次计数与软提示**：每条被受理的**消息批次**（合并后的一次运行）计数 +1，按"账号|对端"持久化到
`<profileDir>/weixin/turns.json`，`/new`、`/reset` 清零。阈值是常量 `WEIXIN_MAX_SESSION_TURNS = 50`：

- 达到 25 轮（`ceil(50/2)`）时在回复末尾**一次性**追加"当前会话较长，如需重新开始可发送 /new"；
- 达到 50 轮后每条回复都追加"消息交互次数较多，建议使用 /new 命令重新开启新会话"。

这只是 UX 提示，**从不阻断**消息；实测服务端没有硬性轮次上限。

**进程与作用域**：会话 scope 固定为 `wx:dm:<peer>`（`peer` 是对方 `ilink_user_id`），与飞书的 `chat_id`
命名空间区分；`startWeixinProfile()` 依次取 profile 锁与渠道锁、写注册表（`tenant/channel=weixin`）、
启动传输、构造 runner，停止时依次停 runner → 停 transport → 注销 → 释放锁。一个 profile 只用
`weixin.accounts[0]`（多账号未支持）；只处理私聊。

### 2.4 DSH 后端如何被调用

一次运行就是一个 `dsh` 进程：

```bash
dsh --profile headless \
    --patch <profileDir>/dsh/provider.patch.yml \
    --patch <profileDir>/dsh/model-<hash>.patch.yml \
    --json \
    [--session-id session-<uuid>] -
```

- **工作目录**不作为参数：bridge 直接以本次运行的 cwd 启动子进程，DSH 由此推导会话工作区与沙箱授权根。
  这也是 `/cd`、`/ws` 能原样生效的原因。
- **权限模式**走 `DSH_PERMISSION_MODE`（`read-only` / `workspace-write` / `danger-full-access`），与 bridge
  词汇一致，是经校验的直通。
- **任务本体**从 stdin 传入，避免多行长 prompt 出现在命令行上（Windows 会截断命令行）。
- 两份覆盖文件写在 `<profileDir>/dsh/`（内容不变不重写，不改磁盘上的 DSH profile）：
  `provider.patch.yml` 声明 provider 与模型列表，`model-<hash>.patch.yml` 固定 `agent-default-model`。
  **后者不可省略**，否则会落到 DSH 内置路由并报 `MISSING_CREDENTIAL`。
- **会话续接**：DSH 在 stdout 输出 `{"type":"session","sessionId":"session-…"}`，bridge 记入
  `sessions.json`，下一轮用 `--session-id` 回传；DSH 被当作"session id 类" agent。
- **模型选择**：飞书可在 `/config` 里选；微信没有 `/config`，只能改 `preferences.model`
  （或依赖 `provider.defaultModel`），重启生效。
- **`/stop`**：其他平台发 `SIGTERM`；Windows 上 `dsh` 通常是 `.cmd` 包装脚本，bridge 用
  `taskkill /PID <pid> /T /F` 终止整棵进程树，宽限期后仍存活则回退 `SIGKILL`。

### 2.5 微信客服通路（WeCom Kefu）

与企业微信"微信客服"（应用管理 → 微信客服）对接，链路分两段：

```
微信用户 → 客服链接/二维码 → 企业微信
   ↓ 事件推送（kf_msg_or_event，AES 加密，回调 URL）
本机 Caddy/nginx（公网 HTTPS）→ 127.0.0.1:8787 /wecom-kf/callback
   ↓ 回调只带 token，不带消息体
bridge 用 kf/sync_msg 拉取消息（游标 + msgid 去重，持久化到 <profileDir>/wecom-kf/sync-<open_kfid>.json）
   ↓ 归一化成 WecomKfInboundMessage
WecomKfRunner → startRunFlow → RunExecutor → AgentAdapter
   ↓ 回复
kf/send_msg（touser=external_userid，open_kfid=客服账号，文本 ≤2048 字节，自动分片）
```

关键实现点：

- **回调服务器**（`src/channel/wecom-kf/callback.ts`）：`GET` 处理企微的 URL 校验（校验 `msg_signature`、
  AES 解密 `echostr` 后原样返回）；`POST` 校验签名并解密，拿到 `kf_msg_or_event` 后立即回 `success`
  （企微要求 5s 内响应），再异步拉取消息。签名/解密失败返回 403。
- **同步与去重**（`src/channel/wecom-kf/transport.ts` + `sync-store.ts`）：每次事件触发一轮 `sync_msg`，
  按 `has_more` 循环拉完；`msgid` 环形去重（500 条）防止重复投喂给 agent；游标在每轮结束后落盘，重启不丢。
- **回调加解密**（`protocol/crypto.ts`）：AES-256-CBC + PKCS#7（块大小 32），`receiveid` 必须等于 corpid。
- **发送**（`port.ts`）：按**字节**（不是字符）切分到 2048 字节以内，优先按行切；发送串行化并有最小间隔；
  首次发送若撞上"会话状态"类错误，会先尝试把会话切到"智能助手接待"再重试一次。
- **欢迎语**：`enter_session` 事件带一次性 `welcome_code`，bridge 用它下发 `kf/send_msg_on_event` 欢迎语
  （`welcomeText` 可配置）。
- **来源过滤**：只把客户本人发送的消息（`origin=3`，或老服务端不带该字段）交给 agent；人工客服在企微侧
  的回复（`origin=5`）不会触发 agent，避免"自问自答"和刷屏。
- **配额**：微信客服限制"一次用户咨询最多下发 5 条消息"，因此**进度消息默认关闭**
  （`showProgress: false`），单次运行最多下发 4 条**线上消息**（按 2048 字节分片后的条数计，不是"逻辑
  回复次数"）；超出部分会截断并附一句提示。这个上限只覆盖"一次 agent 运行"，欢迎语与命令回复不计入。
  回答应力求一条说清。
- **访问控制**（`src/runtime/wecom-kf-access.ts`）：默认 fail-closed。配置里写了 `ownerId` 或
  `allowedUsers` 就按名单放行；两者都没有时**一律拒绝**，除非显式打开 `bindFirstUserAsOwner`——此时
  **第一条消息的发送者**会被绑定为 owner（记录在 `<profileDir>/wecom-kf/owner.json`）。默认关闭是因为客服
  链接公开、而 agent 能在本机执行命令；首次联调可用 `--bind-first-user` 临时开启。
- **不支持**：`--web-ui` 控制面、卡片、流式编辑、`/cd`、`/ws`、群聊、图片/文件/语音（收到非文本会回一句提示）。

### 2.6 三条通路互相独立（重要）

1. **session 不互通。** 会话状态按 profile 存放，scope 也做了命名空间隔离（飞书 `chat_id` /
   `chat_id:thread_id` / `doc:`，微信 `wx:dm:<peer>`，微信客服 `kf:dm:<open_kfid>:<external_userid>`）。
   即使两个 profile 指向同一目录，也不会共享会话，更不会"接着聊"。
2. **`/new`、`/stop` 只作用于各自渠道。** 微信发 `/new` 只清微信那个私聊的会话；飞书会话与正在跑的任务
   不受影响。`/stop` 同理，只停本渠道当前那次运行。
3. **workspace 可以指向同一目录（文件共享），但不建议。** 两个 agent 会看到同一批文件，也可能同时写同一
   文件；DSH 的会话/沙箱根按 cwd 推导，cwd 一变会话即失效。共享只适合只读资料或人工协调的场景。
4. **多个 profile 可以同时运行。** 典型组合：`feishu` + `wx` + `kf`，或两个不同 PersonalAgent 应用。限制：同一
   profile 不能起两份、同一微信账号不能被两个 profile 同时使用、同一飞书应用不能同时被两个 profile 连接、
   同一 `open_kfid` 不能被两个 profile 同时连接（渠道锁按 `wecom-kf:<open_kfid>` 隔离）。
5. **`profile use` 只是 CLI 默认值。** 它影响不带 `--profile` 的命令（`run`、`start`、`weixin login`、
   `kf config`、`profile list` 的高亮），不影响已在运行的守护进程。

## 3. 环境要求与安装

| 项目 | 要求 |
|---|---|
| Node.js | `>= 20.12.0`（`engines`） |
| 包管理器 | pnpm 10（`packageManager: pnpm@10.33.0`） |
| DSH | 可执行的 `dsh`，已登录要用的 provider；`dsh --version` 能跑通 |
| 飞书 | PersonalAgent 应用（可扫码创建），或已有 `App ID` + `App Secret` |
| 微信 iLink | 微信客户端 + 可扫码登录的 ClawBot / iLink 能力；二维码需要 TTY |
| 微信客服 | 企业微信管理后台的微信客服账号（corpid + 客服 Secret）+ **公网 HTTPS 回调地址**（可反代到本机 `127.0.0.1:8787`） |
| 服务托管 | macOS launchd、Linux systemd 用户单元、Windows 计划任务 |

```bash
git clone https://github.com/rovertang/im-agent-bridge.git
cd im-agent-bridge
pnpm install
pnpm build
npm link        # 可选；不做全局安装时用 node bin/lark-channel-bridge.mjs <cmd>
```

- 本 fork 未发布到 npm，必须从源码构建；`bin/lark-channel-bridge.mjs` 加载 `dist/cli.js`，构建失败就无法
  运行 CLI。
- `run` 用 `npx` 临时运行可以，但 `start` 会记录 CLI 路径，**必须**用全局安装后的稳定路径。
- 自检：`pnpm test`、`pnpm typecheck`、`pnpm build`。

## 4. 绑定与初始化

### 4.1 飞书通路

```bash
# 方式 A：扫码创建应用（推荐首次使用；目录必须已存在）
lark-channel-bridge profile create feishu --agent dsh
lark-channel-bridge profile create feishu --agent dsh --workspace ~/work/my-project

# 方式 B：已有应用（--tenant lark 用于 Lark 国际版，默认 feishu）
lark-channel-bridge profile create feishu --agent dsh --app-id cli_xxxxxxxxxxxx
# 交互式输入 App Secret；或在可信环境用 --app-secret 传入
```

方式 A 在 TTY 中渲染二维码 → 用飞书 / Lark 扫码 → 选择或创建 PersonalAgent 应用 → 写入
`~/.lark-channel/config.json`。方式 B 会校验凭据并打印 bot 名称；非交互环境必须传 `--app-id`，密码仍需
交互输入或显式传参。

首次运行与 lark-cli 预检：

```bash
lark-channel-bridge run --profile feishu    # 前台调试
lark-channel-bridge start --profile feishu  # 确认可用后安装为后台服务
```

- 首次 `run/start` 会做 lark-cli 预检：未安装时在 TTY 里提示并自动安装、自动 bind；非 TTY 只打印手动安装
  提示后继续启动。要跳过：`--skip-check-lark-cli`。
- 预检还会检查 agent 是否可用（DSH 冷启动要跑 `dsh --version`，超时放宽到 20s）。
- 新建 profile 的 `dsh.provider` 只是占位示例（`oneapi.example.com` 不是真实网关）：必须改成自己的
  OpenAI 兼容网关，并确认 `apiKeyEnv` 指向的凭据存在于 DSH 的凭据存储（`$DSH_HOME/.credentials.yaml`）。
  密钥不要写进 bridge 配置。

### 4.2 微信通路

**第 1 步：创建 weixin profile**

```bash
lark-channel-bridge profile create wx --channel weixin --agent dsh
lark-channel-bridge profile create wx --channel weixin --agent dsh --workspace ~/work/demo
```

- `--channel weixin` 跳过飞书扫码/凭据向导，写入 `channel: { kind: "weixin" }` 与 `weixin: { accounts: [] }`，
  **不需要**任何飞书凭据。
- `--agent` 可选 `claude` / `codex` / `dsh`；不传时按 profile 名推断（名为 `dsh`/`codex` 用对应 agent），
  否则默认 `claude`。**微信 + DSH 请显式写 `--agent dsh`。**
- 创建时就会解析 `dsh`（`PATH` 或 `LARK_CHANNEL_DSH_BIN`），找不到直接失败。
- 若根配置还是旧版单 profile 飞书格式，会提示先跑一次 `run` 完成迁移。

**第 2 步：扫码登录**

```bash
lark-channel-bridge weixin login --profile wx
```

- 在 TTY 中运行：终端打印 ASCII 二维码，同时给出可复制的链接（二维码显示失败时用手机打开）。
- 手机扫码后可能要求输入**手机微信上显示的数字验证码**，按提示输入回车即可。整段流程总超时 480s，
  二维码过期会自动刷新（最多 3 次）；同一个错误验证码重复提交会直接中止。需要验证码时非 TTY 会失败。
- 凭证写入 `<profileDir>/weixin/`：`index.json`（账号索引）与 `accounts/<safeId>.json`
  （`ilink_bot_id`、`bot_token`、`baseUrl`、`ilink_user_id`，0600）。**token 不写进 `config.json`**，
  配置里只记录 `weixin.accounts: [{ id, baseUrl }]` 和扫码者绑定的 `ownerId`。
- 已绑定的账号再次扫码会得到 `binded_redirect`：服务端不下发新凭证，CLI 报错退出，但**本地既有凭证仍有效**，
  直接 `run` 即可（见 §6.2）。登录完成后需（重新）启动 bridge 才生效。

**第 3 步：运行**

```bash
lark-channel-bridge run --profile wx        # 前台，会打印"微信渠道已上线"
lark-channel-bridge start --profile wx      # 后台服务（launchd / systemd / schtasks）
lark-channel-bridge status --profile wx
```

`run/start` 会预检本地微信凭证与 agent；没登录过会直接报：

```text
profile「wx」还没有登录微信账号：请先运行 `lark-channel-bridge weixin login --profile wx`。
```

调试用的一次性发送（不需要 bridge 在跑；多账号用 `--account`，默认 `weixin.accounts[0]`）：

```bash
lark-channel-bridge weixin send --profile wx --to <ilink_user_id> --text "hello"
```

### 4.3 微信客服通路

微信客服的定位与微信 iLink 不同：它是一个**对外的客服入口**，配置项也比另外两条通路多（企业微信后台 +
本机配置文件 + 公网回调）。整体分 5 步。

**第 1 步：在企业微信后台拿到三个值**

1. **企业ID（corpid）**：我的企业 → 企业信息 → 企业ID，形如 `ww0123456789abcdef`。
2. **微信客服 Secret**：应用管理 → 微信客服 → 「API」/「接收消息」页面里的 Secret。
   **注意**：这个 Secret 与"自建应用"的 Secret 不是同一个，别拿错。
3. **客服账号ID（open_kfid）**：管理后台 → 微信客服 → 账号管理里能看到；也可用 API 列出：

```bash
# 用 corpid + 客服 Secret 换 token，再列出该企业下的客服账号
curl -s "https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=<corpid>&corpsecret=<secret>"
curl -s -X POST "https://qyapi.weixin.qq.com/cgi-bin/kf/account/list?access_token=<token>" \
  -H 'content-type: application/json' -d '{"offset":0,"limit":100}'
```

**重要坑**：客服链接 `https://work.weixin.qq.com/kfid/kfcxxxxxxxx` 里那串 `kfc…` 是**链接 ID，不是
open_kfid**。直接拿它调 `sync_msg` 会报 `errcode=95000 invalid open_kfid`。必须用 `kf/account/list`
返回的 `open_kfid`（形如 `wk0123456789abcdefghijklmnopqrst`）。

**第 2 步：创建 profile 并填写配置文件**

```bash
lark-channel-bridge profile create kf --channel wecom-kf --agent dsh
# 生成 <profileDir>/wecom-kf/config.json（0600），手工编辑它
lark-channel-bridge kf config --profile kf      # 打印"还缺什么"+ 回调后台要填的三个值
```

`config.json` 的字段与含义（本文件同时是三条通路里唯一"手工填写"的配置，因为值都很渠道本地）：

```json
{
  "corpId": "ww0123456789abcdef",          // 企业ID（示例）
  "openKfId": "wk0123456789abcdefghijklmnopqrst",  // 客服账号ID（示例；不是链接里的 kfc…）
  "secret": "<微信客服 Secret>",
  "baseUrl": "https://qyapi.weixin.qq.com",   // 可选，默认即此
  "receive": {
    "mode": "callback",                   // callback（推荐）/ poll / both
    "callback": {
      "host": "127.0.0.1",                // bridge 本地监听
      "port": 8787,
      "path": "/wecom-kf/callback",
      "publicUrl": "https://<你的域名>/wecom-kf/callback",  // 仅供排错/提示
      "token": "<回调 Token>",             // 必须与企微后台完全一致
      "encodingAesKey": "<43 位 EncodingAESKey>"
    },
    "pollIntervalMs": 3000                // poll/both 模式的轮询间隔（≥1000）
  },
  "ownerId": "",                          // 推荐：绑定 owner 的 external_userid
  "allowedUsers": [],                     // 可选：允许对话的 external_userid 名单
  "bindFirstUserAsOwner": false,          // 默认关闭；仅"有人看着的首次联调"可临时设为 true
  "welcomeText": "你好，我是 AI 助手…",    // enter_session 事件的欢迎语
  "showProgress": false                   // 进度消息（会占用 5 条配额）
}
```

也可以用 `kf config` 的旗标改写，不必手改 JSON：

```bash
lark-channel-bridge kf config --profile kf \
  --corp-id ww0123456789abcdef \
  --open-kf-id wk0123456789abcdefghijklmnopqrst --secret '<secret>' \
  --mode callback --callback-port 8787 \
  --callback-public-url https://<你的域名>/wecom-kf/callback \
  --callback-token '<token>' --encoding-aes-key '<43位key>'
lark-channel-bridge kf config --profile kf --owner-id <external_userid>          # 推荐
lark-channel-bridge kf config --profile kf --allow-user <external_userid>         # 或白名单
lark-channel-bridge kf config --profile kf --bind-first-user                     # 仅首次联调时临时开启
```

`kf config` 会在 Token / EncodingAESKey 为空时**自动生成并打印**（纯字母数字，避开企微后台不接受的
`+` `/` `-` `_`），直接复制到后台即可；已有值不会被覆盖。需要自己生成时注意：**EncodingAESKey 必须是
43 位英文字母或数字**，用 base64 随机生成有时会包含 `+` 或 `/`，建议生成后确认 `^[A-Za-z0-9]{43}$`：

```bash
node -e "const c=require('crypto');let k;do{k=c.randomBytes(32).toString('base64').replace(/=+$/,'')}while(!/^[A-Za-z0-9]{43}$/.test(k));console.log(k)"
```

**第 3 步：把回调地址暴露到公网**

企业微信要能主动访问回调 URL。本机 bridge 只监听 `127.0.0.1:8787`，所以要用反向代理（Caddy/nginx/
frp 均可）。Caddy 示例（**注意放在 `basic_auth` 之外**，否则企微的校验请求会被 401 挡掉）：

```caddyfile
:443 {
    @wecomkf path /wecom-kf/callback
    handle @wecomkf {
        reverse_proxy 127.0.0.1:8787
    }
    # 其他站点的规则照旧…
}
```

改完 `caddy reload`（或向 `caddy run` 进程发 `USR1`）。先用探针确认链路通：

```bash
# 本机起一个临时探针，确认"公网 → 本机 8787"这一段是通的
node -e "require('http').createServer((q,r)=>r.end('probe-ok')).listen(8787,'127.0.0.1')" &
curl -s https://<你的域名>/wecom-kf/callback     # 应输出 probe-ok
```

**第 4 步：先在企微后台保存回调配置（关键顺序）**

企微后台点「保存」时会**立即**请求该 URL 做校验（GET + `echostr`）。如果那一刻本机没有进程监听
8787，就会报：

```text
The request for openapi callback address failed.
```

所以先用只跑回调校验服务的命令把监听起起来，**再**回后台点保存：

```bash
lark-channel-bridge kf callback --profile kf
# ✓ 回调校验服务已启动：http://127.0.0.1:8787/wecom-kf/callback
#   公网地址（填入企微后台）：https://<你的域名>/wecom-kf/callback
```

后台要填的三项：

| 后台字段 | 填什么 |
|---|---|
| 回调URL | `https://<你的域名>/wecom-kf/callback`（必须与 `publicUrl`/`path` 一致） |
| Token | `config.json` 的 `receive.callback.token` |
| EncodingAESKey | `config.json` 的 `receive.callback.encodingAesKey`（43 位） |

保存成功后 `Ctrl-C` 结束校验服务。**之后每次重启 bridge 都要保证 8787 已被占用**，否则企微后台无法重新
校验（不影响已生效的回调推送，但改配置时会失败）。

**第 5 步：验证并启动完整 bridge**

```bash
lark-channel-bridge kf check --profile kf     # 校验 corpid/secret 能换到 access_token
lark-channel-bridge kf sync --profile kf      # 拉一次消息，能看到 external_userid 与事件
lark-channel-bridge run --profile kf          # 前台运行完整收发
lark-channel-bridge start --profile kf        # 确认无误后装成后台服务
```

**先解决"我是谁"**：访问控制默认 fail-closed，没有 `ownerId`/白名单时机器人不会回任何人。推荐流程：

1. 微信打开客服链接发一条消息（此时会不会被回复取决于配置）；
2. 查自己的 `external_userid`：`lark-channel-bridge kf sync --profile kf`；
3. 写进配置并重启：`lark-channel-bridge kf config --profile kf --owner-id <external_userid>`。

首次联调若想省一步，可临时 `--bind-first-user`：此时第一条消息的发送者会被绑定为 owner，日志出现
`owner-bound source=first-inbound-message`。**公开的客服链接请勿长期保留这个设置**（它意味着任何第一个
进来的人都能驱动一个能在你机器上执行命令的 agent），联调完请写入显式 `ownerId` 并关掉它。

之后每次对话：`enter_session` 事件在有 `welcomeText` 时先发欢迎语；客户消息交给 agent；回复通过
`kf/send_msg` 发回。

连接成功的判断：`lark-channel-bridge ps` 里出现 `tenant/channel=wecom-kf` 的条目，
日志（`<profileDir>/logs/bridge-<date>.jsonl`）出现 `transport-online mode=callback`。

### 4.4 profile 切换与管理

```bash
lark-channel-bridge profile list                       # ACTIVE / PROFILE / CHANNEL / AGENT / STATUS
lark-channel-bridge profile use wx                     # 切换默认 profile
lark-channel-bridge profile remove old --purge --yes   # 默认归档；--purge --yes 彻底删除
lark-channel-bridge profile export wx --output ./wx-profile.json
lark-channel-bridge profile export wx --include-secrets --yes   # 连同敏感配置一起导出
```

- `profile list` 的 `CHANNEL` 列显示 `lark`、`weixin` 或 `wecom-kf`，`STATUS` 显示运行中的 pid/agent。
- `profile remove` 会先检查运行锁：先 `stop`/`unregister` 再删。
- **备份提醒**：`profile export` 只导出 profile 配置，**不含**渠道敏感值：微信 bot token 在
  `<profileDir>/weixin/`，微信客服的 Secret / 回调 Token / EncodingAESKey 在
  `<profileDir>/wecom-kf/config.json`。迁移整机时要一起复制并保持 0600。
- 推荐用不同 profile 名（如 `feishu`、`wx`、`kf`）分别承载三条通路；不要试图在一个 profile 里同时接飞书和
  微信——`channel.kind` 只能取一个值。

## 5. 日常使用

### 5.1 飞书命令表

私聊不需要 `@`；群聊和话题群默认需要 `@bot`（`@all` 被忽略）。以下命令只在飞书通路可用，微信没有对应实现。

| 命令 | 作用 |
|---|---|
| `/new`、`/reset` | 清空当前会话 |
| `/cd <path>` | 切换工作目录并重置会话 |
| `/ws list` / `/ws save <name>` / `/ws use <name>` / `/ws remove <name>` | 命名工作目录管理 |
| `/resume` | 延续同一 agent、同一工作目录、同一权限模式下兼容的历史 |
| `/status` | 显示 profile、agent、工作目录、会话、lark-cli 身份和运行状态 |
| `/config` | 调整展示偏好、模型、访问设置和 lark-cli 身份策略（卡片表单） |
| `/invite user @name` / `/invite admin @name` / `/invite group` / `/invite all group` | 访问控制 |
| `/remove user @name` / `/remove admin @name` / `/remove group` | 移除访问条目 |
| `/stop` | 停止当前运行（卡片上的停止按钮等价） |
| `/timeout [N\|off\|default]` | 设置或清除当前会话的空闲看门狗 |
| `/ps` / `/exit <id\|#>` | 列出本机 bridge 进程 / 停止某个进程 |
| `/reconnect` | 强制 WebSocket 重连 |
| `/doctor [description]` | 运行低敏感度诊断 |
| `/help` | 帮助卡片 |

补充：卡片类交互（`/config` 表单、`/invite` 选择器、停止按钮、`/help` 卡片）**仅飞书可用**，纯文本渠道会被
能力门控拒绝（"该命令仅在飞书渠道可用。"）；代码里还有 `/account`、`/doc`、`/meeting` 等命令，行为以
`/help` 卡片和源码为准；`/resume` 无法浏览 DSH 原生历史（`supportsNativeHistory: false`），只是按 bridge
自己的会话状态做兼容续接。

### 5.2 微信命令表

仅文字消息会进入命令解析；命令必须让整条消息以 `/` 开头，大小写不敏感：

| 命令 | 作用 |
|---|---|
| `/help` | 回复纯文本命令列表 |
| `/new`、`/reset` | 清空当前会话 + 轮次计数；下一条消息新建 DSH session |
| `/stop` | 中断当前正在执行的那次运行 |
| `/status` | agent / 模型 / cwd / 会话有无 / 是否运行中 / 轮次 / 运行时长 |

不在表内的命令（含 `/cd`、`/ws`、`/config`、`/resume`、`/invite`）不再回复"未知命令"，而是**当作普通文本
交给 Agent**——和飞书一致；这样工作区的 `AGENTS.md` 可以自己定义 `/记账` 之类的口令。代价是拼错的命令也会变成 prompt。

其他行为：

- **随手记**：消息以「随手记」开头（可跟标点或「一下」）时不进 Agent，原文直接写进
  `<memo.dir>/YYYY/MMDD.md` 的日聚合文件，只回一个 `✓ HH:MM:SS`。图片、语音、链接不参与，
  仍走原来的采集/Agent 通路。开关与目录见 `profile memo`，细节见 [docs/MEMO.zh.md](docs/MEMO.zh.md)。
- **引用消息**：长按引用再发送，bridge 把被引用内容以 `<quoted_message>` 注入 prompt（用户消息与 bot 回复
  都可解析）；缓存未命中退回内联文本，再没有就标注"内容不可用"。
- **进度提示**：默认在运行开始后第 **60 秒**和第 **180 秒**各最多发一条 `⏳ 仍在执行（已 Ns）`，最多两条，
  结束不撤回（微信没有撤回接口）。**没有新工具调用就不发**——纯等模型时保持安静，typing 仍是主要过程信号。
  可在 `config.json` 的 `weixin.progress` 里改：`{ "enabled": false }` 关闭，
  `{ "delaysMs": [90000, 300000] }` 改阈值（升序、最多两条，空数组=用默认值）。
- **typing**：运行期间显示"正在输入"，4s 心跳；**结尾页脚**：`— 耗时 Xs · 工具 N 次`。
- **合并与排队**：同一对端 600ms 内的连续文本会合并成**一次**运行（和飞书一致，长文/分段口述不再触发多次回复）；
  运行中收到的消息仍各自排队、**串行**执行。`/stop`、`/help` 等命令不受合并影响，立即处理；`/new` 会丢弃尚未合并的文本。
- **出站预算**：单次运行最多 5 条出站消息（进度 + 终稿 + 错误），超出丢弃并记
  `run-outbound-budget-exhausted`；超长回复按 4000 字符分片（分片不计入该预算）。
- **轮次软提示**：见 §2.3（25 轮提示一次、50 轮起每条提示），不阻断。

### 5.3 微信客服命令表与 CLI

客服会话里的命令与微信 iLink 保持同一套语义（命令需让整条消息以 `/` 开头，大小写不敏感）；客服通路本身仍只支持文本：

| 命令 | 作用 |
|---|---|
| `/help` | 回复纯文本命令列表 |
| `/new`、`/reset` | 清空当前会话；下一条消息新建 agent session |
| `/stop` | 中断当前正在执行的那次运行 |
| `/status` | agent / 模型 / cwd / 会话有无 / 是否运行中 / 轮次 / 运行时长 |

不在表内的命令回复"未知命令…"，非文本消息（图片/文件/语音等）回复"目前只支持文本消息…"。

其他行为：

- **进度提示默认关闭**（微信客服限制单次咨询最多 5 条出站消息）。需要时把 `showProgress` 设为 `true`，
  此时第 60 秒 / 第 180 秒各最多发一条，且同样只在有新工具调用时发；单次运行总出站上限 4 条。
- **结尾页脚**：`— 耗时 Xs · 工具 N 次`。
- **分片**：单条文本按 **2048 字节**（UTF-8，不是字符）切分，优先在换行处断开；中文约 680 字/条。
- **没有 typing 指示**（微信客服接口没有这个能力），也没有引用上下文。
- **欢迎语**：用户进入会话（`enter_session`）时，若配置了 `welcomeText` 会用一次性 `welcome_code` 下发一条。
- **排队**：同一会话内串行执行，运行中收到的消息排队。

CLI 子命令（`kf`）：

| 命令 | 作用 |
|---|---|
| `kf config --profile X [旗标…]` | 创建/修改 `wecom-kf/config.json`，打印缺失项与后台要填的值 |
| `kf callback --profile X` | **只**启动回调校验服务（首次在企微后台保存回调 URL 时用） |
| `kf check --profile X` | 校验 corpid/secret 能否换到 access_token，打印接收模式 |
| `kf sync --profile X [--limit N]` | 拉一批消息并打印（排查用，能看到 `external_userid`） |
| `kf send --profile X --to <external_userid> --text "…"` | 一次性发文本（排查凭证/收件人用） |

### 5.4 默认 workspace 规则

1. profile 的 `workspaces.default` 是唯一权威：创建时传 `--workspace <path>` 则记录该目录 realpath
   （目录不存在会自动创建）；不传则自动创建 `~/.lark-channel-workspaces/<profile>/default`（0700）。
   两种方式都会写入一份起始 `AGENTS.md`（claude 后端另加 `CLAUDE.md`，内容为一行 AGENTS.md 导入），已存在则不覆盖。
2. 校验规则：必须是存在的目录，不能是文件系统根、Home 根、用户目录根、系统目录、临时目录根、
   `~/Desktop`、`~/Downloads` 这类过宽位置。
3. 运行时 cwd 解析顺序：`workspaces.json` 中该 scope 的 cwd → `workspaces.default`。
4. 飞书 `/cd` 写 `workspaces.json` 的 `chats[<scope>].cwd` 并重置会话；`/ws save|use` 维护命名目录。
   **微信没有任何命令能改 cwd**，只能改 `config.json` 的 `workspaces.default`（重启生效）或用
   `--workspace` 重建 profile。
5. 工作目录只是 agent 运行时的当前目录，**不是文件系统沙箱**；实际能写哪里由权限模式决定。
6. 两个 profile 共享同一 workspace 时：文件共享、会话不共享；并发运行可能互相覆盖文件，不建议。

### 5.5 权限模式与安全建议

| bridge 访问级别 | DSH `DSH_PERMISSION_MODE` | Claude | Codex |
|---|---|---|---|
| `full` | `danger-full-access` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `workspace-write` | `acceptEdits` | `workspace-write` |
| `read-only` | `read-only` | `plan` | `read-only` |

- 配置键是 `permissions.defaultAccess` / `permissions.maxAccess`；新建 profile 两者默认 `full`（保证本地工具、
  授权流程、文件写入完整可用）。旧版 `sandbox` 字段仍可读，保存时迁移到 `permissions`。
- 取值超出词汇表会直接报错，而不是悄悄放宽权限。

推荐的 profile 配置（这是字段片段，不要整份替换 `config.json`，只改对应 profile 的 `permissions`）：

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

安全建议：

- 微信 bot 能在你的机器上执行代码，**默认收紧到 `workspace`**，只给它需要的项目目录；纯查看用 `read-only`。
- 不要把 `workspaces.default` 指到含密钥、证书、生产配置的目录（如 `~/.ssh`、`~/.lark-channel`）。
- `full` 模式下聊天里的一句话就可能改动系统文件；微信侧没有卡片确认，唯一的人工闸门是访问控制。

微信访问控制是 **fail-closed**：

```json
{
  "weixin": {
    "accounts": [{ "id": "your-bot-id" }],
    "ownerId": "owner-ilink-user-id",
    "allowedUsers": ["friend-ilink-user-id"],
    "progress": { "enabled": true, "delaysMs": [60000, 180000] }
  }
}
```

- 首次 `weixin login` 把扫码者写成 `ownerId`（已有值不覆盖）。
- `allowedUsers` 为空 = **只有 owner** 能用；其他人的消息被静默丢弃（日志只记指纹，不记原始 id）。
- `progress` 可省略（默认开启，60s / 180s 各最多一条，无新工具调用不发）；`enabled: false` 关闭。
- 没有 `/invite`，只能手工编辑 `config.json` 后重启 bridge。
- 访问控制只管"谁能触发"，不管"能改什么"；owner 同样受权限模式约束。

### 5.6 媒体、引用与进度能力现状

| 能力 | 飞书 | 微信 iLink | 微信客服 |
|---|---|---|---|
| 入站图片 / 文件 | 支持（下载到 `media/`，路径写入 prompt） | 支持 Agent 模式（图片/语音/视频/文件按接收顺序下载，路径、原文件名、类型与逐项结果写入 `<attachments>`；运行结束清理） | **未实现**：只提取文本；非文本回复提示 |
| 出站图片 / 文件 | 支持 | **未实现**：`image`/`file` payload 抛 `ChannelUnsupportedError` | **未实现**：同样抛 `ChannelUnsupportedError` |
| 引用上下文 | 支持（拉原始消息 + 话题上下文） | 支持（本地引用缓存 + 内联兜底） | **不支持** |
| 流式输出 | 卡片流式 / markdown 流式 | 不支持（append-only） | 不支持（append-only） |
| typing | reaction `Typing` | `sendtyping`，4s 心跳 | **无此能力** |
| 撤回 / 编辑 / 卡片 | 支持 | 不支持 | 仅撤回（`recall`），不能编辑/卡片 |
| 群聊 / @ | 支持 | **不支持**（仅私聊） | **不支持**（仅一对一客服会话） |
| 单条文本上限 | 卡片长文 | 约 4000 字符 | **2048 字节**（约 680 汉字） |
| 主动欢迎语 | 否 | 否 | 支持（`enter_session` + `welcomeText`） |
| Markdown | 卡片渲染 | 降级为纯文本（去围栏、链接、标题等标记） | 降级为纯文本（同上） |

DSH 特有：`dsh --profile headless` 没有附件参数，飞书和微信下载的附件只能以**本地路径**写进 prompt，由
agent 自己用工具读取；不存在原生图片通道。微信 Agent 模式会在附件块里同时给出原文件名和类型，便于 agent
选择读取方式。

### 5.7 用工作区 + AGENTS.md 做定制（推荐）

bridge 不内置业务逻辑。所有"记账、想法、待办、项目"之类的定制，都写在 profile 的工作区里：

- `<workspace>/AGENTS.md` 是约定：触发词、处理步骤、产物路径、禁止事项。
- 每个业务可以有自己的子目录和子 `AGENTS.md`（例如 `ledger/AGENTS.md`、`ideas/AGENTS.md`），
  根文件只负责"什么话去哪个域"。
- 想直接用现成的业务规则，用 §5.8 的能力包安装，不必从零写。
- 改完**下一条消息就生效**（每次运行都是新的 agent 进程）；如果后端续接了旧会话导致没刷新，发 `/new` 开新会话。
- 会话（`/new`）会清空上下文，**文件不会**；需要跨会话记住的东西必须落盘，并在约定里让 agent 每次先读最新文件。

`profile create` 会自动写入一份起始模板，形如：

```text
<workspace>/
  AGENTS.md          # 起始约定：草稿 → 确认 → 落盘、相对路径回执
  CLAUDE.md          # 仅 claude 后端：一行 AGENTS.md 导入
```

模板要点（可自行改写）：

1. **先复述**：把要写的内容讲清楚（日期、金额、方向、标题……）。
2. **等确认**：只有用户明确回「确认 / 落盘 / 可以」才写正式文件。
3. **先草稿**：长内容或不确定时先写 `inbox/`，确认后再并入正式文件。
4. **回执用相对路径**：例如「已保存到 `ledger/2026-12.md`」，不要输出绝对路径。
5. **禁止**：未确认就写正式文件、覆盖已有记录、编造金额日期。

两个注意事项：

- **AGENTS.md 是约定，不是契约。** 它能大幅提高"按规矩来"的概率，但不能保证 agent 一定不提前落盘；
  真要硬保证，得在桥接层加确认闸门（当前未实现）。留好 `inbox/` 草稿目录，误写可以回滚。
- **输出格式**由 bridge 的系统提示兜底：微信会降级为纯文本、单条约 4000 字符；飞书可用 Markdown 和卡片。
  不要在工作区的 AGENTS.md 里再写一遍渠道差异。

各后端的约定文件名：

| agentKind | 读取的文件 | `profile create` 生成 |
|---|---|---|
| `dsh` | `AGENTS.md` | `AGENTS.md` |
| `codex` | `AGENTS.md` | `AGENTS.md` |
| `claude` | `CLAUDE.md`（Claude Code 不读 AGENTS.md） | `CLAUDE.md`（导入 `AGENTS.md`）+ `AGENTS.md` |

### 5.8 Agent 能力包（kits）

常见的业务能力不必每次从零写规则：`kits/` 里提供了一套可安装的“能力包”，每个包装的是
`AGENTS.md`（业务规则）+ `scripts/`（确定性工具）+ `data/`（正式数据）。安装后它落在工作区的
`kits/<id>/`，agent 从根 `AGENTS.md` 的路由区块发现它。

内置包默认随 profile 创建自动安装，通常不需要这条命令；下面用于局部安装、排查和升级：

```bash
# 一次装全套：记想法、记账、记待办、收集（网页/文档/图片/语音）、定时报告
lark-channel-bridge kit install kits/ideas kits/ledger kits/todos kits/collect kits/schedules --profile wx
lark-channel-bridge kit list --profile wx
lark-channel-bridge kit update kits/ideas --profile wx      # 升级代码，保留 data/
lark-channel-bridge kit uninstall ideas --profile wx
```

- **装到哪**：profile 的默认工作区（`workspaces.default`）；也可以用 `--workspace <path>` 指定。装完不需要重启 bridge。
- **只改工作区**：不写 profile 配置、不改执行模式；`AGENTS.md` 里由 `kit` 维护的区块之外一个字都不动。
- **数据安全**：`kit update` 不碰 `data/`；包有数据时 `kit uninstall` 会拒绝，除非 `--purge-data`。
- **升级会合并本地改动**：`AGENTS.md`/`README.md` 做三路合并，冲突时保留你的版本并写 `<文件>.new`；脚本改过就保留你的版本。要强制覆盖用 `kit update ... --force`。
- **卸载不会被自动装回**：`kit uninstall` 会在 `kit-lock.json` 里留标记，之后启动不会重新安装。
- **关闭自动安装**：设环境变量 `LARK_CHANNEL_NO_KITS=1`。
- **和脚本插件的关系**：`plugins/capture` 是“一条消息一个 note”的采集管道；`kits/collect` 是对话式的收集归档。
  两者同时安装没有冲突，详见 [Agent 能力包文档](docs/AGENT_KITS.zh.md)。
- **内置包**：`ideas` 记想法、`ledger` 记账、`todos` 记待办（支持自定义分类增删改查与可改名默认兜底分类）、`collect` 收集、`schedules` 综合日报/月报。
- **仍然靠规则**：确认门写在包的 `AGENTS.md` 里，桥接层的“草稿 + 确认闸门”原语尚未实现
  （属于后续待办，见 [Agent 能力包文档](docs/AGENT_KITS.zh.md) §8）。误写风险靠 `inbox/` 草稿和包的写入入口收敛。

### 5.9 定时任务

定时任务是**每条 profile 自己的**：在哪个通道创建，就回到哪个通道执行，不跨 profile、不跨通道。
用聊天说就行——"以后每天 9 点把昨天的账整理一下""每周日晚上 8 点回顾本周想法"——agent 会把它写成
cron 并调用 bridge CLI 创建；也可以直接在终端操作。

```bash
lark-channel-bridge schedule add --profile wx-alt \
  --cron "0 20 * * 0" --prompt "回顾本周的想法，整理成 notes/YYYY-MM-DD_周回顾.md" \
  --title "周回顾"
lark-channel-bridge schedule list --profile wx-alt
lark-channel-bridge schedule remove <id> --profile wx-alt
lark-channel-bridge schedule disable|enable <id> --profile wx-alt
```

- **时间**：5 段 cron（分 时 日 月 周），本机时区。`0 9 * * *` 每天 9 点；`0 20 * * 0` 每周日 20 点；
  `0 */2 * * *` 每 2 小时；`0 18 * * 1-5` 工作日 18 点。
- **一个 profile 多个任务**：最多 50 条；`list` 会显示下次运行时间和上次运行时间。
- **执行方式**：到点后**排队**进该会话现有的串行队列，复用当前会话，**不新开会话、不打断正在进行的运行**。
  如果到点时正在和用户对话，任务会等这一轮结束再跑。
- **prompt 要自包含**：到点时没有用户在旁边，不能反问、不能等确认；规则、路径、产物位置都写清楚。
- **只触发一次**：同一分钟不会重复触发，重启也不会补跑停机期间错过的任务。
- **存储**：`<profileDir>/schedules.json`（0600，可读可改，改完 20 秒内生效）与
  `<profileDir>/schedule-state.json`（上次运行时间）。
- **当前接入范围**：微信 iLink 已接入；Lark 通道的调度器尚未接入（`schedule add` 在 Lark profile 上需要
  `--scope <chatId>`，但运行侧还没接）。
- **微信推送的限制**：定时回复复用最近一次会话的 `context_token`。如果很久没和 bot 说过话，平台可能拒绝
  主动发送（日志里会有发送失败），此时产物仍应落盘——把"执行"和"送达"当成两件事。

### 5.10 人设与记忆（Persona & Memory）

默认关闭，按 profile 显式开启；开启后在工作区根目录维护 `SOUL.md`（人设）、`USER.md`（用户画像与记忆边界）
和 `MEMORY.md`（跨会话核心记忆）三份纯文本 Markdown，并在 `.persona/history/` 保留自动快照。

```bash
lark-channel-bridge profile persona wx --enable          # 开启并初始化缺失文件
lark-channel-bridge profile persona wx --show            # 查看配置与实时字数水位
lark-channel-bridge persona status --profile wx          # 查看水位与快照数
lark-channel-bridge persona rollback memory --profile wx # 回滚到上一版快照
```

- **隐私隔离**：`SOUL.md` 所有会话均注入；`USER.md` 与 `MEMORY.md` 仅在 `personal` 模式私聊注入，群聊和 `team` 模式绝不注入。
- **增量注入与自动整理**：仅在首轮会话或文件变更时注入；超过水位线（默认 80%）时由后台独立会话按规则精简并先写快照，`SOUL.md` 不静默改写。完整配置与边界见 [docs/PERSONA.zh.md](docs/PERSONA.zh.md)。

## 6. 常见问题与排错

**6.1 微信不再回复，日志出现 `-14` / `token expired`**
iLink 没有 token 刷新机制，`ret/errcode = -14` 表示 bot token 失效：循环终止，日志出现
`weixin bot token expired`、`transport-stopped`。重新登录并重启（进程不会自动退出）：

```bash
lark-channel-bridge weixin login --profile wx
lark-channel-bridge restart --profile wx     # 前台运行则重新 run --profile wx
```

**6.2 `weixin login` 报 `binded_redirect`**
bot 已绑定到扫码的微信账号，服务端不再下发新凭证。这不是登录失败：本地既有凭证仍有效，直接
`run --profile wx` 即可。只有本地凭证丢失时才需重新绑定；本仓库没有解绑命令，请在微信客户端侧按服务端提示操作。

**6.3 长任务期间没有任何消息**
正常。typing 是主要的过程信号；进度文本只在 60s / 180s 各最多一条，且没有新工具调用就不发，静默是设计
如此（微信不能流式更新卡片）。确认还活着：`/status` 看"运行中"，或看
`~/.lark-channel/profiles/<profile>/logs/`。

**6.4 `/stop` 之后又收到回复**
`/stop` 只中断**当前正在执行**的那次运行，已排队的消息仍会依次执行。清空上下文用 `/new`；停整个进程用
`lark-channel-bridge stop --profile wx`。

**6.5 两个 profile 能不能同时跑？**
能，前提是 profile 名不同且不共享渠道身份：同一微信账号不能被两个 profile 同时使用（渠道锁
`weixin:<ilink_bot_id>`）、同一飞书应用不能被两个 profile 同时连接、同一 profile 不能起两份（profile 锁）。
前台 `run` 遇到锁冲突会询问是否停掉占用者，非交互环境直接失败。

**6.6 微信客服后台报 `The request for openapi callback address failed`**
企微点「保存」会**立即**回调你的 URL 做校验；这一刻 `127.0.0.1:8787` 必须有进程在监听，否则 Caddy/nginx
返回 502，后台就报这个错。处理顺序：
1. `lark-channel-bridge kf callback --profile kf`（只起校验服务）；
2. 回后台点保存；
3. 成功后 `Ctrl-C`，再 `run`/`start` 完整 bridge。

若仍有问题，按段排查：`curl -s https://<域名>/wecom-kf/callback` 是否 502（反代没通到 8787）、
是否 401（反代里套了 `basic_auth`——企微请求不带认证，必须把该 path 放在认证之外）、Token/EncodingAESKey
是否与后台完全一致（不一致时服务端日志会记 `callback-signature-invalid`）。

**6.7 微信客服报 `errcode=95000 invalid open_kfid`**
多半是把客服**链接**里的 `kfc…` 当成了 `open_kfid`。链接 ID 和 API 的 `open_kfid` 是两个值，用
`kf/account/list` 拿真正的 `open_kfid`（形如 `wk…`）填进 `config.json`，再 `kf check`。

**6.8 微信客服提示"请输入 43 位的英文或数字"**
企微后台的 EncodingAESKey 只接受 43 位字母/数字，不接受 `-`、`_`。重新生成并确认匹配
`^[A-Za-z0-9]{43}$`（见 §4.3 第 2 步的 node 一行命令），把同一串同时写进 `config.json` 和后台。

**6.9 微信客服消息进来了但没回复 / 回复没到**
依次看：日志有没有 `owner-bound` 或 `inbound-denied`（后者说明被访问控制挡了——配置 `ownerId`/
`allowedUsers`，或临时保留 `bindFirstUserAsOwner: true`）；`kf sync --profile kf` 能否拉到消息；
消息是否 `origin=3`（客户发送；`origin=5` 是人工客服发的，不会触发 agent）；以及是否撞上"48 小时内最多
5 条"的配额（超限的发送会失败并在日志里出现 send 错误）。排查"桥"本身是否有问题，可用
`kf send --profile kf --to <external_userid> --text hi` 单独验证出站。

**6.10 怎么避免"会话混用"的误解**
记住**一个 profile 一条通路**：飞书聊的内容不会出现在微信，反之亦然；即使两个 profile 用同一 workspace，
也只是"同一批文件"，不是"同一个会话"。确认状态看各自 `/status`；切换上下文飞书用 `/new` / `/cd`，微信用 `/new`。

**6.11 DSH 相关错误**

- `MISSING_CREDENTIAL`：运行落到了 DSH 内置路由。确认 `<profileDir>/dsh/` 下两份覆盖文件都在，且
  `provider.apiKeyEnv` 指向的凭据存在。
- 找不到 `dsh`：必须在 `PATH` 上、记录在 `dsh.binaryPath`，或通过 `LARK_CHANNEL_DSH_BIN` 提供。
- `/stop` 后残留 `dsh` 进程：查日志 `stop-taskkill-failed`（`taskkill` 被权限拦截或 pid 被重新挂载）。
- 用了意料之外的模型：选中的 id 不在 `provider.models` 里，回退到了 `provider.defaultModel`。

**6.12 其他**

- `--web-ui` 报"微信渠道 profile 暂不支持控制面"：微信 profile 只能用 `run --profile` / `start --profile`。
- `run` 打印"已上线"后立刻退出：旧版本已知问题（Node 信号监听不保持事件循环），当前代码已修复；仍复现请
  确认跑的是最新构建。
- `weixin login` 卡住：确认在 TTY 中运行、网络可达 `ilinkai.weixin.qq.com`；二维码过期会自动刷新，共 3 次。
- `profile create` 报"非交互模式无法完成扫码创建应用"：飞书首次初始化需要 TTY，或改用 `--app-id`。

## 7. 已知限制与后续计划

### 7.1 微信通路

- **出站媒体未实现**：入站图片/语音/视频/文件已在 Agent 模式打通（复用 Script 下载解密，纯附件也能触发运行，
  临时文件在运行结束后清理）；出站图片/文件仍未实现。需要交付产物时，让 agent 写到工作目录并在回复里给出路径。
- **仅私聊**：群聊、@ 提及、话题线程都不支持。
- **单账号**：只使用 `weixin.accounts[0]`，多账号登录/切换未实现。
- **无控制面**：`--web-ui` supervisor 与 Web 控制台不支持微信 profile。
- **无编辑能力**：append-only，不能流式、不能撤回、不能改消息；进度只能发文本且限条数。
- **命令子集**：没有 `/cd`、`/ws`、`/config`、`/resume`、`/invite`；模型和权限只能改配置文件。
- **轮次阈值写死**：`WEIXIN_MAX_SESSION_TURNS = 50` 目前是 runner 常量，计划改为 `weixin.maxSessionTurns`。
- **协议非公开**：iLink Bot CGI 无公开 SLA/文档，`context_token` 有效期、限频、风控行为需实测；账号存在
  风控/封号的不确定性，且**没有 token 刷新**，失效只能重新扫码。

### 7.2 微信客服通路

- **仅文本**：入站图片/文件/语音/位置/小程序等都不解析，非文本消息回复"目前只支持文本消息…"；出站图片/
  文件未实现。需要交付产物时让 agent 把文件写到工作目录并给出路径。
- **仅一对一**：没有群聊、@、话题；一条客服会话一个 scope。
- **需要公网回调**：本机必须有一个企业微信能访问到的 HTTPS 地址；换域名/端口要同步改企微后台，且改配置时
  后台会重新校验 URL（那一刻 8787 必须在监听）。
- **没有 typing、没有引用上下文、不能编辑消息**（只能撤回自己发出的消息）。
- **配额严格**：单条文本 2048 字节；一次用户咨询最多 5 条出站消息，且仅在用户主动发消息后 48 小时内可发。
  因此进度消息默认关闭、单次运行出站上限 4 条；长篇回答会分多条并被截断在配额上。
- **访问控制靠渠道配置**：没有 `/invite`；`ownerId`/`allowedUsers`/`bindFirstUserAsOwner` 都在
  `wecom-kf/config.json` 里，改完要重启生效（owner 绑定结果另存于 `wecom-kf/owner.json`）。
  `bindFirstUserAsOwner` 默认 `false`，属于"有人看着的首次联调"开关，不要留在公开链接上。
- **无控制面**：`--web-ui` supervisor 与 Web 控制台不支持微信客服 profile。
- **命令子集**：没有 `/cd`、`/ws`、`/config`、`/resume`、`/invite`；模型与权限只能改配置文件。
- **凭据失效后进程不会自动退出**：corpid / Secret 配错时，回调传输会停止并把
  `transport-credentials-invalid` 写进日志，但 `run`/`start` 起的进程仍会挂着（与微信 iLink 渠道行为一致），
  此时渠道实际上已经不在收消息。判断渠道是否还活着请看日志或跑 `kf check`，不要只看进程是否存在。
- **会话状态可被人工接管影响**：若在企业微信侧把会话转给人工客服（`service_state=3`），bridge 仍会尝试
  回复；发送失败时它会先尝试把会话切回"智能助手接待"再重试一次，失败则记日志。
- **回调只做通知不做投递**：消息体一律通过 `kf/sync_msg` 拉取，回调丢失/重复都不会丢消息（游标 + msgid
  去重兜底），但极端情况下（游标落盘失败且进程崩溃）可能重复投喂同一条消息。

### 7.3 飞书通路（继承自上游 + 本 fork）

- DSH 没有原生图片输入通道；附件只以路径形式进入 prompt。
- `/resume` 无法枚举/重放 DSH 原生历史。
- DSH 冷缓存下 `dsh --version` 较慢，预检超时放宽到 20s。

### 7.4 后续计划（按代码中的 TODO 归纳）

1. 微信 iLink 出站媒体：上传与文件/图片回传（P1.4）；入站下载解密已在 Agent 模式打通。
2. 微信群聊与多账号支持。
3. supervisor / Web 控制面接纳微信（iLink / 客服）profile。
4. 把轮次软提示阈值暴露为 `weixin.*` 配置项（进度节流已支持 `weixin.progress`）。
5. 更完整的微信命令集（在文本能力下做降级菜单）。
6. 微信客服：图片/文件收发（`media_id` 上传下载）、菜单消息、欢迎语之外的事件响应语、多客服账号。
7. 微信客服回复内容的边界策略（单次咨询 5 条消息的分配、长回答摘要、超限降级）。

## 附录 A：数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-channel/config.json` | 根配置：所有 profile + `activeProfile` |
| `~/.lark-channel/active-profile` | 最近选择的 profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | 会话状态（含 DSH session id） |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | 区分 agent 的会话目录 |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | 当前/命名工作目录绑定 |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | profile 本地加密凭据 |
| `~/.lark-channel/profiles/<profile>/dsh/` | 生成的 DSH `--patch` 覆盖文件 |
| `~/.lark-channel/profiles/<profile>/media/` | 附件缓存（飞书） |
| `~/.lark-channel/profiles/<profile>/logs/` | 运行日志；守护进程日志在 `logs/daemon/` |
| `~/.lark-channel/profiles/<profile>/weixin/index.json` | 微信账号索引 |
| `~/.lark-channel/profiles/<profile>/weixin/accounts/<safeId>.json` | 微信 bot 凭证（0600，含 token） |
| `~/.lark-channel/profiles/<profile>/weixin/<safeId>.sync.json` | 长轮询游标 + 去重 message_id |
| `~/.lark-channel/profiles/<profile>/weixin/quotes.json` | 引用缓存（0600） |
| `~/.lark-channel/profiles/<profile>/weixin/turns.json` | 轮次计数（0600） |
| `~/.lark-channel/profiles/<profile>/wecom-kf/config.json` | **微信客服渠道配置**（0600，含 Secret / 回调 Token / EncodingAESKey，手工填写） |
| `~/.lark-channel/profiles/<profile>/wecom-kf/sync-<open_kfid>.json` | 客服消息游标 + msgid 去重环（0600） |
| `~/.lark-channel/profiles/<profile>/wecom-kf/owner.json` | 首条消息自动绑定的 owner（0600） |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | 该 profile 的 lark-cli 配置目录（飞书） |
| `~/.lark-channel-workspaces/<profile>/default` | 自动创建的默认工作目录（0700） |
| `~/.lark-channel/registry/processes.json` | 本机进程注册表 |
| `~/.lark-channel/registry/locks/` | profile 锁、app/渠道锁 |

## 附录 B：环境变量

| 变量 | 作用 |
|---|---|
| `LARK_CHANNEL_HOME` | 整体迁移本地状态根目录（默认 `~/.lark-channel`）；默认工作目录随之变为 `<root>-workspaces/` |
| `LARK_CHANNEL_DSH_BIN` | 指定 `dsh` 启动器路径，覆盖 `PATH` 自动发现（引导/检测都读） |
| `LARK_CHANNEL_LOG_DAYS` | 日志保留天数（默认 30） |
| `LARK_CHANNEL_CHANNEL` | **内部变量**：由微信/微信客服运行路径设置（`weixin` / `wecom-kf`），让 agent 拿到对应渠道的系统提示词；不要手工设置 |
| `LARKSUITE_CLI_CONFIG_DIR` | 注入 agent 子进程，指向当前 profile 的 lark-cli 目录（飞书通路） |
| `DSH_PERMISSION_MODE` | 注入 DSH 子进程的权限模式，由 profile `permissions` 推导 |

> 常用排查顺序：`profile list` → `status --profile X` → 聊天内 `/status` →
> `~/.lark-channel/profiles/<profile>/logs/`。
