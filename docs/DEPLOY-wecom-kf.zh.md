# 微信客服（WeCom Kefu）渠道 · 部署与升级指南

> 面向「拿到发布包 → 在另一台服务器部署」或「用 Codex 比对新旧代码并升级版本」的执行者。
> 本文自包含，不依赖仓库里其他文档。所有示例里的 corpId / open_kfid / Token / Secret 均为占位符。

- **程序版本**：`0.11.0`
- **本版变化**：微信「随手记」前缀路由（原文直接落盘、不经过模型）；工作区 `AGENTS.md` 脚手架、微信消息合并与未知命令转发、capture 1.2.0；微信客服的接口与部署方式自 0.9.0 起未变
- **密钥策略**：发布包**不含任何凭证**。渠道配置文件 `config.json` 由你单独上传（见 §4）

---

## 1. 发布包内容

```
.
├── im-agent-bridge/            源码树（含 package.json / pnpm-lock.yaml / bin / web）
├── im-agent-bridge.bundle      git bundle：完整提交历史（含升级基准与本次全部 commit）
├── DEPLOY.zh.md                本文件
├── bootstrap.sh                可选的一键安装脚本（等价命令见 §3）
└── MANIFEST.txt                包内文件校验和、commit、版本信息
```

- `im-agent-bridge/` 是一个**完整的 git 检出**（含 `.git`），并且附带**已构建好的 `dist/`**
  （由本包对应 commit 构建）。注意：`dist/` 是纯 JS，但**运行依赖仍需安装**——目标机执行
  `pnpm install --frozen-lockfile` 后即可运行（该命令的 `prepare` 钩子会顺带重新构建一次；
  若只想用现成的 `dist/`，用 `pnpm install --frozen-lockfile --ignore-scripts`）。
  改动源码后必须 `pnpm build`。
- `im-agent-bridge.bundle` 与检出里的 `.git` 是同一份历史，用于**比较与升级**（§7）：
  在目标机已有的旧 checkout 里 `git fetch <bundle>`，即可逐文件 diff / merge。

发布包**不包含**：`node_modules/`、任何 `config.json`、`secrets.enc`、`.env`、Token/Secret/AESKey。

---

## 2. 目标服务器前置条件

| 项目 | 要求 |
|---|---|
| Node.js | **>= 20.12.0**（`node -v` 确认） |
| pnpm | **10.x**（`corepack enable && corepack prepare pnpm@10.33.0 --activate`） |
| agent 后端 | 至少一个已安装并登录：`dsh` / `claude` / `codex`。用 dsh 时 `dsh --version` 必须能跑通 |
| 公网回调 | 一个**企业微信能主动访问**的 HTTPS 地址（域名 + 反代），指向本机 `127.0.0.1:8787` |
| 企业侧 | 微信客服账号（corpid + 客服 Secret）、企微后台可修改「接收消息服务器配置」 |

> 该 agent 会在服务器上执行命令，权限等同运行 bridge 的系统用户。请按这个前提做隔离与访问名单。

---

## 3. 安装（3 条命令）

```bash
cd im-agent-bridge
pnpm install --frozen-lockfile     # 安装运行依赖；prepare 钩子会自动执行一次 pnpm build
npm link                           # 可选：把 lark-channel-bridge 装到 PATH
lark-channel-bridge --version      # 应输出 0.11.0
```

> 不想在目标机重新构建（例如没有 devDependencies 的网络条件）时：
> `pnpm install --frozen-lockfile --ignore-scripts`，直接用包内已构建的 `dist/`。

不用全局安装时，把所有命令里的 `lark-channel-bridge` 换成
`node /绝对路径/im-agent-bridge/bin/lark-channel-bridge.mjs`。

`bootstrap.sh` 就是上面三步的封装（含 node/pnpm 版本检查），可选用：

```bash
bash bootstrap.sh
```

`start/stop/restart/status` 这些后台服务命令会记录 CLI 路径，因此**要装后台服务就必须先 `npm link`**
（或保证 CLI 路径长期不变）。

---

## 4. 放置 config.json（你单独上传的那个文件）

### 4.1 先注册 profile，再放渠道配置 —— 这是两个不同的 config.json

| 文件 | 作用 | 谁生成 |
|---|---|---|
| `<rootDir>/config.json` | **根配置**：profile 列表、agentKind、workspace、权限 | `profile create` 生成（§4.2 第 1 步） |
| `<rootDir>/profiles/<profile>/wecom-kf/config.json` | **渠道配置**：corpId/openKfId/secret/回调材料/名单 | **你上传的这个文件** |

`<rootDir>` 默认是 `~/.lark-channel`，可用环境变量 `LARK_CHANNEL_HOME` 改到别处（例如 `/opt/lark-channel`）。
只上传渠道 config.json 是不够的——profile 必须先在根配置里注册。

### 4.2 步骤

```bash
# 1) 注册 profile（生成根配置 + 一个空的渠道配置模板）
lark-channel-bridge profile create kf --channel wecom-kf --agent dsh \
  --workspace /path/to/workspace

# 2) 用你上传的文件覆盖模板（目录权限 700，文件权限 600）
install -d -m 700 ~/.lark-channel/profiles/kf/wecom-kf
install -m 600 /tmp/upload/config.json ~/.lark-channel/profiles/kf/wecom-kf/config.json

# 3) 校验
lark-channel-bridge kf config --profile kf     # 打印缺失项 + 后台该填的值
lark-channel-bridge kf check  --profile kf     # 用 corpId/secret 换 access_token，验证凭证
```

> `profile create` 只在**文件不存在**时写模板，不会覆盖已存在的渠道 config.json；重复执行是安全的。
> 顺序反过来（先放 config.json 再 `profile create`）也可以。

### 4.3 换服务器时**必须**检查/修改的字段

| 字段 | 新服务器上怎么填 |
|---|---|
| `corpId` / `openKfId` / `secret` | 一般照抄（同一家企业、同一个客服账号） |
| `openKfId` | 必须是 `kf/account/list` 返回的 `wk…`；**链接里的 `kfc…` 不是 open_kfid** |
| `receive.callback.host` / `port` | bridge 本机监听，默认 `127.0.0.1:8787`；与反代指向的端口保持一致 |
| `receive.callback.path` | 与企微后台 URL 的路径部分一致，默认 `/wecom-kf/callback` |
| `receive.callback.publicUrl` | **改成新服务器的域名**（仅供排错/提示；真正生效的是企微后台里填的 URL） |
| `receive.callback.token` / `encodingAesKey` | 与企微后台填写的**完全一致**，否则回调一律 403 |
| `accessMode` / `ownerId` / `allowedUsers` | 默认 `restricted`，需配置 owner/白名单；公开客服用 `public`（见 §8） |
| `baseUrl` | 默认 `https://qyapi.weixin.qq.com`，一般不用改 |

企微后台「接收消息服务器配置」也必须同步改成新域名：

```
回调URL:        https://<新域名>/wecom-kf/callback
Token:          <config.json 里的 receive.callback.token>
EncodingAESKey: <config.json 里的 receive.callback.encodingAesKey>   # 43 位字母或数字
```

> 一台客服账号同时只能被一处有效接收。**切服务器时先停旧机上的服务**，避免两边抢消息。

---

## 5. 反向代理（必须让企微能裸访问）

bridge 只监听本机 `127.0.0.1:8787`，需要一个 HTTPS 入口。Caddy 示例（放在鉴权之外）：

```caddyfile
:443 {
    # 企微服务器直接访问这个路径，不能套 basic_auth / IP 白名单，
    # 否则企微的 URL 校验请求拿不到 200，会报
    # "The request for openapi callback address failed"。
    @wecomkf path /wecom-kf/callback
    handle @wecomkf {
        reverse_proxy 127.0.0.1:8787
    }
    # 其他站点规则照旧…
}
```

nginx 等价配置：

```nginx
location = /wecom-kf/callback {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    # 不在这里做 auth_basic / allow-deny
}
```

改完 reload，然后用探针确认「公网 → 本机 8787」通：

```bash
node -e "require('http').createServer((q,r)=>r.end('probe-ok')).listen(8787,'127.0.0.1')" &
curl -s https://<新域名>/wecom-kf/callback      # 期望输出 probe-ok
```

---

## 6. 启动与验证

### 6.1 首次配置回调（顺序很重要）

企微后台点「保存」时会**立刻**请求回调 URL 做校验。若那一刻本机 8787 没有进程监听，就会失败：

```bash
lark-channel-bridge kf callback --profile kf     # 只启动回调校验服务，保持前台不退出
# → 回企微后台点保存，成功后 Ctrl-C，再执行下一步
```

### 6.2 跑起来

```bash
lark-channel-bridge run --profile kf             # 前台验证
lark-channel-bridge start --profile kf           # 确认无误后安装为后台服务（systemd/launchd/schtasks）
```

### 6.3 验收清单（逐条勾）

- [ ] `lark-channel-bridge --version` → `0.11.0`
- [ ] `kf check --profile kf` → `✓ 微信客服 API 凭证有效`
- [ ] `ss -ltn | grep 8787` → 有监听
- [ ] 公网 `curl -s https://<新域名>/wecom-kf/callback` 不再 502（返回 403/400 也说明已打到 bridge）
- [ ] 企微后台点「保存」成功（说明签名/解密/echostr 全对）
- [ ] `lark-channel-bridge status --profile kf` → 正在后台运行
- [ ] `lark-channel-bridge ps` → 出现 `channel=wecom-kf` 的条目
- [ ] 微信打开客服链接发一条消息 → 收到 AI 回复
- [ ] 日志 `<rootDir>/profiles/kf/logs/bridge-<date>.jsonl` 出现 `transport-online mode=callback`
      以及 `run started` / `run completed result=normal`

排障：日志里 `callback-signature-invalid` = Token/AESKey 与后台不一致；`inbound-denied` = 发送者不在
`ownerId`/`allowedUsers` 里；`errcode=95000` = openKfId 用了链接里的 `kfc…`。

---

## 7. 升级既有部署（Codex 比对代码用）

### 7.1 拿历史

```bash
git clone im-agent-bridge.bundle im-agent-bridge-new      # 或
git fetch /path/to/im-agent-bridge.bundle feat/wecom-kf:refs/remotes/new/wecom-kf
```

- **升级基准**：`37fa49d`（本包生成时的 `origin/main`）
- **本次全部提交**：`git log --oneline 37fa49d..feat/wecom-kf`
- **改动范围**：`git diff --stat 37fa49d..feat/wecom-kf`（40 个文件、约 +9.6k 行）

若目标服务器上已有旧 checkout，推荐流程：

```bash
git -C /srv/im-agent-bridge remote add pkg /path/to/im-agent-bridge.bundle
git -C /srv/im-agent-bridge fetch pkg feat/wecom-kf
git -C /srv/im-agent-bridge diff --stat HEAD..FETCH_HEAD     # 先看差异，别急着 merge
git -C /srv/im-agent-bridge merge --no-commit FETCH_HEAD     # 或 cherry-pick 需要的提交
pnpm install && pnpm build
lark-channel-bridge restart --profile <profile>
```

### 7.2 兼容性（升级前必读）

**不破坏既有渠道**：微信客服引入时对 `lark` / `weixin` 是**纯增量**——`profileChannelKind()` 对未声明
`channel` 的 profile 仍返回 `lark`，微信 iLink 的锁 id、注册表、启动路径与错误文案均未变；
`tests/` 全绿（1053 passed）覆盖了这两条通路的回归。

新增/变化的对外面：

| 位置 | 变化 |
|---|---|
| `channel.kind` | 新增取值 `wecom-kf`（原来只有 `lark` / `weixin`） |
| CLI | 新增命令组 `kf config / callback / check / send / sync`；新增 `profile create --channel wecom-kf` |
| 配置 | 新增渠道配置文件 `<rootDir>/profiles/<p>/wecom-kf/config.json`（**仓库外**，0600） |
| 默认值 | `bindFirstUserAsOwner` 默认 **false**（fail-closed）；开启必须显式设置 |
| 行为 | 只把客户本人消息（`origin=3`）交给 agent；人工客服回话不再触发 agent |
| 行为 | 单次运行出站上限按**线上消息条数**（2048 字节/条）计为 4 条，超长会截断并提示 |
| 提示文案 | 非飞书渠道走 supervisor 时的报错改为「非飞书渠道（微信渠道 / 微信客服）…」 |
| `.gitignore` | 新增忽略 `.lark-channel/`、`**/wecom-kf/config.json`、`secrets.enc` 等本地状态 |
| `package.json` | 版本 `0.7.1` → `0.9.1`（微信客服引入时） |

**升级不需要动的东西**：既有 profile 的根配置、`sessions.json`、workspaces、lark-cli 目录、
已有微信 iLink 凭证，都不需要迁移。

### 7.3 升级步骤

```bash
# 1) 备份（配置在仓库外，别只备份代码）
cp -a ~/.lark-channel/config.json{,.bak}
cp -a ~/.lark-channel/profiles/<profile>/wecom-kf/config.json{,.bak}   # 若已存在

# 2) 取新代码（§7.1）→ 安装 + 构建
pnpm install --frozen-lockfile && pnpm build

# 3) 重启（run 前台的话 Ctrl-C 后重新 run）
lark-channel-bridge restart --profile <profile>
lark-channel-bridge status  --profile <profile>
```

### 7.4 回滚

```bash
git -C /srv/im-agent-bridge checkout <旧 commit 或 tag>
pnpm install --frozen-lockfile && pnpm build
lark-channel-bridge restart --profile <profile>
# 需要时还原 config.json 备份
```

---

## 8. 渠道配置字段完整参考

```jsonc
{
  "corpId": "ww0123456789abcdef",          // 企业ID（我的企业 → 企业信息）
  "openKfId": "wk0123456789abcdefghijklmnopqrst",  // 客服账号ID（kf/account/list 的返回值，不是 kfc 链接ID）
  "secret": "<微信客服 Secret>",            // 应用管理 → 微信客服 → API
  "baseUrl": "https://qyapi.weixin.qq.com", // 可选，默认即此

  "receive": {
    "mode": "callback",                     // callback（推荐）/ poll / both
    "callback": {
      "host": "127.0.0.1",                  // bridge 本机监听
      "port": 8787,
      "path": "/wecom-kf/callback",
      "publicUrl": "https://<域名>/wecom-kf/callback",  // 仅供提示/排错
      "token": "<回调 Token>",               // 必须与企微后台一致
      "encodingAesKey": "<43 位 EncodingAESKey>"       // 必须与企微后台一致，且只能是字母/数字
    },
    "pollIntervalMs": 3000                  // poll/both 模式的轮询间隔，≥1000
  },

  "accessMode": "restricted",             // public = 所有人可聊天，无需配对；默认 restricted
  "ownerId": "<owner 的 external_userid>",  // restricted 模式下，owner 和白名单用户可对话
  "allowedUsers": [],                      // 或给白名单
  "bindFirstUserAsOwner": false,           // 默认 false；仅"有人看着的首次联调"临时设 true
  "welcomeText": "你好，我是 AI 助手，直接发送消息即可对话（发送 /help 查看命令）。",
  "showProgress": false                    // 进度消息会占用 5 条配额，默认关
}
```

查询自己的 `external_userid`：先给客服发一条消息，再执行
`lark-channel-bridge kf sync --profile kf`，输出里每行都有 `external_userid=`。

面向所有客户提供服务时，启用公开聊天，无需逐人查 ID 或授权：

```bash
lark-channel-bridge kf config --profile kf --access-mode public
lark-channel-bridge restart --profile kf
```

此设置持久保存，重启后仍然有效。公开模式下即使保留 `ownerId` / `allowedUsers`，
其他用户也能聊天，但不会成为 owner；`bindFirstUserAsOwner` 不会绑定访客。
AI 的执行权限仍取决于 profile 的 `permissions`，公开客服建议使用只读权限和专用工作目录。
切回限制访问时执行 `kf config --profile kf --access-mode restricted` 并重启，
恢复原有 owner/白名单。此前被拦截的消息不会自动补答，用户需重新发送。

---

## 9. 命令参考

```bash
# CLI
lark-channel-bridge profile create kf --channel wecom-kf --agent dsh   # 建 profile
lark-channel-bridge kf config  --profile kf [旗标…]                    # 查看/修改渠道配置（会生成缺失的回调凭证）
lark-channel-bridge kf callback --profile kf                           # 只跑回调校验服务
lark-channel-bridge kf check   --profile kf                            # 校验 API 凭证
lark-channel-bridge kf sync    --profile kf                            # 拉一批消息（排错、查 external_userid）
lark-channel-bridge kf send    --profile kf --to <external_userid> --text "hi"   # 单独验证出站
lark-channel-bridge run|start|stop|restart|status|unregister --profile kf

# 客服会话内的聊天命令（与微信 iLink 一致）
/help  /new  /reset  /stop  /status
```

常用 `kf config` 旗标：`--corp-id --open-kf-id --secret --mode --callback-host --callback-port
--callback-path --callback-public-url --callback-token --encoding-aes-key --owner-id --allow-user --access-mode
--bind-first-user --welcome-text --show-progress --reset`。

---

## 10. 已知边界（本版本）

- 仅文本：图片/文件/语音/位置等不解析；出站也只有文本。
- 仅一对一客服会话：无群聊、无 @、无引用上下文、无 typing、不能编辑消息（仅可撤回自身消息）。
- 单条文本 ≤ 2048 **字节**（约 680 汉字），按字节自动分片；一次用户咨询最多 5 条出站消息，
  本版本单次运行上限 4 条，超长截断并提示。
- 需要公网回调；改域名/端口必须同步改企微后台，且后台校验时本机 8787 必须在监听。
- `--web-ui` 控制面不支持微信渠道 profile。
- 凭证配错时 transport 会停止并把 `transport-credentials-invalid` 写进日志，但**进程不会自动退出**；
  判断渠道是否活着请看日志或跑 `kf check`，不要只看 pid。

---

## 11. 安全清单

- [ ] 发布包不含任何凭证（可用 `grep -r "corpsecret\|encodingAesKey" im-agent-bridge/` 复核，只应出现在代码与测试占位符里）
- [ ] `~/.lark-channel`（或 `$LARK_CHANNEL_HOME`）权限 `700`；`wecom-kf/config.json` 权限 `600`
- [ ] 已选择访问模式：`restricted` 配置 owner/白名单，或 `public` 允许所有客户；`bindFirstUserAsOwner` 为 `false`
- [ ] 回调路径**没有**套 basic_auth / IP 白名单
- [ ] 服务以专用系统用户运行，权限范围与业务相符（该 agent 会在本机执行命令）
- [ ] 备份 `config.json` 到受控位置（含 Secret 与回调 AESKey）

## 12. 收到消息的即时确认

所有微信客服 profile 默认启用，无需配置。每位客户首次发送普通文本，或距离上次沟通
**超过 24 小时**后再次发消息时，会在 AI 开始处理前收到一条中英双语提示：

> 收到，正在为你准备回复，请稍等……
>
> Message received. I’m preparing a reply. Please wait…

随后正常发送正式回答。窗口按最近沟通时间滚动计算，持续聊天不会每天重复提示；
客户消息及 bridge 成功发送的回复都会更新沟通时间。命令和不支持的消息已有即时回复，
不额外发送确认提示。进入客服的欢迎事件独立处理，不占用此窗口；未授权用户不发送提示。

时间记录按 profile、客服账号、客户隔离，保存在 `wecom-kf/activity-<客服账号>.json`，
使用客户 ID 的哈希及时间戳，不保存消息正文；重启或 `/new`、`/reset` 不清除此记录。
确认提示计入单次运行最多 4 条出站消息的额度，长回答可能因此少一个分片。
此功能仅适用于微信客服，不影响微信 iLink、Lark 等其他渠道。
