# im-agent-bridge

Connect your IM chats to local coding agents. **Feishu / Lark**, **WeChat (iLink / ClawBot)** and
**WeCom Kefu (微信客服)** are
bridged to **Claude Code**, **Codex CLI**, or **DeepSeek Harness (DSH)** running on your own machine:
a chat message becomes one local agent run, run events are rendered back into the chat, and sessions
are persisted per chat scope.

This is a fork of [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge).
The package name and the CLI stay `lark-channel-bridge`, so every upstream command, slash command and
config field keeps working. Upstream features are all preserved — this fork is a superset.

Maintained by **Rover Tang (罗孚传说)** · <https://rovertang.com>

[中文 README](./README.zh.md) · [Full usage guide](./USAGE.zh.md) · [Upstream README](./README.upstream.md)

Upstream baseline verified on 2026-12-06 against [`5898681`](https://github.com/zarazhangrui/lark-coding-agent-bridge/commit/589868119ce9a0a860aaf4936b5f9bac14e72681). The corresponding fork commit `f13a262` has the identical Git tree. Subsequent fork commits build on that baseline.

## What this fork adds

- **DeepSeek Harness backend.** `dsh` joins `claude` and `codex`: session continuity through DSH
  session ids, provider/model selected through generated `--patch` overlays, and the API key stays in
  DSH's own credential store — the bridge never copies it.
- **WeChat iLink channel.** A second channel next to Feishu: text DMs, image/voice/video/file attachments,
  typing indicator, quoted-message context, progress messages, rate limiting and gentle turn-count
  reminders. Attachments are downloaded in the order they appear in one message; the agent receives the
  local path, original filename, kind and a per-item download result, and temp files survive until the run ends.
- **WeCom Kefu channel (微信客服).** A third channel: a WeChat user opens a customer-service link,
  WeCom pushes events to your bridge, the bridge drains messages into an agent run and replies with
  `kf/send_msg`. Useful when you want a scan-or-click entry point for people outside your team.
- **Channel abstraction (`ChannelPort`).** Feishu, WeChat and WeCom Kefu are three implementations of
  one port, so adding another IM later is a small, contained change.

- **Script profiles and capture plugin.** Run trusted local message handlers without an agent,
  with durable work queues and text, URL and media collection. Capture is model-free. See the [script guide](docs/SCRIPT_PLUGINS.zh.md).

- **Quick notes (prefix-routed memo).** WeChat messages starting with the configured trigger (default `随手记`) are appended verbatim to a daily Markdown file before the agent runs, with a one-line `✓` acknowledgement. See the [memo guide](docs/MEMO.zh.md).

- **Persona & Memory (opt-in per profile).** Externalize agent persona (`SOUL.md`), user profile & boundaries (`USER.md`), and cross-session memory (`MEMORY.md`) as plain Markdown files in the profile workspace, with private-chat isolation, incremental injection, watermark-triggered background compaction, and one-command snapshot rollback (`profile persona` / `persona`). See the [persona & memory guide](docs/PERSONA.zh.md).

- **Agent kits.** Capability packs for agent mode (ideas, ledger, todos with customizable categories, collect, scheduled reports):
  business rules in `AGENTS.md`, deterministic Python tools, and data that stays inside the profile
  workspace. They ship with the bridge and are installed into a new profile automatically;
  `kit install/update/uninstall` remains available and touches only the workspace. See the
  [agent kits guide](docs/AGENT_KITS.zh.md).

## Three channels, independent by design

| | Feishu / Lark | WeChat iLink | WeCom Kefu |
|---|---|---|---|
| Binding | PersonalAgent app (QR wizard, or existing App ID + Secret) | ClawBot account (scan QR in terminal) | Kefu account in the WeCom admin console + callback URL |
| Transport | WebSocket | HTTP long polling | WeCom event callback (polling fallback available) |
| Messages | cards, markdown, streaming, recall, reactions | plain text replies, inbound media in script mode, typing | plain text replies, ≤2048 bytes per message, inbound media in script mode |
| Chat commands | full set: `/new`, `/cd`, `/ws`, `/status`, `/config`, `/invite`, `/stop`, … | `/help`, `/new`, `/reset`, `/stop`, `/status` | `/help`, `/new`, `/reset`, `/stop`, `/status` |
| Groups & docs | groups, topic groups, cloud-doc comments | DMs only, one account | one-to-one kefu sessions |
| Access control | users / chats / admins | `weixin.ownerId` + `weixin.allowedUsers` | owner / allow-list in the channel config file (first sender becomes owner by default) |
| Daemon | `start/stop/restart/status/unregister`; supports the `--web-ui` control plane | same commands, no `--web-ui` | same commands, no `--web-ui`; the callback must be publicly reachable |

Each profile belongs to one channel and uses an agent or a script handler. **Sessions are never shared between channels**:
`/new` and `/stop` only affect their own channel. Two profiles may point at the same workspace
directory (files are shared), but that is not recommended.

## Requirements

- Node.js **>= 20.12.0** and pnpm 10.
- For agent profiles, at least one agent installed and logged in: `claude`, `codex`, or `dsh` (for DSH, `dsh --version`
  must work).
- For the capture plugin, Python 3.12+ and its declared dependencies.
- Feishu / Lark: a PersonalAgent app — the QR wizard can create and bind one.
- WeChat: a WeChat client with ClawBot / iLink capability; the login QR code needs a TTY.
- WeCom Kefu: a kefu account in the WeCom admin console (corpid + kefu Secret) and a **public HTTPS
  callback URL** that WeCom can reach (reverse-proxy it to the bridge's local port with Caddy/nginx).

## Install

This fork is not published to npm, so build it from source:

```bash
git clone https://github.com/rovertang/im-agent-bridge.git
cd im-agent-bridge
pnpm install
pnpm build
npm link        # optional; otherwise run: node bin/lark-channel-bridge.mjs <cmd>
```

`start` records the CLI path, so install the CLI globally before using the background-service commands.

## Quick start

### Feishu / Lark

```bash
lark-channel-bridge profile create feishu --agent dsh   # QR wizard: scan to create/bind the app
lark-channel-bridge run --profile feishu                # foreground, verify it answers
lark-channel-bridge start --profile feishu              # install as a background service
```

Already have an app? Pass `--app-id cli_xxxxxxxxxxxx` to skip app creation (add `--tenant lark` for
Lark international). Use `--agent claude` or `--agent codex` if that is the backend you want.

### WeChat iLink

```bash
lark-channel-bridge profile create wx --channel weixin --agent dsh
lark-channel-bridge weixin login --profile wx           # scan the QR code, confirm the number if asked
lark-channel-bridge run --profile wx                    # foreground, prints "微信渠道已上线"
lark-channel-bridge start --profile wx                  # install as a background service
```

### WeCom Kefu

```bash
lark-channel-bridge profile create kf --channel wecom-kf --agent dsh
# A template is created at <profileDir>/wecom-kf/config.json (0600): fill in corpId / openKfId / secret
lark-channel-bridge kf config --profile kf              # show what is missing + the values to paste in WeCom
lark-channel-bridge kf callback --profile kf            # callback-only server (for the first save in WeCom)
lark-channel-bridge kf check --profile kf               # verify the API credentials work
lark-channel-bridge run --profile kf                    # foreground, full send/receive
lark-channel-bridge start --profile kf                  # install as a background service
```

The callback URL looks like `https://<your-domain>/wecom-kf/callback` and must be reverse-proxied to
the bridge's `127.0.0.1:8787`. `kf config` generates the Token and the 43-character EncodingAESKey when
they are still empty (alphanumeric only, because the WeCom console rejects `+`/`/`/`-`/`_`) and prints
them for you to paste; values you already have are kept.

Access control is fail-closed: configure `ownerId` (or an `allowedUsers` allow-list) in the channel
config file. `bindFirstUserAsOwner` is **opt-in and off by default** — a KF link is public, so never
leave the first sender inheriting a code-executing agent. To learn your own `external_userid`, send one
message to the kefu account and run `kf sync --profile kf`.

### Background service and profiles

```bash
lark-channel-bridge start|stop|restart|status|unregister [--profile <name>]
lark-channel-bridge profile list|use|remove|export <name>
```

Services are per profile: macOS launchd, Linux systemd user units, Windows Task Scheduler. Several
profiles can run side by side (for example one for Feishu, one for WeChat iLink, one for WeCom Kefu),
each with its own
credentials, sessions, working directories and logs. `profile list` shows each profile's channel,
agent and running pid.

## Documentation

- **[USAGE.zh.md](./USAGE.zh.md)** — the full manual (Chinese): architecture and all three channels,
  binding/initialization, daily command reference, default workspaces, permissions and security,
  media/quote/progress support, troubleshooting, known limitations and data directories.
- [README.upstream.md](./README.upstream.md) / [README.upstream.zh.md](./README.upstream.zh.md) —
  the upstream bridge docs, kept verbatim for inherited features.
- [Feishu walkthrough](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e)
- [docs/UPGRADE.zh.md](./docs/UPGRADE.zh.md) — upgrade flow, release-package layout (versioned dirs + a `current` symlink) and rollback.
- [docs/AGENT_KITS.zh.md](./docs/AGENT_KITS.zh.md) — agent kits: separation from script plugins, install/update, built-in kits, and authoring guide.
- [docs/MEMO.zh.md](./docs/MEMO.zh.md) — prefix-routed quick notes: trigger words, daily Markdown layout, and CLI configuration.
- [docs/PERSONA.zh.md](./docs/PERSONA.zh.md) — persona & memory: `SOUL.md`/`USER.md`/`MEMORY.md`, privacy isolation, watermark compaction, and snapshot rollback.
- [docs/GIT_COMMIT_RULES.md](./docs/GIT_COMMIT_RULES.md) — commit/push rules and secret scanning.

## Development

```bash
pnpm test            # unit + integration + process tests
pnpm typecheck
pnpm build
pnpm hooks:install   # install git-guard commit/push hooks (once per clone)
pnpm ci:local        # full pre-push check: rules + tests + typecheck + build
```

## Maintainer & license

Maintained by **Rover Tang (罗孚传说)** · <https://rovertang.com> · WeChat official account **罗孚传说**.
Issues and pull requests about the DSH backend or the WeChat channel are welcome on
[this fork](https://github.com/rovertang/im-agent-bridge/issues); anything about the original bridge
belongs to the [upstream project](https://github.com/zarazhangrui/lark-coding-agent-bridge/issues).

[MIT](./LICENSE), inherited from the upstream project.

### Script profiles and plugins

A profile can run a local message-handler plugin independently of coding agents. See the [script profile and capture guide](docs/SCRIPT_PLUGINS.zh.md).
