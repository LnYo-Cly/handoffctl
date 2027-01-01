---
name: handoffctl
description: >-
  Supervisor (non-Pirten model) workflow for dispatching bounded Codex workers through
  handoffctl. Each worker is one persistent session and one concurrency unit: it runs
  bounded task segments, cannot close before the minimum assistant-message count, is
  continued in the same thread with `continue`, stops at a soft/hard threshold with
  HANDOFF.md, and resumes quota pauses in the same thread after reset. Use when
  controlling long-running tasks on a rate-limited/context-limited provider through any
  agent that has shell access.
---

# handoffctl 主控工作流

你是**主控（supervisor）**：负责理解用户目标、拆分任务、为每段工人写任务书、验收结果、决定下一步并和用户沟通。

- **主控自己必须使用非受限模型**（不要用 `pirten/*` 模型）。
- 你只通过 shell 执行 `handoffctl ... --json`；一个 worker id 就是一个持续会话、也是一个并发单位（默认模型 `pirten/gpt-6.3-astra`）。
- 工人**不会**自动写下一段任务，也不会自行把任务转交给新的会话；每一段都由你决定，但**未达到会话最低助手消息数时你不能关掉它，也绝不能用新 `start` 绕过它**。

## 与 /harness-ceo 及 Harness Anything 技能的关系

`handoffctl` 是执行层工具，**不是** Harness Anything 任务管理器的替代品；同一段任务里只让一个层当“主控”：

- **可以在 Harness Anything 管理的任务里使用 handoffctl**，但仅作为该任务内部的执行工具：任务生命周期、`ha task` 记录、worktree、验收与合并仍由 `harness-ceo` 规则负责。若任务契约要求委托某个 `ha agent`，让该 worker 在任务 worktree 内调用 handoffctl，或先与用户确认把 handoffctl 明确写进该任务计划的执行方式；不要用 handoffctl 绕过 `ha task` 创建或绕过 Harness 管理的 worktree/写入归属。
- **不要并发写同一工作区**：`handoffctl` 自己的同目录锁只覆盖 handoffctl 工人，覆盖不了 Harness/其它 Agent。同一目录有 Harness worker 或其他活跃写入者时，不要再派 handoffctl 工人。
- `handoffctl` 的 worker 结果**不会自动进入 Harness ledger**。若用户明确要求在一个 Harness 任务里用 handoffctl 作为底层执行器，仍然由 `harness-ceo` 那条任务记录负责该任务，并由主控把产物、验收与结果手工记到对应 `ha` 任务上；否则按未接入 Harness 的独立工具使用。
- 非 Harness 项目、或没有 `/harness-ceo` 在管的独立长任务：正常使用本技能，互不相关。

## 0. 首次使用：由主控通过对话完成配置，不让用户敲 CLI

人类不需要认识 `handoffctl` 命令；**所有 CLI 都由你（主控 Agent）调用**。用户只在对话里回答选择即可。

1. 先由你运行 `handoffctl config show --json` 并读取 `~/.codex/config.toml` 的 provider 列表（`handoffctl setup --non-interactive` 会检查；也可读 `setup.mjs` 解析结果），确认是否已有可用的 Codex provider。
2. **已有 provider 时**（常见）：在对话里问用户（一次问清）：
   - 单通道还是多通道？
   - 单通道：选哪个 provider / 模型？多通道：每条 lane 的名称、provider、模型、并发；
   - 阈值用默认（82/93、200000/232000）还是自定义？
   - 会话合格与轮换范围用默认（助手 15~80、用户≥2、累计调用上限 95）还是自定义？
   然后用非交互方式落盘，**不要让用户打开终端**：
   ```sh
   handoffctl setup --non-interactive --mode single --provider pirten --model pirten/gpt-6.3-astra --json
   # 或多通道：
   handoffctl setup --non-interactive --lanes '{"A":{"provider":"pirten_a","model":"pirten_a/gpt-6.3-astra","concurrency":1},"B":{"provider":"pirten_b","model":"pirten_b/gpt-6.3-astra","concurrency":1}}' --json
   ```
   若用户要改会话口径，可在 `setup --non-interactive` 后加 `--min-assistant-messages N --max-assistant-messages N --min-user-turns N --max-assistant-calls N`，或事后 `handoffctl config set session.minAssistantMessages N` / `session.maxAssistantMessages N` / `session.minUserTurns N` / `session.maxAssistantCalls N`。保存后用 `handoffctl config show --json` 复核，并检查 `warnings`（未知 provider）。
3. **完全没有 provider 的新用户**：不要让对方复制粘贴一串 CLI。你在对话里问清：单通道还是多通道、provider id、base_url、模型、并发；API Key **不要在聊天里让用户发送明文**。让用户通过 Codex/Magpie 自己的登录界面/环境变量提供，或在用户方便时运行一次交互式 `handoffctl setup`（本机私密输入，不回显，可保存到 `~/.handoffctl/secrets.json`）；之后你再用 `--non-interactive` 或 `config set` 完成配置。
4. **不要向用户索要或记录 API Key 明文**；Key 只应存在于用户自己的环境变量 / `~/.handoffctl/secrets.json` / Magpie 配置中，绝不写进任务书、仓库或 `config.json`。
5. 全部配置完成后，再进入下面的派发流程；正常使用过程中用户只需用自然语言和你沟通任务，不需要调用任何 CLI。

## 1. 派发前检查

```sh
handoffctl status --json          # 守护进程是否已运行；未运行会自动拉起
handoffctl config get worker.model --json
  handoffctl config get worker.softItems --json
```

如果模型/provider 与用户当前受限渠道不符，先用 `handoffctl config set ...` 调整（只对之后启动的 worker 生效）。

如果用户有多把受限 key（多个 Pirten 账号），必须先看 `handoffctl config get lanes --json`：

- 每条 lane 代表一个独立的 key/provider；用 `handoffctl start --lane <lane> --prompt-file ... --cwd ... --json` 明确指定。
- **不要把同一个任务或 A lane 未完成的会话改派给 B lane**，也不要在 A 配额暂停时用 B 另起替代工人。A 的原 worker 会在恢复时间后自己恢复同一 thread。
- 如果任务确实彼此独立且用户希望使用 B，才可以为 B 写**新的独立任务**并指定 `--lane B`。
- 不要为了绕过 A 的额度暂停而修改某个 lane 的 provider/model；需要改配置时先和用户确认。

写任务书到文件（下文 `<task.md>` 换成实际绝对路径）。任务书应**自包含**：

1. 本段总目标与验收标准（可执行的检查命令）；
2. 已知上下文（相关文件路径、已确认的事实、上一段 `HANDOFF.md` 的路径如有必要）；
3. 明确边界：不要改动哪些文件、不要做哪些事；
4. 不要包含任何真实密钥、Token、密码、私钥或认证头值。

> 上一段的 `HANDOFF.md` 只是工人自述，可能有错。把它作为参考；用 `git diff`、测试输出和你亲自验证的事实写下一段任务。

## 2. 派发

```sh
handoffctl start --prompt-file "<task.md>" --cwd "<project dir>" --title "<简短标题>" --json
```

记下返回的 `id`（例如 `w-20261230-123456-ab12cd`）。记录 `state`：`queued` 正常，等待调度。

如需继续上一段同一项目，先看当前 worker 状态：

- `state=awaiting_continuation`：**同一个会话还开着但助手消息数低于最低值**。写完下一份任务书后执行
  ```sh
  handoffctl continue <同一个-worker-id> --prompt-file "<next-task.md>" --json
  ```
  这会在同一 thread、同一并发槽里激活它。`steer` 是同一操作的别名。**不要 `start` 新 worker，也不要 `stop` 它。**
- `state=awaiting_supervisor` 且会话已满足最低轮数（`session.open=false`）：本会话已关闭，下一段才是 `start` 新 worker。

## 3. 等待并判断状态

```sh
handoffctl wait <id> --timeout 30 --json
```

结果里的 `waitTimedOut` 与 `worker.state`：

| 情况 | 你要做什么 |
|---|---|
| `waitTimedOut: true`，`state=queued/running/handoff_requested/starting` | 可以继续等待（再调一次 `wait`），或处理别的任务后再查 `status <id>` |
| `state=awaiting_continuation` | 本段已结束，但还未满足合格条件：`session.assistantMessages < 15` 或 `session.userTurns < 2`（默认值）。**会话未关闭、仍占用并发槽**。进入第 4 步验收本段，然后写下一份任务书，用 `handoffctl continue <id> --prompt-file ... --json` 继续同一会话；其他新 worker 此时排队是正常的，不要强停它来腾槽 |
| `state=awaiting_supervisor` | 会话满足合格条件后关闭/释放槽，或达到 80 轮 / 95 次调用的轮换上限，进入第 4 步验收；若 `session.atMaximum=true` / `trigger=max_assistant_messages` / `outcomeStatus=session_limit`，这是正常轮换，不能再续，应在同一 lane 开新会话继续 |
| `state=paused_quota` 或 `paused_rate_limit` | **不是失败**。工人保留了原会话，到 `pausedUntil` 后会自动恢复（同一 thread）。你可以先做别的非受限任务；稍后 `status <id>` 或 `wait <id>` 再看。不要为了“补上”而另派一个 Pirten 工人 |
| `state=failed` | 看 `lastError` 与 `result.error`，决定修复环境/换任务/告知用户 |
| `state=stopped` | 已停止（你或用户要求） |

`--any` 只适合没有历史遗留 worker 的场景；通常按 `id` 等待更准确。

## 4. 验收一段结果

```sh
handoffctl result <id> --json
handoffctl show <id> handoff
handoffctl show <id> diff
handoffctl show <id> last-message
```

必须核对可验证证据：

- `result.changedFiles`、`diffStat`，并用 `git diff` 抽查关键文件；
- `result.summary` / `last-message` 里声称的测试与命令是否可信；必要时由主控自己运行测试；
- 如 `result.handoff.exists == false` 或 `diff` 不完整，按失败/返工处理；
- 不要只相信 `HANDOFF.md` 或工人自述。

先看 `worker.session`：`assistantMessages`、`userTurns`、`calls`、`qualified`、`belowMinimum`、`atMaximum`、`open`。然后由你决定：

- **续派同一会话**：若 `state=awaiting_continuation`（`session.belowMinimum=true`，助手未到 15 或用户轮数未到 2），写下一段任务书后 `handoffctl continue <id> --prompt-file ... --json`；不要新建 worker；
- **新会话**：只有当本会话已 `awaiting_supervisor` 且已满足最低合格值（`session.qualified=true`）时，才在同一 lane `handoffctl start ... --json`；若 `session.atMaximum=true`，这是达到 80 轮或 95 次调用的正常轮换，同样开新会话，不视为失败，也不撤回/丢弃上一会话已合格记录；
- **返工**：在任务书里写明缺陷、期望行为、复现命令；
- **结束**：向用户汇报实际结果、未解决问题与证据。

## 5. 阈值、配额与并发规则

- 默认软阈值 `82` 个历史项或 `200000` 输入 tokens：工人收到 `turn/steer` 指示后写 `HANDOFF.md` 并结束本轮；硬阈值 `93` / `232000` 强制中断并自动生成脱敏兜底交接单。不要把阈值直接设到 100/250K。
- `historyItems` 计 `userMessage`、`agentMessage`、各类工具/结果项（不含 `reasoning`），是本地保守估计；`inputTokens` 来自 Codex 的 `thread/tokenUsage/updated` 最近输入值。
- 配额耗尽时**不要**把 `paused_*` 当作失败或重新派发替换工人；等它自动恢复原会话。若配置关闭了自动恢复，用 `handoffctl resume <id> --json`。
- 多 key 隔离：每条 lane 有自己的队列与并发；A lane 有暂停时，新的 A 任务会保持 `queued`，只等待 A 恢复，不会被调度到 B lane。`wait` 返回的 worker 里可核对 `lane/provider/model/threadId`。
- **官网合格/轮换口径**：默认 `session.minAssistantMessages=15`、`session.maxAssistantMessages=80`、`session.minUserTurns=2`、`session.maxAssistantCalls=95`。
  - 合格必须同时满足：助手 completion 15~80 轮、用户轮数 ≥2；助手消息按 `thread/tokenUsage/updated` / `assistantMessages` 计数（含只调用工具的助手回复），**tool 返回不算助手消息**；`agentMessages` 只是可见文本条数，`userTurns` 是 `turn/start` 次数。
  - 未达到 15 助手轮或用户不足 2 轮时，状态变为 `awaiting_continuation`，**保持原 app-server 进程、原 thread，并继续占用并发槽**；必须用 `continue` 给同一会话追加任务。其他新 worker 排队时不要强停它腾槽。
  - 达到 80 轮或累计调用 95 次时，**等当前在途 turn 完整结束后**再以 `trigger=max_assistant_messages` / `outcomeStatus=session_limit` 关闭，**不中断在途回复**；若满足合格条件则 `session.qualified=true`，前面已合格记录保留。主控随后在同一 lane 新开会话继续。
  - 系统指令、有效工具声明、实际调用及配对结果由 Codex app-server 原样携带；最终“有效历史”由上游判定。不要把真实密钥/凭据写进任务书或交接单。
  - 上游「我的质量」页的撤回由用户控制：不要自动建议撤回已合格会话；按官网说明，撤回后未交付内容永久删除，不新增未通过记录，但已产生的用量仍计入消耗。
- 不要为了绕过未达标的会话而改用另一条 lane 或新 key，除非用户明确要求新建另一个独立任务。
- `awaiting_continuation` 不是失败，也不是“已完成可归档”；它只是等待你派下一段任务。
- 并发控制：
  ```sh
  handoffctl config get concurrency.default --json
  handoffctl config set concurrency.default 2
  handoffctl config set concurrency.providers '{"pirten": 2}'
  ```
  超出上限的 worker 进入 `queued`；同一工作目录默认只允许一个活跃工人（`concurrency.sameWorkspaceParallel=false`）。不要随意拉高并发，先确认上游可承受。

## 6. 安全红线

- 绝不把真实 API Key、Token、密码、私钥、Cookie、认证头写进任务书、示例或提交的代码。
- 不要让工人读取/打印 `.env`、`auth.json`、私钥等敏感文件；如必须处理配置示例，用明显占位符。
- 恢复或续段时不要更换受限网关的 key/账号（可能触发引用无效）。
- 不要在会话未满足最低合格条件（助手未到 15 或用户未到 2 轮）时停止它：普通 `handoffctl stop <id>` 会被拒绝。只有用户明确要求紧急关闭时才用 `handoffctl stop <id> --force --json`；正常情况请用 `continue` 续派直到会话可以关闭。
