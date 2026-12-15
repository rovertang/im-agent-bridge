# Git 提交与推送规则

本文件是本仓库的强制规则。门禁分两层：

| 层 | 实现 | 触发点 |
| --- | --- | --- |
| 本地 | `git-guard/git_guard.py`（Gitleaks + 人工复核） | `git commit`、`git push` 三个钩子 |
| CI | `tools/git-guard/check.mjs`（零依赖 Node 脚本） | GitHub Actions 的 `git-guard` job |

> 一句话：**任何提交、推送之前，先通过隐私、权限、密钥、敏感信息检查。**

---

## 1 适用范围

| 场景 | 检查 | 是否阻断 |
| --- | --- | --- |
| `git commit` | 暂存区内容、文件名、权限位、提交身份 | 有命中即阻断 |
| `git commit` | 提交信息（防止把密钥、内网地址粘进 message） | 有命中即阻断 |
| `git push` | 推送目标白名单、SSH 私钥权限、待推送历史（Gitleaks + 文本规则） | 有命中即阻断 |
| CI | 规则自检 + 全仓库扫描 | 失败即红 |
| 手动 | `pnpm git:check` / `pnpm git:check:staged` | 有命中即非 0 |

规则文件随仓库走，不依赖外部服务；只有 Gitleaks 需要本机安装。

---

## 2 一次性安装

钩子在 `.githooks/`，`core.hooksPath` 是本地配置，**新克隆后必须装一次**：

```bash
pnpm hooks:install     # python3 git-guard/git_guard.py install --existing-hooks
pnpm hooks:check       # doctor：检查依赖与本地入口
```

依赖：Git、Python 3.10+、`gitleaks`（`command -v gitleaks` 应能找到；本机在 `~/.local/bin`）。
缺依赖时 `pnpm git:self-test` 会直接报出缺哪一个。

安装后 `git config --local core.hooksPath` 应为 `.githooks`；`git_guard.py` 会把自己的 Hook 副本写到
Git 管理目录的 `git-guard/hooks/`，由 `.githooks/*` 转发执行。

> 没有安装钩子，`git commit / git push` 不会自动检查，等同于裸奔。

---

## 3 检查项

### 3.1 密钥与凭据（阻断）

Gitleaks 默认规则集，加上本门禁的文本规则：私钥块、GitHub token、LLM API Key、云厂商 AK/SK、
Slack token、带口令的 URL、`.env` 风格的 `*_SECRET=` / `*_TOKEN=` 赋值、高熵硬编码赋值。

### 3.2 敏感文件与权限（阻断）

`.env` 系列、`.npmrc`、`.netrc` / `.git-credentials` / `.pgpass`、SSH 私钥、`*.pem` / `*.key` /
`*.p12` / `*.pfx` / `*.jks` / `*.kdbx`、`.aws/credentials`、`credentials.*` / `secrets.*`、
`node_modules/`；文件对所有人可写、符号链接指向仓库外。

### 3.3 隐私信息（拦截，可人工复核）

- 家目录绝对路径：macOS / Linux / Windows 三种写法下的用户主目录路径
- 真实邮箱、中国大陆手机号、身份证号、内网 IP
- 图片 / PDF / 压缩包等无法文本扫描的附件（需逐版本人工复核）

### 3.4 提交身份

提交邮箱必须是已确认可以公开的地址。GitHub 项目建议用 `noreply` 邮箱；确实要公开其它邮箱时：

```bash
git config --local --add git-guard.publicEmail you@example.com
```

### 3.5 推送目标

`pre-push` 只放行本项目自己的仓库地址（`rovertang/im-agent-bridge`，即 `origin` 与内网镜像），
`upstream`（`zarazhangrui/lark-coding-agent-bridge`）只读，推送会被直接拒绝。

---

## 4 手动检查

```bash
pnpm hooks:check                      # 依赖与本地入口自检
pnpm git:check                        # 全量历史（等同推送前要过的那一关）
pnpm git:check:staged                 # 只查暂存区
pnpm git:self-test                    # 依赖检查（Git / Python / Gitleaks）
pnpm git:ci-scan                      # CI 同款零依赖扫描（Node）
```

需要定位命中位置时加 `--show-paths`：

```bash
python3 git-guard/git_guard.py staged --show-paths
python3 git-guard/git_guard.py history HEAD --show-paths
```

---

## 5 误报处理

**优先改代码**（换成环境变量、改成示例值）。确认是误报才放行，并写清原因。

| 对象 | 机制 | 位置 |
| --- | --- | --- |
| 图片 / PDF / 压缩包 | 人工看过内容后 `review-file <path> [--commit <rev>]` | `<git 目录>/git-guard/reviewed.jsonl` |
| 文本命中（凭据 / 路径 / 邮箱 / 手机号） | 追加 `[路径, blob id, 规则, 理由]` 四元组 | `<git 目录>/git-guard/reviewed-findings.jsonl` |
| 本机私人词库（只影响本机） | 每行一个字面词 | `~/.config/git-guard/private.txt` |
| 可公开的提交邮箱 | `git config --local --add git-guard.publicEmail` | 本机 Git 配置 |

复核记录只对**该路径的该文件版本**生效，文件一改就重新检查；敏感文件名、私人词库和 Git 对象检查
永远不参与复核。`reviewed-findings.jsonl` 每行必须是带理由的 JSON 数组，没有理由会被拒绝加载。

---

## 6 提交信息规范

采用 [Conventional Commits](https://www.conventionalcommits.org/)，与现有历史保持一致：

```
<type>(<scope>): <subject>

<body 可选：说明动机、权衡、影响范围>
```

- `type`：`feat` `fix` `chore` `docs` `refactor` `test` `perf` `build` `ci` `style` `revert`
- `scope`：模块名，如 `agent`、`daemon`、`web`、`kit`
- `subject`：一句话、≤ 72 字符、不加句号
- 提交信息同样过密钥 / 隐私扫描：**不要粘贴 token、内网地址、真实用户数据**，需要贴日志先脱敏
- 一个提交只做一件事；大改动拆成可 review 的多个提交

---

## 7 分支与推送纪律

- 默认分支 `main`：可以直推，但建议走 `feat/*`、`fix/*`、`chore/*` 分支
- **禁止** `--force` / `--force-with-lease` 推 `main`；**禁止**推 `upstream`
- 推送前本地跑：`pnpm ci:local`（`git diff --check` + 依赖自检 + 暂存区检查 + 测试 + 类型检查 + 构建）
- 提交前确认 `git status` 里没有意外文件（尤其是 `.env*`、`dist/`、`tmp/`、`kits/*/data/`）

---

## 8 密钥与权限管理

- **任何真实密钥都不得进入仓库**，包括测试文件、文档、截图、commit message、PR 描述
- 密钥统一走环境变量或本地密钥库（`.env` 已被 `.gitignore` 忽略）
- SSH 私钥权限必须是 `600`；`~/.ssh/config` 建议 `600`
- 每台机器独立密钥，便于单点吊销；GitHub 上按 key 备注机器名
- 定期轮换 Lark app secret / GitHub token；泄露后立即轮换，而不是只删提交
- 示例一律用占位符：`your_app_secret_here`、`${APP_SECRET}`、`sk-xxxx…`

---

## 9 误提交应急流程

1. **立即轮换**被提交的密钥（GitHub / Lark / 云厂商控制台），假设它已泄露
2. 删除远端历史中的敏感内容（`git filter-repo` 或 BFG），不要只 `git rm` 了事——历史里仍然可查
3. 强制推送清洗后的历史，并通知所有协作者重新 clone
4. 检查 CI 日志、Actions artifacts 是否也包含泄露内容
5. 复盘：为什么钩子没拦住？（未安装钩子 / `--no-verify` / 规则漏检）→ 补规则或补流程

---

## 10 绕过与合规

- `git commit --no-verify` / `git push --no-verify` 会跳过钩子，**禁止用于常规开发**
- 门禁没有"环境变量跳过"开关，需要临时放行只能走第 5 节的复核记录，并写清理由
- CI 的 `git-guard` job 不依赖本地钩子，绕过本地钩子仍会在 CI 暴露

---

## 11 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 提交/推送没有任何检查输出 | 钩子未安装：`pnpm hooks:install`，用 `pnpm hooks:check` 确认 |
| `[git-guard] 请先运行 python3 git-guard/git_guard.py install` | 门禁未安装或本机状态被清空，重跑 `install --existing-hooks` |
| `找不到 gitleaks` | 安装 Gitleaks 并确认在 `PATH` 里 |
| Windows 上出现大量 CRLF 修改 | 已用 `.gitattributes` 固定策略；`git add --renormalize .` 后提交一次 |
| 规则误报 | 按第 5 节写复核记录，禁止整类关闭规则 |
| 门禁版本落后 | `python3 git-guard/git_guard.py upgrade --check`，需要时 `upgrade` |
