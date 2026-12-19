# 人设与记忆（Persona & Memory）

> 系统级的 profile 能力：把 Agent 的人设（`SOUL.md`）、用户画像与偏好（`USER.md`）和跨会话核心记忆（`MEMORY.md`）外置为工作区里的三份纯文本 Markdown，按容量水位线自动精简、随时可回滚。

默认关闭，按 profile 显式开启；不开启的 profile 行为完全不变。

---

## 一、三份文件分别做什么

开启后，profile 对应工作区根目录会初始化三份文件（已有文件绝不覆盖）：

```text
<workspace>/
├── SOUL.md               # Agent 是谁：性格、语气、行为原则（默认上限 2500 字）
├── USER.md               # 你是谁：基本画像与偏好 + 记忆边界红线（默认上限 2000 字）
├── MEMORY.md             # 跨会话核心记忆：长期记忆 + 近期动态（默认上限 4000 字）
└── .persona/
    ├── history/          # 自动历史快照（每个文件保留最近 10 份，支持一键回滚）
    └── state.json        # 水位整理冷却状态
```

- **多账号自然隔离**：例如工作微信与私人微信各对应一个 profile 和工作区，各自维护独立的 `SOUL.md`、`USER.md`、`MEMORY.md`。
- **零冷启动门槛**：开启后可以不手写任何内容，直接照常聊天。Agent 会逐步帮你补充 `USER.md` 与 `MEMORY.md`，并在回复末尾用一行尾注告知你（例如 `— 已更新记忆：…`），觉得不对随时一句话删改。

---

## 二、准入、隐私与注入规则

### 1. 隐私边界（强隔离）
- **`SOUL.md`**：所有会话（私聊、群聊、定时任务）都会注入系统提示，保证人设稳定。
- **`USER.md` 与 `MEMORY.md`**：**仅在 `personal` 模式的私聊（飞书私聊 / 微信 / 微信客服）注入**；在 `team` 模式或群聊中绝不注入，防止私人记忆泄露。

### 2. 增量注入（省 token + 热更新）
- `USER.md` 与 `MEMORY.md` 不会在长会话里每轮重复粘贴；仅在 **新会话首轮**（如 `/new` 之后）或 **文件内容发生变化**（你手改、Agent 更新或后台整理完成后）时注入最新内容。
- 超出预算时按结构化规则截断（`MEMORY.md` 优先保留 `## 长期记忆`）。

### 3. 记忆准入四门与隐私分级
- **四门**：跨会话复用性、时间稳定性、事实确定性、不与业务包（`todos`/`ledger`/`ideas`）重复抄写。
- **L0 绝不记录**：密码/Token/私钥、证件号、银行卡、精确住址、手机号、商业机密等。
- **L1 敏感信息默认脱敏**：家人姓名、学校班级、健康细节等默认只记功能性事实与年份锚点，除非你显式要求记录具体名字。
- **`USER.md` 的 `## 记忆边界` 保护**：Agent 可顺手更新 `## 基本画像与偏好`，但不能擅自修改或放宽 `## 记忆边界`。

---

## 三、容量水位线整理与回滚

为了控制 token 成本并防止记忆膨胀引入幻觉，三份文件均设有**有效字数预算**（不含 HTML 引导注释与多余空行）和**滞回水位线**：

- 默认触发水位线：**80%**（可配 `0.60 ~ 0.95`）
- 默认整理目标：**55%**（留出滞回缓冲，避免反复抖动触发）
- 默认冷却期：**24 小时**（同一文件短时间内不重复触发）

超水位线时的差异化处理：
- **`MEMORY.md` / `USER.md`**：当前对话回复完毕后，系统在独立后台会话中自动整理（过期清理、合并去重、提炼晋升、控长），写入前自动备份历史快照，并校验 `USER.md` 的 `## 记忆边界` 不被篡改；完成后向你发一条简短变更回执。
- **`SOUL.md`**：不静默改写。超过水位线时会在对话里提醒你，由你确认精简方案后再更新。
- **一键回滚**：对整理结果或某次记忆修改不满意，聊天里说“撤销上次记忆整理”，或执行 CLI 回滚命令即可恢复上一版。

---

## 四、配置与常用命令

### 1. 开启与配置（profile 级）

```bash
# 为指定 profile 开启人设与记忆（自动生成缺失的 SOUL.md / USER.md / MEMORY.md）
lark-channel-bridge profile persona wx --enable

# 查看当前配置与三份文件实时水位
lark-channel-bridge profile persona wx --show

# 自定义预算与水位线
lark-channel-bridge profile persona wx \
  --soul-budget 2500 \
  --user-budget 2000 \
  --memory-budget 4000 \
  --threshold 0.8 \
  --target 0.55 \
  --cooldown-hours 24

# 关闭（保留工作区文件，仅停止注入与整理）
lark-channel-bridge profile persona wx --disable
```

对应的 profile 配置块：

```json
{
  "persona": {
    "enabled": true,
    "budgets": {
      "soul": 2500,
      "user": 2000,
      "memory": 4000
    },
    "compactThreshold": 0.8,
    "compactTarget": 0.55,
    "cooldownHours": 24
  }
}
```

### 2. 工作区文件与快照操作

```bash
# 查看三份文件当前水位与快照数
lark-channel-bridge persona status --profile wx

# 查看可用快照列表（最新在前）
lark-channel-bridge persona snapshots memory --profile wx

# 回滚到上一版快照（支持 soul / user / memory）
lark-channel-bridge persona rollback memory --profile wx
lark-channel-bridge persona rollback user --snapshot <snapshot-name> --profile wx

# 原子写入并自动生成快照（供脚本或 Agent 调用）
printf '%s' "$CONTENT" | lark-channel-bridge persona write memory --profile wx --reason "update"
```
