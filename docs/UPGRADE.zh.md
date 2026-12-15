# 升级与发布包说明

> 面向部署者：bridge 的代码、profile 状态、每个 profile 的进程分别放在哪里，怎么整体升级、
> 怎么回滚、怎么做发布包。文中路径均为示例。

## 1 代码只有一份，profile 不是"复制一份 bridge"

```text
/opt/im-agent-bridge/current/        # 代码（一份）
  dist/cli.js                        #   实际执行入口
  node_modules/                      #   运行依赖

~/.lark-channel/                     # 状态根（一份，LARK_CHANNEL_HOME）
  config.json                        #   所有 profile 的定义
  profiles/<profile>/                #   每个 profile 自己的状态
    sessions.json  workspaces.json  schedules.json  schedule-state.json
    weixin/  wecom-kf/  logs/  script-jobs/  capture-state/
  plugins/<id>/                      #   已安装插件（所有 profile 共享）
  plugin-settings/<id>.json
```

- **一个 profile = 一段配置 + 一个状态目录 + 一个进程/服务单元**，不复制代码。
- 同一台机器上所有 profile 跑的是**同一份 `dist/cli.js`**，共享 `~/.lark-channel/config.json`。
- 服务单元（systemd/launchd/schtasks）里记录的是**绝对路径**：
  `ExecStart="<node>" "<...>/dist/cli.js" run --profile <name>`，以及 `LARK_CHANNEL_HOME`。
- 因此"分渠道更新"只能是**分渠道重启**：代码换掉后，没重启的进程仍在内存里跑旧代码，
  重启一个更新一个。**不能长期让两个 profile 跑不同版本**（磁盘上只有一份代码；共享的状态/
  配置格式也不保证跨版本兼容）。

## 2 升级流程 A：源码 checkout（当前开发机的方式）

```bash
cd /path/to/im-agent-bridge
git fetch --tags && git checkout v0.11.0     # 或 git pull
pnpm install --frozen-lockfile
pnpm build

# 逐个 profile 重启；`start` 会重写服务单元并停掉旧实例
lark-channel-bridge start --profile feishu
lark-channel-bridge start --profile wx
lark-channel-bridge start --profile wx-alt
```

要点：

- **用 `start`，不要用 `restart`**：`start` 会调用 `install()` 重写 `ExecStart`；`restart` 只重启
  现有单元，路径变了也不会更新。
- `start` 检测到旧实例在跑会先停掉再起（滚动升级：一次一个 profile，互不影响）。
- 升级前备份 `~/.lark-channel/config.json`；启动时的 schema 迁移可能改写它。
- 改 Node 版本后也要重新 `start`：`ExecStart` 里的 node 绝对路径是安装时记录的。

## 3 升级流程 B：发布包 + 版本目录 + current 符号链接（推荐给用户）

```text
/opt/im-agent-bridge/
  0.10.0/                 # 旧版本，保留用于回滚
  0.11.0/                 # 新版本：源码 + dist + lockfile
  current -> 0.11.0       # 服务单元指向 current
```

首次部署时**从 `current` 路径执行 start**，这样单元里记录的是符号链接路径：

```bash
node /opt/im-agent-bridge/current/dist/cli.js start --profile wx
```

`process.argv[1]` 保留符号链接本身（Node 不解析 realpath），所以之后升级只需要换链接：

```bash
cd /opt/im-agent-bridge
tar xf im-agent-bridge-0.11.0.tar.gz            # 解出 0.11.0/
cd 0.11.0 && pnpm install --frozen-lockfile --ignore-scripts   # 直接用包内 dist
cd .. && ln -sfn 0.11.0 current.tmp && mv -T current.tmp current

# 逐个重启（单元路径不变，用 restart 即可）
lark-channel-bridge restart --profile feishu
lark-channel-bridge restart --profile wx
lark-channel-bridge restart --profile wx-alt
```

回滚：

```bash
ln -sfn 0.10.0 current.tmp && mv -T current.tmp current
lark-channel-bridge restart --profile wx-alt   # ...
```

要点：

- 发布包要带 **`dist/`** 和 `pnpm-lock.yaml`。目标机可以只装运行依赖
  （`--ignore-scripts`），不必现场 `pnpm build`。
- **不要覆盖旧版本目录**：保留上一版，回滚就是换链接。
- 状态全在 `~/.lark-channel`，升级/回滚都不动它；仍建议升级前备份 `config.json`。
- 若单元里记录的是具体版本路径（首次没走 `current`），升级后用 `start` 重写一次单元。
- `npm link` 只影响用户在 shell 里敲 `lark-channel-bridge`；服务单元不依赖它。

## 4 能不能让不同 profile 跑不同版本？

技术上可以：两份 checkout、两个不同的 `LARK_CHANNEL_HOME`，各起各的 profile。
但这等于两套独立部署，状态不共享，不推荐。**共享同一个根目录、混用版本**会踩：

- 启动时的配置 schema 迁移按"当前代码"解释，旧代码可能读不懂新字段，来回迁移会改配置；
- `sessions.json` / `schedules.json` 等状态格式只保证向后兼容，不保证向前；
- 同一个飞书应用 / 微信账号 / `open_kfid` 有渠道锁，本来也不能被两个 profile 同时连接。

结论：**一次升级，所有 profile 一起升**；用滚动重启把不可用窗口压到每个 profile 几秒。

## 5 插件与工作区

- capture 等插件装在 `~/.lark-channel/plugins/<id>/`，**独立于 bridge 版本**升级：
  `plugin update <dir>` + 重装 venv，再重启使用它的 profile。
- 工作区（`workspaces.default` 指向的目录）和 `AGENTS.md` 完全在代码之外，升级不会碰。
- **能力包（kits）**装在 `<workspace>/kits/<id>/`，代码随 bridge 一起发布。升级 bridge 不会自动改已装的能力包；
  需要时显式升级（文档做三路合并，`data/` 不动）：

  ```bash
  lark-channel-bridge kit update kits/ideas --profile <p>   # 逐个包
  lark-channel-bridge profile init-workspace <p>            # 只补齐缺的包和 AGENTS.md
  ```

  新建 profile 或首次启动未初始化的工作区时，bridge 会自动安装内置包。
- `profile export` 只导出配置（可含密钥），不是代码备份；迁移机器时先装同版本代码，再导入配置。

## 6 升级检查清单

1. 备份 `~/.lark-channel/config.json`（以及需要时的 `profiles/<p>/`）。
2. 目标版本已 `pnpm install`，`node dist/cli.js --version` 正常。
3. 记录当前哪些 profile 在跑：`lark-channel-bridge profile list`。
4. 逐个 `start`（源码）或 `restart`（current 链接）后，确认：
   - `profile list` 里 agent/通道正确、pid 更新；
   - `schedule list --profile <p>` 仍能看到任务；
   - 发一条消息能正常回复。
5. 保留上一版本目录/commit，出问题按第 3 节回滚。
