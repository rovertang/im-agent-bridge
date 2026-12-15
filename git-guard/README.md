# Git Guard

Git Guard 在提交和推送前检查凭据、私人路径、网络地址和提交身份。提交前读取实际暂存的内容，推送前检查待推分支或标签的可达历史。人和 Agent 都可以使用。

把本 README 所在的整个 `git-guard/` 目录复制到目标仓库根目录。以下命令均在目标仓库根目录执行。Agent 首次接入时按独立的接入步骤操作。 [Agent 接入步骤](AGENTS.snippet.md)

## 1. 检查本机工具

```bash
python3 --version
python3 git-guard/git_guard.py check
```

需要 Git 2.35+、Python 3.9+ 和支持 `dir` 批量扫描的 Gitleaks（8.19+，Linux 实测 8.30.1）。`check` 可以在 `git init` 之前运行，并报告缺少或版本过低的工具。若第一条命令就找不到 `python3`，先安装 Python。工具由操作者事先安装，并放进当前环境的 `PATH`。脚本只检查本机依赖。使用 WSL 时，安装工具、启用门禁和运行 Git 都在同一个环境完成。 [Gitleaks 发布页](https://github.com/gitleaks/gitleaks/releases)

## 2. 比较仓库原有文件

- 新项目如果还没有 Git 仓库，先在项目根目录运行 `git init -b main`。已有仓库继续使用它原来的 Git 管理目录。
- 根目录的 `.gitignore` 若不存在，可按项目需要从 [忽略规则片段](gitignore.fragment) 添加规则。已有时先比较已有模式和例外项，再逐条补充。顺序会影响匹配，可以用 `git check-ignore -v --no-index -- .env` 和同样命令检查 `.env.example`。已经跟踪的文件要单独处理。
- 根目录的 `AGENTS.md` 若不存在，可使用片段中的「根目录入口」。已有时只追加需要的入口，保留项目约定。团队共享的规则可以随项目提交。若文件仅供本机使用，可启用忽略片段中的 `/AGENTS.md`。已跟踪的文件需另行从版本控制移除，发布前也要核对它是否已进入历史。
- 若仓库里已经有 `git-guard/`，用 `python3 git-guard/git_guard.py upgrade` 更新到最新发布版。它会逐个文件比较，本地改过的文件只报告不覆盖。

## 3. 启用并检查

```bash
python3 git-guard/git_guard.py install
python3 git-guard/git_guard.py doctor
```

看到 `PASS 已安装 6 个 Hook` 和 git-guard 版本号后，普通 `git commit` 和 `git push` 会自动触发检查。安装在该仓库的 Git 管理目录保存本地脚本副本、扫描器位置和 Hook。新的克隆或换电脑时，再运行同样的命令。模板升级后在每个克隆里运行 `upgrade`，更新本地副本。普通安装能识别自己写入的 Hook。

开发 Git Guard 的仓库也可以安装它。Git Hook 运行 Git 管理目录中已安装的脚本副本。在工作区修改源码时，现有门禁继续使用已安装的版本。用临时仓库验过新版后，再运行 `install` 更新当前仓库的副本。

需要验证拦截时，可在新建的临时仓库复制模板并安装。用 `demo@example.com` 作为测试提交邮箱，建一个只写 `demo` 的 `.netrc`，执行 `git add -- .netrc` 和 `git commit -m "Test Git guard"`。提交应被「敏感文件名」拦截。再运行 `git mv -- .netrc demo.txt` 并重试提交，应该通过。已有仓库可在副本中做这类测试。

### 升级到新版本

模板发布新版本后，不需要手工复制比较。升级以发布标签 `vX.Y.Z` 为准，未打标签的提交不会发布。

```bash
python3 git-guard/git_guard.py upgrade --check        # 只报告本地、已安装和最新版本
python3 git-guard/git_guard.py upgrade                # 升级到最新发布版并重新安装
python3 git-guard/git_guard.py upgrade --version 1.2.0  # 固定到指定发布版
```

`--check` 在落后时返回非 0，便于脚本或 Agent 判断。默认来源是公开发布仓库；可以用本机路径或 Git URL 覆盖，离线时指向本地模板仓库，也可以把来源写进本机配置。升级会克隆该仓库的发布标签，仓库很小，开销可以忽略。

```bash
python3 git-guard/git_guard.py upgrade --source ~/src/rover-vibe-coding
echo https://github.com/rovertang/rover-vibe-coding.git > ~/.config/git-guard/source
```

升级只覆盖与模板历史一致的四个文件：`git_guard.py`、`README.md`、`AGENTS.snippet.md` 和 `gitignore.fragment`。本地改过的文件会报告并跳过；`git_guard.py` 有改动时整次取消。确认要用模板版本覆盖时加 `--force`；回退到旧版本也要显式加 `--force`。升级后自动重跑安装，门禁自己写入的 Hook 会按新参数重写，不认识的同名 Hook 仍会中止并要求合并；已有自定义 Hook 接入时自动使用 `--existing-hooks`。升级会运行模板里的安装脚本，来源应与首次接入时一致。人工复核记录和扫描缓存不受影响，缓存因脚本变化自动失效。模板文件若已纳入版本库，升级会留下待提交改动，需 review 后提交。

`upgrade --all <目录>` 扫描该目录下已启用门禁的仓库逐个升级，支持 `--dry-run`，会跳过未安装门禁的仓库和升级源本身。它只改工作区文件和本机 Git 管理目录，不会自动提交。`--no-install` 只更新文件、不重装门禁。其他克隆更新模板后仍需运行一次 `install`；`doctor` 会在已安装副本落后时提示。

版本号遵循语义化版本：规则或行为变更升 minor，兼容修复升 patch。发布时在模板仓库打同版本标签，再推送标签，其他机器才能通过默认来源升级。

### 与其他 Git Hook 共存

同名脚本或 `core.hooksPath` 都可能改变 Git 实际运行的入口。无论先安装哪一方，都需要让实际入口调用门禁和项目已有的检查。

- **先有其他 Hook**。普通安装发现同名 Hook 或 `core.hooksPath` 会报告冲突。保留项目已有的检查，按下方方法接入。
- **先有门禁**。以后安装、升级或重新生成其他 Hook 后，运行 `python3 git-guard/git_guard.py doctor`。若实际入口已变更，检查新目录或脚本，再按下方方法把门禁接回去。已经组合的 Hook 在修改后用实际提交和推送复验。

以下命令在 Git 管理目录准备六个本地门禁入口，供项目实际使用的 Hook 调用。

```bash
python3 git-guard/git_guard.py install --existing-hooks
python3 git-guard/git_guard.py doctor --existing-hooks
```

先用 `git config --show-origin --get core.hooksPath` 和 `git rev-parse --git-path hooks` 查明当前使用的目录。自定义路径若相对，则结合仓库根目录定位。下面是 Shell 版 `pre-commit` 的调用方式。把它合并到原 Hook 中，并确保两边任何检查失败都能中止 Git 操作。

```sh
guard_git_dir=$(git rev-parse --path-format=absolute --git-common-dir) || exit $?
"$guard_git_dir/git-guard/hooks/pre-commit" "$@" || exit $?
```

如果原脚本以 `exit 0` 结束，把调用放在这一行之前。如果 Hook 会被安装器重新生成，把组合逻辑也写进生成源或项目的安装流程。对 `commit-msg`、`pre-push` 和其余三个入口使用相同方式并替换 Hook 名。针对本仓库的 Hook 目录，如果缺了某个入口，可从本地目录按同名复制，保持可执行。若 Hook 目录由多个仓库共用，应采用仓库专用入口或按仓库判断后调用。

`pre-push` 会从标准输入收到待推引用。若两个检查都要读取它，先存入本机临时文件，分别重定向给两道检查，退出时清理。有上传等副作用的 Hook 放在门禁通过之后。集成后的 `doctor --existing-hooks` 只确认本地入口具备运行条件。通过测试提交和临时裸远端验证两道检查都会实际运行并能拦截，再记录启用情况。

## 4. 日常使用

### 提交前确认项目文档

默认不增加文档确认。需要在提交前询问时，在目标仓库设置本地配置。

```bash
git config --local git-guard.commitReview ask
```

也可以设置为强制确认。这个模式在没有交互终端时会阻止提交。

```bash
git config --local git-guard.commitReview on
```

`ask` 在有交互终端时询问，其他提交环境会跳过确认。`on` 和 `ask` 都会询问两项内容。

- 是否已经检查变更日志，并在需要时更新。
- 是否已经 review README，并在需要时更新。

工具会识别仓库根目录下名称以 `CHANGELOG`、`HISTORY` 或 `CHANGES` 开头的文件，以及名称以 `README` 开头的文件。项目使用其他文件名时，可以指定仓库内的相对路径。

```bash
git config --local git-guard.changelog docs/releases.md
git config --local git-guard.readme docs/README.md
```

没有找到候选文件时，确认问题会明确提示这一点，由提交者判断项目是否确实无需该文档。关闭这项功能可以删除配置，或者执行 `git config --local git-guard.commitReview off`。

| 命令或位置 | 用途 |
| --- | --- |
| `python3 git-guard/git_guard.py --version` | 查看当前脚本版本 |
| `python3 git-guard/git_guard.py upgrade --check` | 比较本地、已安装和最新发布版本，落后时返回非 0 |
| `python3 git-guard/git_guard.py upgrade --all <目录>` | 扫描目录下已启用门禁的仓库，逐个升级并重装 |
| `python3 git-guard/git_guard.py staged` | 手动检查暂存文件的路径和完整版本 |
| `python3 git-guard/git_guard.py history HEAD` | 在本地预查要公开的分支或标签。可用实际引用替换 `HEAD` |
| `python3 git-guard/git_guard.py review-file "docs/example.png"` | 人工看过内容和元数据后，确认当天暂存的附件版本 |
| `~/.config/git-guard/private.txt` | 仅在本机填写，每行一个私人字面词条，井号开头为注释 |
| `~/.config/git-guard/source` | 可选，本机默认升级来源（路径或 Git URL） |
| 仓库 Git 管理目录内的 `git-guard/` | 本机脚本副本、Gitleaks 配置、扫描通过缓存和附件复核记录 |

默认回执隐藏命中值和文件名。需要定位时，自己在本机给 `staged` 或 `history` 加 `--show-paths`。将真实值移到本机配置后，重新暂存并复检。对历史附件，可用 `review-file "docs/example.png" --commit HEAD` 核对指定提交版本，前提是本机手头文件与该版本一致。已复核的同路径同内容附件可复用记录。

文本规则确有误报时，人工阅读具体命中内容和上下文，将文件路径、Git blob ID、规则名称和复核理由记录到本仓库 Git 管理目录的 `git-guard/reviewed-findings.jsonl`。每行是四个字符串组成的 JSON 数组。复核记录仅适用于该路径的该版本与该规则，文件变化后自动重新检查。敏感文件名、私人词库及 Git 对象完整性检查始终执行。复核记录保存在本机，便于后续审计。

提交时也检查作者和提交者信息。GitHub 项目可使用用户设置页给出的 `noreply` 邮箱。项目确实要公开其他邮箱时，可以用 `git config --local --add git-guard.publicEmail` 记录经确认可公开的邮箱。 [GitHub 提交邮箱说明](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address)

文档和脚本里的 `@` 文件名引用不是邮箱，`@AGENTS.md`、`'@AGENTS.md'` 和反引号包起来的形式都不会触发邮箱规则。判断实际地址时，引号和反引号按定界符处理，`'demo@example.com'` 与 `demo@example.com` 适用同一条放行配置。

普通推送检查待推分支或标签的可达历史。本机 Git 管理目录会按当前脚本、扫描器、私人词库和公开邮箱配置指纹缓存已通过的不可变内容与文件版本，任一配置变化后自动失效并重扫；命中过规则或依赖人工复核的文件版本不会写入通过缓存。文本凭据、私人路径、IP、邮箱等可以自动检查。截图、PDF、压缩包等需要核对实际内容。扫描遇到 Git LFS、子模块、超过 16 MiB 的文件对象或指向非提交对象的引用时会拦截。源码库、应用本机配置与测试服务目录的分工见随模板提供的 Agent 接入说明。

Gitleaks 使用中性临时文件名批量扫描文本内容，不依赖仓库路径豁免，依赖原始文件路径的内置规则覆盖有限。网页提交、在其他电脑推送、绕过本地 Hook 的操作依赖对应环境的保护措施。 [Git Hooks 文档](https://git-scm.com/docs/githooks)
