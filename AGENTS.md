# AGENTS.md

本仓库的人机协作者（含 AI 编码代理）必须遵守 [`docs/GIT_COMMIT_RULES.md`](docs/GIT_COMMIT_RULES.md)。
以下为代理执行时的硬性要求：

## 提交 / 推送前

1. 钩子会自动执行 `git-guard/git_guard.py`（pre-commit / commit-msg / pre-push），底层用 Gitleaks。
2. 新克隆先安装一次：`pnpm hooks:install`（等价 `python3 git-guard/git_guard.py install --existing-hooks`）。
   依赖：Git、Python 3.10+、[Gitleaks](https://github.com/gitleaks/gitleaks)（本机已装在 `~/.local/bin`）。
3. 手动检查：`pnpm git:check`（全量历史）、`pnpm git:check:staged`（暂存区）；`pnpm git:self-test`
   是依赖与本地入口自检。
4. 不要用 `git commit --no-verify` / `git push --no-verify` 绕过检查。检查失败时修正内容，而不是跳过。

## 禁止事项

- 禁止写入、生成、示例化任何真实密钥 / Token / 私钥 / 证书；示例一律用占位符（`your_token_here`、`${ENV_VAR}`）。
- 禁止提交 `.env`、`.npmrc`、`id_rsa`、`*.pem`、`credentials.json`、`secrets.yml` 等敏感文件。
- 禁止把内网地址、真实用户数据、个人手机号 / 邮箱 / 身份证写入代码、测试、文档或截图。
- 禁止推送到 `upstream`（只读上游），也不要对 `main` 使用 `--force`。
- 禁止在 `~/.config/git-guard/private.txt`、`reviewed-findings.jsonl` 里为真实敏感内容放行。

## 提交规范

- 提交信息使用 Conventional Commits：`<type>(<scope>): <subject>`，subject ≤ 72 字符。
- 一个提交只做一件事；大改动拆分为可 review 的小提交。
- 提交信息里不要粘贴原始日志 / 密钥 / 内网地址，必要时先脱敏。

## 分支与推送

- 默认从 `main` 拉分支：`feat/*`、`fix/*`、`chore/*`。
- 推送前跑 `pnpm ci:local`（规则检查 + 测试 + 类型检查 + 构建）。
- 推送到 `origin`（GitHub：`rovertang/im-agent-bridge`）和内网镜像远端 `gitea`（地址见本机 remote 配置，不写进仓库）；`upstream` 只读。
- `pre-push` 只放行本项目自己的仓库地址（`rovertang/im-agent-bridge`），推送其它远端（含 `upstream`）会被直接拒绝。
- 门禁的安装、升级和误报处理见 [git-guard/README.md](git-guard/README.md)；CI 另跑一遍零依赖扫描做兜底。
