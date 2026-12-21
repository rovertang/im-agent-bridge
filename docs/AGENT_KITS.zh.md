# Agent 能力包（kits）

> 本文说明 `kits/` 这条扩展路线：它解决什么问题、和脚本插件有什么区别、怎么安装、怎么自己写一个。
> 相关文档：[脚本模式与插件](SCRIPT_PLUGINS.zh.md)。

## 0 结论速览

1. **能力包 = 工作区里的“业务模块”，不是桥接层的插件。** 一套 `AGENTS.md`（规则）+ `scripts/`（确定性 CLI）+ `data/`（数据），安装到 `<workspace>/kits/<id>/`。
2. **它解决“Agent 模式下每次都从零写规则”的问题。** 记账、想法、待办、收集、定时报告这些业务不是随便写写就可靠的，规则、字段、确认门、幂等和去重都需要打磨；把它们做成可安装的包，用户装上就能用。
3. **它和脚本插件不冲突。** 脚本插件处理“一条消息 → 一个结果”的确定性场景（例如采集），能力包处理“多轮对话 → 确认后落盘”的业务场景（例如收集、记账）。两者可以同时装。
4. **桥接层只做三件事**：把包复制进工作区、维护 `AGENTS.md` 里的路由区块、在 agent 运行时注入 `LARK_CHANNEL_WORKSPACE`。它不解析业务、不执行包里的脚本。
5. **“确认后才落盘”仍然靠规则 + 工具两层**：规则在 `AGENTS.md`，写入口是脚本（脚本不接受未确认的内容）。桥接层的确认闸门还没实现，见 §6。

## 1 为什么要这条路线

在 Agent 模式下，bridge 本身是“传话筒”：消息进来，agent 在自己的工作区里读 `AGENTS.md`、调工具、写文件。这带来了极大的灵活性，也带来一个现实问题：**每个新部署都要从零把这些规则再写一遍**。

这套规则并不简单。以记账为例，至少要处理：简单/标准两种模式、日期缺省策略、内部转账的两条变化、期初余额不能重复加、修正要新记录而不是改旧记录、重新初始化要先备份。写在聊天提示里能跑，但换个工作区、换个人部署就会退化。

能力包把这些沉淀成可以复用的文件：

```text
<workspace>/
├── AGENTS.md                  # 根约定 + 桥接层维护的「已安装能力」区块
└── kits/
    ├── kit-lock.json          # 装了什么、什么版本、什么时候装的
    ├── ideas/
    │   ├── kit.json
    │   ├── AGENTS.md          # 业务规则（agent 读它）
    │   ├── README.md          # 人读的用法
    │   ├── scripts/ideas.py   # 确定性工具
    │   ├── tests/
    │   └── data/              # 正式数据
    └── ledger/ ...
```

好处是直接的：**数据在用户自己的工作区里**（Markdown/SQLite，看得见、能备份、能迁移），规则是纯文本（能改、能 review），工具是标准库脚本（不装依赖、不联网也能跑）。

## 2 能力包与脚本插件的分工

| | `plugins/`（脚本插件） | `kits/`（能力包） |
| --- | --- | --- |
| 执行者 | bridge 进程按消息调起外部程序 | agent 在对话里按规则调用 |
| 输入 | 一条消息的 JSON（文本 + 附件） | agent 自己构造的命令参数与标准输入 |
| 输出 | 一条回复文本 | 工具输出 + 落盘文件 + agent 的回复 |
| 有没有对话 | 没有：一条消息一次处理 | 有：多轮澄清、改稿、确认 |
| 能否“先草稿后确认” | 不能 | 能（规则 + 数据目录） |
| 安装位置 | `<root>/plugins/<id>` | `<workspace>/kits/<id>` |
| 失败影响 | 该条消息失败，可重试 | 单条工具调用失败，对话继续 |
| 典型例子 | 采集链接、保存 note/clip | 记账、想法、待办、收集、定时报告 |

一个具体例子说明它们为什么并存：用户发来一个链接，脚本模式的 `capture` 插件会立刻把它存成 note（快、确定、不调模型）；而在对话里说“帮我收集这篇，重点看它的成本部分”，走的是 `collect` 能力包——agent 要先抓正文、读内容、写概览，再等用户确认后归档。两件事都叫“收集/采集”，但一个是管道，一个是对话。

## 3 安装与管理

**默认不需要安装。** bridge 发布包里带着 `kits/`，新建 profile 时会自动把内置能力包装进它的工作区；第一次启动一个还没初始化过的工作区（没有 `AGENTS.md`）时也会自动补上。用户装上 bridge 就能在聊天里直接说“记账”“记个待办”，不用先学一条命令。

自动安装的边界：

- 只装**缺的**包，已装的不覆盖；
- 用户用 `kit uninstall` 卸掉的包**不会**被自动装回来（卸载会在 `kit-lock.json` 里留标记）；
- 已经初始化过的工作区（有 `AGENTS.md`）不会被自动改动，升级请显式 `kit update`；
- 需要全局关闭时设 `LARK_CHANNEL_NO_KITS=1`。

手动管理（排查、局部安装、升级）：

```bash
# 一次装全套（也可以只装其中几个）
lark-channel-bridge kit install kits/ideas kits/ledger kits/todos kits/collect kits/schedules --profile wx

# 查看、升级、卸载
lark-channel-bridge kit list --profile wx
lark-channel-bridge kit update kits/ideas --profile wx        # 合并本地改动，保留 data/
lark-channel-bridge kit update kits/ideas --profile wx --force # 放弃本地改动，直接换新
lark-channel-bridge kit uninstall ideas --profile wx          # data/ 非空时拒绝
lark-channel-bridge kit uninstall ideas --profile wx --purge-data
lark-channel-bridge kit sync --profile wx                     # 修复 AGENTS.md 里的区块
```

- **目标工作区**：默认用 profile 的 `workspaces.default`；没有默认工作区时用 `--workspace <path>` 指定。`--profile` 缺省时按“活动 profile → 唯一 profile”推断，仍推断不出就报错。
- **只改工作区**：`kit` 命令不写 profile 配置、不改执行模式、不动脚本插件。装完不需要重启 bridge —— 下一次 agent 运行就会读到新的 `AGENTS.md`。
- **幂等**：重复安装会被拒绝；`--force` 等价于 `kit update`。`AGENTS.md` 里只有标记区块会被改写，用户的其它文字逐字保留。
- **升级会合并你的改动**：`kit update` 对 `AGENTS.md` / `README.md` 做三路合并（基准是安装时的原版副本，放在 `kits/.baseline/<id>/`）。两边改到同一行的才报冲突：你的文件原样保留，合并结果写进 `<文件>.new` 并带 `<<<<<<< 本地修改` 标记。脚本等非文档文件改过就保留你的版本，新版本写进 `<文件>.new`。
- **数据边界**：`kit update` 不碰 `data/`；`kit uninstall` 默认拒绝删除已有数据。
- **依赖提示**：`kit list` 会标出“缺少依赖”——例如只装了 `schedules` 没装 `ideas`/`ledger`/`todos`/`collect` 时，报告里对应章节会写“能力包未安装，已跳过”。

安装后在聊天里直接说业务话就行：

> 用户：记一下，午饭 35，打车 12
> agent：（读 `kits/ledger/AGENTS.md`）12-14：午饭 -35、打车 -12，合计 -47。确认入账吗？
> 用户：确认
> agent：已入账，`kits/ledger/data/ledger.md` 已更新。

## 4 现有能力包

| 包 | 中文 | 做什么 | 数据 | 依赖 |
| --- | --- | --- | --- | --- |
| `ideas` | 记想法 | 第一人称整理，确认后按年存 Markdown；同秒同名不覆盖 | `kits/ideas/data/YYYY/*.md` | Python 3.10+ |
| `ledger` | 记账 | 简单/标准两种模式，SQLite 为唯一数据源，导出 CSV/Markdown | `kits/ledger/data/ledger.db` | Python 3.10+ |
| `todos` | 记待办 | 增删改、完成、取消、改期、自定义分类增删改查（含可改名默认兜底分类）；提醒用 bridge 定时任务 | `kits/todos/data/todos.db` | Python 3.10+，bridge 运行中 |
| `collect` | 收集 | 文字、网页、文档、图片、视频、语音归档，带去重索引和暂存批次；语音只归档不转写 | `kits/collect/data/` | Python 3.10+；抓网页需要 `plugins/capture`（wxlink） |
| `schedules` | 定时报告 | 按周期读取其它包的数据，成稿、落盘、回传微信 | `kits/schedules/data/` | Python 3.10+，其它包可选 |

依赖关系是**运行期**的：`schedules` 只调用各包 README 里声明的公开命令，包没装就标“未安装，已跳过”，不会让整份报告失败。

## 5 写一个能力包

见 [`kits/README.md`](../kits/README.md)（规范与最小目录）。三条硬要求：

1. **一个包一个专题**，跨包只走公开命令，不 import 内部函数。
2. **只用标准库**；第三方能力降级为可选依赖并在 README 写清楚。
3. **路径不依赖 shell 的当前目录**：脚本用 `Path(__file__)` 定位自己，数据默认 `<kit>/data`，只在生成回执时用 `LARK_CHANNEL_WORKSPACE` 算工作区相对路径。

脚本公共头部：

```python
MODULE_ROOT = Path(__file__).resolve().parents[1]
WORKSPACE_ROOT = Path(os.environ.get("LARK_CHANNEL_WORKSPACE") or MODULE_ROOT.parent.parent)
DATA_ROOT = MODULE_ROOT / "data"
```

测试用标准库 `unittest`，在包目录里跑：

```bash
cd kits/ideas && python3 -m unittest discover -s tests -t .
```

仓库的 `pnpm test` 会顺带跑所有能力包的 Python 测试（没有 `python3` 时跳过）。

## 6 桥接层注入的环境

agent 运行时 bridge 注入：

| 变量 | 含义 |
| --- | --- |
| `LARK_CHANNEL_PROFILE` | 当前 profile |
| `LARK_CHANNEL_SCOPE` | 当前会话作用域 |
| `LARK_CHANNEL_NODE` / `LARK_CHANNEL_CLI` | 用来调用 bridge 自己的 CLI（主要给定时任务用） |
| `LARK_CHANNEL_WORKSPACE` | **本次运行实际的工作目录**（可能因 `/cd` 与默认工作区不同） |

`LARK_CHANNEL_WORKSPACE` 由 `src/bot/run-flow.ts` 在提交运行前注入，三条通路共用。

## 7 从已有工作区迁移

如果之前在别的工作区（例如 `wx-alt/`）已经积累了数据，迁移方式是把各包的 `data/` 直接拷进安装后的目录：

```bash
node dist/cli.js kit install kits/ledger --profile wx
cp -a /path/to/old/ledger/data/. <workspace>/kits/ledger/data/
python3 <workspace>/kits/ledger/scripts/ledger.py verify   # 或该包 README 里的校验命令
```

- 代码和规则用新包，数据沿用旧目录；`verify` 通过后再继续用。
- `todos` 的提醒绑定的是旧 profile 的 Bridge 任务 ID，迁移后要核对：已完成/取消的待办不应再触发，必要时重新登记提醒。
- `collect` 的去重索引 `.attachment-archives.sqlite3` 一并拷过去，避免重复归档。
- 迁移前先停掉向同一份数据写入的进程，避免 SQLite 并发写。

## 8 已知边界（需要用户确认的取舍）

已知边界如下，其中第 1 条是这次移植最需要你拍板的：

0. **后续待办（暂不实现，已确认按此顺序）。** 桥接层的“草稿 + 确认闸门”原语（draft / confirm / commit）能把手里的“未确认不落盘”从规则变成代码强制，但涉及运行时会话状态与三个通道，风险较大，先记为待办。当前按第 1 条的方式工作。
1. **确认闸门仍是规则级，不是代码级。** agent 有可能在用户没说“确认”时提前落盘。要根治，需要在桥接层实现“草稿 + 确认闸门”原语（draft/commit，commit 只接受桥接层写入的 `confirmed` 状态）。当前包里靠两层缓解：规则写死“未确认不写”，工具只提供写入口、不做“是否已确认”的判断。
2. **`kit update` 的合并是行级三路合并。** 情况简单（改不同段落）时很可靠；两边改同一行会留冲突标记，需要手工处理。`kit update --force` 放弃本地改动。
3. **能力包只对“安装它的那个工作区”生效。** 用户 `/cd` 到别的工作区后，看不到这些包和区块。
4. **`todos` 的提醒依赖 bridge 定时任务**：profile 最多 50 条任务；bridge 停机期间错过的分钟不补跑；会话忙时排队；微信主动发送可能失败。这些限制来自 bridge，不是包本身。
