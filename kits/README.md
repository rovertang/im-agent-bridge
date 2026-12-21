# Agent Kits（能力包）

`kits/` 放的是 **Agent 模式的能力包**：一套给 agent 用的业务规则（`AGENTS.md`）、一组确定性 CLI 工具（`scripts/`）和它们自己的数据目录（`data/`）。

它和 `plugins/`（脚本模式插件）是两件事：

| | `plugins/` 脚本插件 | `kits/` 能力包 |
| --- | --- | --- |
| 谁执行 | Bridge 进程按消息调用 | agent 在对话里按 `AGENTS.md` 规则调用 |
| 有没有对话 | 没有，一条消息一条回复 | 有，多轮澄清、确认后落盘 |
| 落点 | `<root>/plugins/<id>` | `<workspace>/kits/<id>` |
| 失败影响 | 该条消息失败 | 单条工具调用失败，对话继续 |

两者可以共存：`plugins/capture` 负责脚本模式的“一条消息一个 note”，`kits/collect` 负责对话式的收集归档。安装一个不影响另一个。

## 现有能力包

| 包 | 用途 | 依赖 |
| --- | --- | --- |
| `ideas` | 记想法：第一人称整理、确认后存 Markdown | Python 3.10+ |
| `ledger` | 记账：简单/标准两种模式，SQLite + CSV/Markdown 导出 | Python 3.10+ |
| `todos` | 记待办：SQLite、自定义分类增删改查、提醒走 Bridge 定时任务 | Python 3.10+，Bridge 正在运行 |
| `collect` | 收集：文字、网页、文档、图片、视频、语音（语音只归档不转写） | Python 3.10+；抓网页需要 `plugins/capture`（wxlink） |
| `schedules` | 综合定时任务：日报/月报按模块读取、成稿、回传 | Python 3.10+；读取的能力包可以缺省，缺的章节标“未安装，已跳过” |

## 安装

随 bridge 一起发布的内置包**默认自动安装**：新建 profile、或第一次启动还没初始化的工作区时，会把缺的包装进工作区。下面这些命令用于排查、局部安装、升级和卸载。

```bash
# 手动安装到某个 profile 的默认工作区（可以一次装多个）
node dist/cli.js kit install kits/ideas kits/ledger kits/todos kits/collect kits/schedules --profile wx
node dist/cli.js kit list --profile wx

# 代码升级：文档做三路合并，data/ 保留
node dist/cli.js kit update kits/ideas --profile wx
```

安装后的布局：

```text
<workspace>/
├── AGENTS.md              # 根约定；kit install 会在末尾维护一个「已安装能力」区块
└── kits/
    ├── kit-lock.json      # 装了哪些包、版本、安装时间
    ├── ideas/
    │   ├── kit.json
    │   ├── AGENTS.md      # 业务规则，agent 路由到本包时先读它
    │   ├── README.md      # 给人看的用法
    │   ├── scripts/ideas.py
    │   ├── tests/
    │   └── data/          # 正式数据，kit update 不碰
    └── ledger/
        └── ...
```

`kit install` 只做三件事：把包复制进 `<workspace>/kits/<id>`、在根 `AGENTS.md` 里维护受标记保护的「已安装能力」区块、写 `kit-lock.json`。它不改 Bridge 配置，也不改 profile 的执行模式：能力包本身就是 Agent 模式的一部分。

Agent 起来后看到的是工作区里的文件，所以 `AGENTS.md` 里的命令一律写成 **工作区相对路径**：

```bash
python3 kits/ideas/scripts/ideas.py save --title 标题   # 标准输入传正文
python3 kits/ledger/scripts/ledger.py mode
```

## 写一个能力包

最小目录：

```text
<id>/
├── kit.json
├── AGENTS.md      # 必填：业务规则、确认门、数据边界
├── README.md      # 必填：给人看的用法
└── scripts/       # 可选：确定性工具
```

`kit.json`：

```json
{
  "id": "ideas",
  "name": "记想法",
  "version": "1.0.0",
  "protocolVersion": 1,
  "kind": "agent-kit",
  "description": "整理想法并保存为 Markdown",
  "entry": "scripts/ideas.py",
  "requires": { "python": "3.10" },
  "provides": ["ideas.records"],
  "dependsOn": []
}
```

约定：

1. **一个包一个专题**，不要按“代码/数据/文档”分层。跨包只走 `README.md` 里声明的公开命令，不 import 别的包的内部函数。
2. **只用 Python 标准库**。需要第三方库时，把能力降级成可选依赖并在 README 写清楚（`collect` 抓网页就是这种）。
3. **路径不依赖当前 shell**：脚本用 `Path(__file__)` 定位模块，数据根目录默认 `MODULE_ROOT / "data"`，只在生成回执时用 `LARK_CHANNEL_WORKSPACE` 换算工作区相对路径。
4. **正式的写操作必须有确认门**：agent 负责理解与复述，脚本负责“确认后才落盘”。脚本不接受“未确认”的写请求。
5. **不覆盖、不删除历史记录**，修订用新记录并注明。

> 升级时会怎么处理你改过的文件：`AGENTS.md`、`README.md` 这类文档做行级三路合并（基准是安装时的原版副本，存在 `kits/.baseline/<id>/`）；合并冲突时保留你的文件并把结果写进 `<文件>.new`；脚本等非文档文件只要改过就保留你的版本，新版本写进 `<文件>.new`；`data/` 从不参与升级。
6. **测试放在 `tests/`，用标准库 `unittest`**：

```bash
cd kits/ideas && python3 -m unittest discover -s tests -t .
```

`tests/__init__.py` 留空但必须存在，`unittest discover -t .` 才能把 `tests` 当成包导入。

脚本里的公共头部：

```python
MODULE_ROOT = Path(__file__).resolve().parents[1]
WORKSPACE_ROOT = Path(os.environ.get("LARK_CHANNEL_WORKSPACE") or MODULE_ROOT.parent.parent)
DATA_ROOT = MODULE_ROOT / "data"
```

Bridge 在 agent 运行时把 `LARK_CHANNEL_WORKSPACE` 设成实际的运行目录（见 `src/bot/run-flow.ts`）。没有它时回退到“包位于 `<workspace>/kits/<id>`”的推断，所以在仓库里直接跑脚本也能工作。

## 与定时任务

`todos` 的提醒和 `schedules` 的综合报告都通过 Bridge CLI 注册定时任务，环境变量 `LARK_CHANNEL_NODE` / `LARK_CHANNEL_CLI` / `LARK_CHANNEL_PROFILE` 由 Bridge 在 agent 运行时注入。因此在能力包里**只能**用这套 CLI，不要自建 cron/systemd。

## 卸载

```bash
node dist/cli.js kit uninstall ideas --profile wx                 # data/ 非空时拒绝
node dist/cli.js kit uninstall ideas --profile wx --purge-data    # 连数据一起删，需显式确认
```
