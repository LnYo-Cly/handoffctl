# handoffctl

面向 **supervisor（主控）+ 有界工人（worker）** 模型的本地调度器：用 **SKILL + CLI** 让主控把任务派发给受管 Codex 工人会话，工人在到达阈值时写好 `HANDOFF.md` 并交回结果，由主控验收后再写下一段任务。

> 主控模型不要使用这组工人所用的受限中转模型（例如 `pirten/*`）。主控可以是 DSH、Codex App、Antigravity 或任何带终端工具的 Agent —— 只需要能执行 `handoffctl ... --json`。

## 设计目标

- **主控只关心结果**：每段工人只执行一段任务，不自动写下一段、不自行决定下一步。会话达到最低助手消息数后才停在 `awaiting_supervisor`；未达到时不能关闭，必须由主控用 `continue` 在同一会话续派任务。
- **会话 = 并发单位**：一个 worker id 就是一个持续会话。官网合格口径默认固化为 **助手 completion 15~80 轮、用户 ≥2 轮、单会话累计上限 95 次调用**；助手未到 15 轮或用户未到 2 轮时，保留原 app-server 进程与 thread、继续占用并发槽，新的 `start` 只能排队。达到 80 轮或 95 次调用时，**等当前在途 turn 完整结束**再关闭为 `session_limit` 并提示新开会话，不截断在途回复，已合格记录保留。
- **两级阈值**：默认历史项 **82/93**、最近输入上下文 **200,000/232,000 tokens**；软阈值发 `turn/steer` 让工人收口并写 `HANDOFF.md`，硬阈值 `turn/interrupt` 强制止损，远低于 100 项 / 250K 硬上限。
- **配额耗尽“暂停”而非失败**：识别 429 / quota / 额度不足等错误，保留 `threadId` 并封锁该 lane，等到 `reset` 时间（或配置的每日复位时间之后）在**同一会话**恢复，不产生半截失败会话。
- **多 key / 多账号隔离（lanes）**：每个工人永久绑定一条 lane（对应一个 Codex model provider / key），A lane 配额暂停时新 A 任务排队等待并只恢复自己的原 thread；B lane 不会接管，且可独立工作。
- **并发可调**：本地队列 + 并发闸门，每个 lane 默认 1；可按 lane / provider / model 设置上限，并控制同一工作目录是否允许并行。
- **零 npm 依赖**：只用 Node.js 内置模块；不改写 `~/.codex/config.toml`（除非你在 `setup` 新增 provider 时明确确认，自动备份原文件）；API Key 默认不采集，如需本地保存只写用户私有 `~/.handoffctl/secrets.json`，不进仓库和 config.json。
- **脱敏日志与错误摘要**：输出/日志对常见密钥格式做遮盖；仍请不要把真实凭据放进任务提示词或项目文件。

## 环境要求

- Node.js `>= 22.19`
- Codex CLI（基于 `codex-cli 0.180.0` 的 `app-server` 协议开发与测试）
- Codex 本机已配置好你的受限 provider（默认使用 `worker.provider = "pirten"`、`worker.model = "pirten/gpt-6.3-astra"`，对应你 `~/.codex/config.toml` 里已有的 `[model_providers.pirten]`）
- 主控使用非受限模型

> 与 Codex 插件 `pirten-handoff` 共存：handoffctl 启动的工人进程默认设置 `PIRTEN_HANDOFF_SUPERVISOR=1`，跳过那套会自行无限续段的钩子，避免双方抢控制权（`worker.disableInstalledHandoffHooks`，默认 `true`）。

## 安装与快速开始

```sh
git clone <this-repo-url> handoffctl
cd handoffctl
# 可选：让 handoffctl 进入 PATH（纯 Node CLI，无需 npm install）
npm link
```

不 `npm link` 时把下面的 `handoffctl` 换成 `node /path/to/handoffctl/bin/handoffctl.mjs` 即可。

### 把 SKILL 安装到主控客户端

各客户端都把“目录含 `SKILL.md`”作为技能；把本仓库目录链接到对应技能目录即可（同一份文件三端共用）：

```sh
# Linux / macOS
ln -s "$PWD" ~/.agents/skills/handoffctl          # DSH（user-agents 根）
ln -s "$PWD" ~/.codex/skills/handoffctl           # Codex App / CLI
ln -s "$PWD" ~/.gemini/config/skills/handoffctl   # Antigravity
```

```powershell
# Windows（PowerShell；也可用 mklink /J）
New-Item -ItemType Junction -Path "$HOME\.agents\skills\handoffctl" -Target (Get-Location)
New-Item -ItemType Junction -Path "$HOME\.codex\skills\handoffctl" -Target (Get-Location)
New-Item -ItemType Junction -Path "$HOME\.gemini\config\skills\handoffctl" -Target (Get-Location)
```

DSH 会热加载技能目录；Codex / Antigravity 建议新开一次会话/重启客户端后确认技能目录里出现 `handoffctl`。

### 0) 首次使用：先运行配置向导（推荐）

第一次使用时不要先手写 JSON。在真实终端（需要是交互式 TTY）运行：

```sh
handoffctl setup
```

向导会一步步带你创建运行方式，**不会回显或打印 API Key / Token**（输入时显示 `*`）：

1. 自动列出 Codex `config.toml` 中已配置的 `[model_providers.*]`（只显示 id、名称、base_url 主机、wire_api、env_key 名称）；
2. 选择运行方式：
   - **1 单通道**：一个 provider / model；
   - **2 多通道 lane**：每个 key 一条独立 lane（各自并发、各自队列，A 的配额暂停不会让 B 接管 A 的会话）；
3. 按提示填写每条 lane 的 **provider id / 模型 id / 并发上限**（默认名 A、B，可直接回车采用）；
4. **如果输入的 provider 不在 Codex 配置里（新用户常见情况）**，向导继续引导新增：
   - `base_url`：Pirten 直连通常是 `https://free.pirten.com/v1`；本机 Magpie 通常是 `http://127.0.0.1:3425/v1`；
   - `env_key`：API Key 的环境变量名（只保存名字）；
   - API Key 来源：使用已设置的环境变量/已有密钥，或现在输入（不回显，保存到本机私有 `~/.handoffctl/secrets.json`），或稍后设置跳过探测；
   - 自动请求 **`GET {base_url}/models`（即 `/v1/models`）** 列出可用模型（如 `gpt-6.3-astra` 或 Magpie 的 `pirten/gpt-6.3-astra`），按编号/名称选择；失败则允许手动输入；
   - `wire_api` 自动设为 `responses`（Pirten 必须）；多通道时每条 lane 可各建一个 provider；
5. 默认阈值直接回车采用 82/93 与 200000/232000，也可选择 `n` 自定义；
6. 确认摘要后：
   - 保存 `~/.handoffctl/config.json`；
   - 对新增加的 provider，向 `~/.codex/config.toml` 追加 `[model_providers.<id>]` 块（同时生成带时间戳的 `.bak-*` 备份；不会写入原始 API Key）；
   - 如选了本地保存密钥，写入 `~/.handoffctl/secrets.json`（仅本机，`.gitignore` 忽略 `.handoffctl/`）；handoffctl 启动工人时把其中的环境变量注入 Codex 子进程（shell 中已有同名变量时以 shell 为准）；
7. 最后打印下一步的 `start / wait / result` 命令。

> 交互式 `setup`（不带参数）必须在真实终端运行；Agent 工具的非交互 shell 请使用 `setup --non-interactive ...` 或 `config set`（见下一节）。

> **日常使用不需要人类敲 CLI**：主控 Agent 可以先在对话里问清单通道/多通道、provider、模型、并发和阈值，然后由它自己执行非交互配置，例如：
> ```sh
> handoffctl setup --non-interactive --mode single --provider pirten --model pirten/gpt-6.3-astra --json
> handoffctl setup --non-interactive --lanes '{"A":{"provider":"pirten_a","model":"gpt-6.3-astra","concurrency":1},"B":{"provider":"pirten_b","model":"gpt-6.3-astra","concurrency":1}}' --json
> ```
> 只有全新用户需要新建 provider 并输入 API Key 时，才需要在用户自己的终端运行一次交互式 `handoffctl setup`（或先通过 Codex/Magpie 登录）。SKILL.md 的“首次使用”一节是 Agent 的操作规范。

### 1) 手动确认/调整配置（进阶）

```sh
handoffctl config show
handoffctl config set worker.provider pirten
handoffctl config set worker.model "pirten/gpt-6.3-astra"
handoffctl config set worker.softItems 82
handoffctl config set worker.hardItems 93
handoffctl config set worker.softInputTokens 200000
handoffctl config set worker.hardInputTokens 232000
handoffctl config set session.minAssistantMessages 15
handoffctl config set session.maxAssistantMessages 80
handoffctl config set session.minUserTurns 2
handoffctl config set session.maxAssistantCalls 95
handoffctl config set concurrency.default 1
handoffctl config set quotaPause.timezone "Asia/Shanghai"
handoffctl config set quotaPause.defaultDailyResetTime "00:00"
```

配置文件默认在 `~/.handoffctl/config.json`；可用环境变量 `HANDOFFCTL_HOME` 改状态目录。

### 2) 写任务书并派发

任务书由**主控自己**按上一段结果编写，内容应包含：本段目标、已知/待改文件、验收标准、验证命令、边界与禁止事项。

`start` 创建的是**一个新会话**（一个 worker id = 一个会话 = 一个并发单位）。已有会话未达到最低助手消息数时不要另起新会话，应使用下一节的 `continue`。

```sh
handoffctl start --prompt-file ./next-task.md --cwd "D:/work/my-project" --title "step 3" --json
# => { "id": "w-20261230-123456-ab12cd", "state": "queued|starting|running", ... }
```

`prompt` 文件不要包含任何真实密钥、Token、密码或私钥。

### 3) 等待与取结果

```sh
handoffctl wait w-20261230-123456-ab12cd --timeout 30 --json
```

- `waitTimedOut: true`：仍在 `queued / starting / running / handoff_requested`，继续 `wait` 或先做别的事。
- `waitTimedOut: false` 且 `worker.state`：
  - `awaiting_continuation`：本段已结束，但会话还不满足合格最低值（助手 completion 默认需 ≥15 轮，且用户轮数需 ≥2 轮）。**会话没有关闭，仍占用并发槽**。主控验收本段后写下一份任务书，用 `handoffctl continue <id> --prompt-file ./next-task.md --json` 继续同一 thread；
  - `awaiting_supervisor`：会话已满足最低合格值并关闭/释放并发槽（或达到 80 轮 / 95 次调用的轮换上限、出错）。若 `trigger=max_assistant_messages` / `outcomeStatus=session_limit` 且 `session.atMaximum=true`，属于正常轮换：**等当前 turn 完整结束后**主控应开新会话在同一 lane 继续，不截断在途回复，之前的合格记录保留；
  - `paused_quota` / `paused_rate_limit`：**不是失败**，已暂停并保留原会话；
  - `failed` / `stopped`：失败或被停止。

续派同一会话：

```sh
handoffctl continue <worker-id> --prompt-file ./next-task.md --json
# 语义别名（同一会话处于 awaiting_continuation 时）：
handoffctl steer <worker-id> --prompt-file ./next-task.md --json
```

`continue`/`steer` 会在**同一个 app-server 进程、同一个 thread、同一个并发槽**里启动下一段任务（空闲会话用 `turn/start` 继续同一 thread；Codex 的 `turn/steer` 只对活跃 turn 有效）。不会新建 session，也不会让排队的其它 worker 抢占。

`session` 字段可在 `status/result/wait` 中核对：

```json
{
  "session": {
    "assistantMessages": 7,
    "agentMessages": 3,
    "userTurns": 1,
    "calls": 7,
    "minAssistantMessages": 15,
    "maxAssistantMessages": 80,
    "minUserTurns": 2,
    "maxAssistantCalls": 95,
    "qualified": false,
    "belowMinimum": true,
    "atMaximum": false,
    "open": true
  }
}
```

```sh
handoffctl result <worker-id> --json          # 结果摘要、指标、工件路径
handoffctl show <worker-id> handoff           # 读 HANDOFF.md 快照
handoffctl show <worker-id> diff              # 读 artifacts/diff.patch
handoffctl show <worker-id> last-message      # 读最后一条完整模型回复
handoffctl show <worker-id> prompt            # 读当时派发的任务书
```

主控验收建议：**不要只看 `HANDOFF.md` 的自述**，结合 `git diff`、测试输出和实际交付物判断。若 worker 状态是 `awaiting_continuation`，写下一份任务书后 `continue` 同一 id；只有会话已关闭（`awaiting_supervisor` / `failed` / `stopped`）或确实要开始另一个独立会话时才 `start` 新 worker。

### 4) 并发

```sh
handoffctl start --prompt-file ./task-a.md --cwd "D:/work/a" --json
handoffctl start --prompt-file ./task-b.md --cwd "D:/work/b" --json
handoffctl wait <worker-id> --timeout 30 --json
```

默认 `concurrency.default = 1`（**按 lane 计数**；未配置 lanes 时就是默认 lane）。可调：

```sh
handoffctl config set concurrency.default 2
handoffctl config set concurrency.providers '{"pirten": 2}'
handoffctl config set concurrency.models '{"pirten/gpt-6.3-astra": 2}'
handoffctl config set concurrency.sameWorkspaceParallel false
```

超限的工人进入 `queued`，有槽位后自动启动。**`running`、`starting`、`handoff_requested` 和 `awaiting_continuation` 都占用并发槽**：会话低于最低助手消息数时即使 turn 已结束，也不会把槽让给其它 worker。单个 lane 的上限优先级：`lanes.<lane>.concurrency` > `concurrency.providers` > `concurrency.models` > `concurrency.default`。`sameWorkspaceParallel=false` 时同一工作目录（跨 lane 也算）同时只允许一个占用槽的会话。

## 会话合格与轮换口径（官网口径）

官网公布的高通过率口径已固化为默认配置：

```json
{
  "session": {
    "minAssistantMessages": 15,
    "maxAssistantMessages": 80,
    "minUserTurns": 2,
    "maxAssistantCalls": 95
  }
}
```

- **合格条件**：同一会话内 `assistantMessages >= 15` **且** `userTurns >= 2`，助手消息 15~80 轮属于合格区间。
- `metrics.assistantMessages` 按**助手 completion** 累计：每次模型返回一条 assistant 回复 +1，**包括只调用工具、没有可见文本的助手回复**；工具返回（tool result）不算助手消息。实现上与 `thread/tokenUsage/updated` 的次数（`apiCalls`）同步，跨同一 thread 的多个任务段保留。
- `userTurns` 取 `metrics.turnsStarted`（`turn/start` 次数，包含 `continue` 续派和配额恢复时的用户输入），用于满足“用户 ≥2 轮”。
- `metrics.agentMessages` 是 `item/completed` 中 `type=agentMessage` 的可见助手文本条数，**不等于**助手消息轮数；一个 turn 中可能有多轮“助手 tool_call + 工具返回”，最后才出现一条可见文本。
- 一个任务段正常结束（或阈值/软收口结束）后：
  - 不满足合格条件（`assistantMessages < 15` 或 `userTurns < 2`）：状态为 `awaiting_continuation`，**不关闭 app-server、不结束 thread、不释放并发槽**。主控必须用 `handoffctl continue <id> --prompt-file ...` 再派任务激活它；
  - 已满足合格条件且未到轮换上限：正常关闭会话，状态 `awaiting_supervisor`，释放并发槽；
  - 达到轮换上限（`assistantMessages >= 80` 或累计 `calls/apiCalls >= 95`）：**不中断在途 turn、不截断回复**；等当前 turn 完整结束后关闭为 `awaiting_supervisor`，`trigger=max_assistant_messages`、`outcomeStatus=session_limit`、`session.atMaximum=true`。若合格条件已满足则 `session.qualified=true`，之前的合格记录保留。主控应在**同一 lane 新开一个会话**继续，不再 `continue` 该会话。
- 系统指令、有效工具声明、实际工具调用及配对结果由 Codex app-server 会话本身携带，handoffctl 不删除、不改写这些上下文；最终“有效历史”的判定仍以上游为准。任务书、交接单和日志中不得出现真实密钥/凭据。
- 上游「我的质量」页的撤回由用户控制：handoffctl 不会自动撤回或要求撤回已合格会话。按官网说明，撤回后未交付内容永久删除，不新增未通过记录，但已产生的用量仍计入消耗。
- 会话因配额暂停时保留原 thread；恢复后仍使用同一会话和同一 lane，助手消息计数继续累计。
- 守护进程重启时，`awaiting_continuation` 会话仍保留（占用并发槽）；再次 `continue` 会用 `thread/resume` 恢复同一 thread。正在运行的 turn 仍按旧的恢复规则标记，不保证跨重启存活。
- 正常 `stop` 在会话不满足合格最低值时会被拒绝；只有显式 `handoffctl stop <id> --force`（管理员强制关闭）才允许提前关闭。

> 为什么 `continue` 在空闲会话内部用 `turn/start` 而不是协议里的 `turn/steer`：Codex app-server 的 `turn/steer` 要求 `expectedTurnId` 必须匹配**当前活跃 turn**；`awaiting_continuation` 是一个已完成的 turn，只能用同一 `threadId` 的 `turn/start` 拉起下一段。对主控语义相同：不换 session、不换并发槽，继续给原会话派任务。

## 多 key / 多账号隔离（lanes）

### handoffctl 如何选择 Pirten

handoffctl 的 `config.json` 不保存 API Key，也不直接选择 Magpie 内部账号；如果新用户在 `setup` 里选择本地保存 Key，则单独存入本机 `~/.handoffctl/secrets.json` 并在启动工人时注入环境变量。它把以下两个字段传给 Codex `app-server` 的 `thread/start`（以及恢复时的 `thread/resume`）：

- `worker.provider` → Codex 配置里的 `model_providers.<id>`；
- `worker.model` → 该 provider 的模型 id。

因此，**一个 Codex `model_provider` 必须只对应一把 key / 一个账号池**。如果你有两把 Pirten key，请分别建两个 Codex provider 和两条 handoffctl lane，而不是让两条 lane 共用同一个 provider。

### 第一步：在 Codex 里准备两个独立 provider

**方式 A：让 Codex 直连两把 Pirten key（最直接、隔离最硬）**

在 `~/.codex/config.toml` 里增加两个 provider（环境变量名只是示例，不要把真实 key 写进仓库或本配置）：

```toml
[model_providers.pirten_a]
name = "Pirten A"
base_url = "https://free.pirten.com/v1"
wire_api = "responses"
env_key = "PIRTEN_A_API_KEY"
requires_openai_auth = false

[model_providers.pirten_b]
name = "Pirten B"
base_url = "https://free.pirten.com/v1"
wire_api = "responses"
env_key = "PIRTEN_B_API_KEY"
requires_openai_auth = false
```

在启动 handoffctl 守护进程的 shell 里设置 `PIRTEN_A_API_KEY` / `PIRTEN_B_API_KEY`（不要在聊天、仓库或日志里出现它们的值）。如果修改了环境变量，需要先 `handoffctl daemon stop` 再让 CLI 自动拉起新守护进程，新的工人进程才能继承。

> 具体 `base_url`、`wire_api`、是否需要 `requires_openai_auth`、以及模型 id（如 `gpt-6.3-astra` 还是带前缀）请按你当前可用的 Codex provider 配置照抄并核对。也可以继续走 Magpie（方式 B）。

**方式 B：仍走 Magpie，但在 Magpie 里为每把 key 建独立 provider**

在 Magpie 中分别创建两个自定义 provider（例如 `pirten_a`、`pirten_b`），每个只填一把 Pirten key（不要把它们合并进同一个账号池，否则 Magpie 可能把某个会话切到另一把 key）。然后在 Codex 里为它们各建一个指向本地 Magpie 网关的 `model_providers` 条目。此时模型字符串应带各自 Magpie provider 前缀，例如 `pirten_a/gpt-6.3-astra` / `pirten_b/gpt-6.3-astra`（以 `magpie models` 实际列出的为准）。

### 第二步：在 handoffctl 配置两条 lane

```sh
handoffctl config set lanes '{
  "A": { "provider": "pirten_a", "model": "gpt-6.3-astra", "concurrency": 1 },
  "B": { "provider": "pirten_b", "model": "gpt-6.3-astra", "concurrency": 1 }
}'
```

（如果走 Magpie 且模型是带前缀的，把 `model` 换成 `pirten_a/gpt-6.3-astra` / `pirten_b/gpt-6.3-astra`。）

派发时必须显式指定 lane：

```sh
handoffctl start --lane A --prompt-file ./task-a.md --cwd "D:/work/a" --json
handoffctl start --lane B --prompt-file ./task-b.md --cwd "D:/work/b" --json
```

不传 `--lane` 时使用 `default` lane（读取 `worker.provider` / `worker.model`；也可以在 `lanes.default` 里自定义）。传了 `--lane` 又传 `--provider`/`--model` 会报错，避免误改 lane 指向。

### lane 的隔离保证

- worker 创建时固定 `lane`、`provider`、`model`，运行和 `thread/resume` 全过程不改变。
- **A lane 有 worker 因配额暂停时**：
  - 它的原 worker 保留 `threadId`，到 `pausedUntil` 后只恢复它自己的原会话（`thread/resume`）；
  - 新的 A lane 任务保持 `queued`，不会拿到 B 的 key 上执行，也不会创建替代会话；
  - B lane 只执行显式指派给 B 的任务（`--lane B`），调度器不提供自动跨 lane 故障转移/迁移命令。
- `status/result` 的 worker 记录包含 `lane`、`provider`、`model`，便于审计。
- 每个 lane 有自己的并发上限；`concurrency.default` 是**每个 lane** 的默认上限，不是全局总上限。同一工作目录的防并行检查仍是跨 lane 的。
- 运行中不要手动改动 Codex 里 `pirten_a` 的 key/base_url 指向；若改了 provider 配置，旧 thread 的服务端引用可能与账号绑定而失效。

## 工人结果契约

工人一轮只做一个任务：

```json
{
  "id": "w-...",
  "lane": "A",
  "provider": "pirten_a",
  "model": "gpt-6.3-astra",
  "state": "awaiting_supervisor",
  "trigger": "item_threshold | token_threshold | hard_interrupt | timeout | turn_completed | max_assistant_messages",
  "outcomeStatus": "completed | handoff_ready | session_limit",
  "session": {
    "assistantMessages": 40,
    "agentMessages": 9,
    "userTurns": 4,
    "calls": 40,
    "minAssistantMessages": 15,
    "maxAssistantMessages": 80,
    "minUserTurns": 2,
    "maxAssistantCalls": 95,
    "qualified": true,
    "belowMinimum": false,
    "atMaximum": false,
    "open": false
  },
  "metrics": {
    "historyItems": 61,
    "inputTokens": 183240,
    "apiCalls": 40,
    "assistantMessages": 40,
    "agentMessages": 9,
    "turnsStarted": 4,
    "softItems": 82,
    "hardItems": 93,
    "softInputTokens": 200000,
    "hardInputTokens": 232000
  },
  "result": {
    "status": "handoff_ready",
    "summary": "……最后一条回复的脱敏摘要……",
    "changedFiles": ["src/a.ts"],
    "diffStat": "…",
    "handoff": { "exists": true, "path": ".../HANDOFF.md", "excerpt": "…" },
    "artifacts": { "diff": ".../diff.patch", "lastMessage": ".../last-message.txt" }
  }
}
```

### 指标口径

- `historyItems`：Codex app-server `item/completed` 中计入的历史项：`userMessage`、`agentMessage`、`commandExecution`、`fileChange`、`mcpToolCall`、`functionCallOutput` 等；**不含** `reasoning`。可在 `worker.countedItemTypes` 调整。
- `inputTokens`：`thread/tokenUsage/updated` 的最近一次 `last.inputTokens`（包含 instructions/tools/历史）。
- `apiCalls`：`thread/tokenUsage/updated` 事件次数（模型请求次数近似值）。
- `assistantMessages`：助手回复/模型 completion 次数（含只调用工具的助手回复），与 `apiCalls` 同源；用于会话最低/最高轮数闸门。**tool 返回不算助手消息**。
- `agentMessages`：`item/completed` 中 `agentMessage` 的可见文本条数。仅用于观察“有多少条可见助手文本”，不参与会话轮数闸门。
- `userTurns`：`turn/start` 次数（含 `continue` 续派与配额恢复输入）；会话合格要求 ≥2。
- `calls`：与 `apiCalls` 相同，单会话累计调用上限默认 95。

为什么不用 `historyItems` 当助手轮数：一次“助手调用工具 → 工具返回”在上下文里是 **1 条 assistant 消息 + 1 条 tool 消息**（`historyItems` 会把两者及更多内部项都计入），所以 `historyItems` 通常约为助手消息数的 2 倍以上，且用户消息、系统提示、推理/工具项都会影响它。助手限制应按 assistant completion 计，不能按 `historyItems` 或 `agentMessage` 可见文本计。

这些是本地对上游口径的保守估计；**硬阈值留了余量**，但上游若对计数口径有差异，仍以实际错误为准。不要把 82/93 直接改成 100/100。

## 配额暂停与恢复

当 `turn/completed`（或 RPC 错误）表明额度用尽 / 限流时：

1. 工人状态变为 `paused_quota` 或 `paused_rate_limit`，**不写失败结果、不归档旧会话、不新建会话**；
2. 保存 `threadId`，该 lane 保持封锁，不把 A lane 的槽分配给新的同 lane 任务（其他 lane 仍独立）；状态里的 `pausedUntil` 给出恢复时间；
3. 恢复时间的确定顺序：错误文本里的 `resets_at` / `resets_in_seconds` / `retry-after` → 无提示时 quota 使用 `quotaPause.timezone` 的下一个 `defaultDailyResetTime`（外加 `graceSeconds`），rate limit 使用 `transientRateLimitSeconds`；
4. 到点后自动重新排队，使用 Codex `thread/resume` 恢复**同一个会话**，发送“恢复继续”指令；
5. `wait` 在暂停时会返回 `worker.state = paused_quota`，主控可以继续做别的（非受限模型的工作），之后再 `status` / `wait` 查看。

相关配置：

| 键 | 默认 | 说明 |
|---|---|---|
| `quotaPause.enabled` | `true` | 是否启用配额暂停（关闭后遇到 quota 按失败处理） |
| `quotaPause.autoResume` | `true` | 到点自动恢复原会话；`false` 时可手动 `handoffctl resume <id>` |
| `quotaPause.timezone` | `Asia/Shanghai` | 兜底每日复位时间的时区 |
| `quotaPause.defaultDailyResetTime` | `00:00` | 无 reset 提示时的每日复位时间 |
| `quotaPause.graceSeconds` | `120` | 复位后等待的宽限秒数 |
| `quotaPause.maxWaitHours` | `30` | 预计恢复等待超过该值时按失败处理并告诉主控 |
| `quotaPause.transientRateLimitSeconds` | `300` | 普通 429 限流且无 reset 提示时的等待秒数 |

> 同一会话恢复依赖 Codex 的 `thread/resume`。不要在同一段里跨 key 切换（若上游返回的引用与账号绑定，换 key 会导致无效引用）；恢复期间调度器保持原 `threadId`。

## 配置参考

完整默认值见 `src/config.mjs` 的 `DEFAULT_CONFIG`。主要字段：

| 键 | 默认 | 说明 |
|---|---|---|
| `session.minAssistantMessages` | `15` | 合格所需最低助手 completion 轮数 |
| `session.maxAssistantMessages` | `80` | 合格区间上限 / 正常轮换点；达到后在当前 turn 结束后关闭为 `session_limit`，不打断在途回复 |
| `session.minUserTurns` | `2` | 合格所需最低用户轮数；不足时同样不能关闭、继续占用并发 |
| `session.maxAssistantCalls` | `95` | 单会话累计调用硬上限；达到后在当前 turn 结束后轮换，不丢已合格记录 |
| `worker.provider` / `worker.model` | `pirten` / `pirten/gpt-6.3-astra` | Codex `thread/start` 的 `modelProvider` 与 `model` |
| `worker.softItems` / `worker.hardItems` | `82` / `93` | 历史项软/硬阈值 |
| `worker.softInputTokens` / `worker.hardInputTokens` | `200000` / `232000` | 输入上下文软/硬阈值 |
| `worker.maxTurnMinutes` | `30` | 单个工人 turn 超时（中断并兜底交接） |
| `worker.handoffFile` | `HANDOFF.md` | 相对工作目录的交接文件名（禁止绝对路径/`..`） |
| `worker.autoCompactGuard` | `true` | `-c model_auto_compact_token_limit=1000000` + `thread/start.config`，避免 Codex 225K 自动压缩撞上游 |
| `worker.disableInstalledHandoffHooks` | `true` | 设置 `PIRTEN_HANDOFF_SUPERVISOR=1` 跳过现有 `pirten-handoff` 钩子自动续段 |
| `worker.fallbackHandoff` | `true` | 到阈值/超时仍没写交接单时，自动生成脱敏兜底 `HANDOFF.md` |
| `worker.appServerCommand` / `worker.appServerArgs` | 空 | 仅用于测试或自定义 app-server 启动命令；为空时自动发现原生 Codex 可执行文件 |
| `concurrency.*` | 见上 | 并发上限与同目录限制 |
| `lanes` | `{}` | 按 key/provider 隔离的通道：`{ "<lane>": { "provider": "<Codex model_provider>", "model": "<model id>", "concurrency": 1 } }`；启动时用 `start --lane <lane>` |

配置修改立即对**之后启动**的 worker 生效；已启动 worker 使用创建时的配置快照。`start` 时可用 `--min-assistant-messages N` / `--max-assistant-messages N` / `--min-user-turns N` / `--max-assistant-calls N` 为单个会话覆盖默认值（仍会校验 `max >= min` 且 `maxAssistantCalls >= maxAssistantMessages`）。`config set` 的值按 JSON 解析，不能解析则当字符串。

## 守护进程与状态

- `handoffctl start/status/list/wait/result/stop/resume/continue` 会自动拉起常驻守护进程（`daemon run`），通过本地 IPC（Windows 命名管道 / Unix socket）通信。
- 状态目录默认 `~/.handoffctl/`：
  - `config.json`、`daemon.log`、`daemon.json`
  - `workers/<id>/meta.json`、`prompt.txt`（最新一段任务书）、`segments/0001.txt...`（每段任务书）、`result.json`
  - `workers/<id>/artifacts/`：`diff.patch`、`last-message.txt`、`handoff.snapshot.md`、`worker.log`
- 守护进程重启时：`queued` 继续排队，`paused_*` 按 `pausedUntil` 继续恢复，`awaiting_continuation` 保持原状态并继续占用并发槽（之后 `continue` 用同一 thread 重新连接）；**重启时正处在运行中的 worker 会被标为 `failed`**（保留 `threadId` 供排查）。
- 停止守护进程：`handoffctl daemon stop`。查看日志：`handoffctl daemon logs`。

## 安全与隐私

- 源码、配置模板、测试和示例中**不包含任何真实密钥、账号、域名凭据**。
- `setup` 会只读解析 `~/.codex/config.toml` 的 provider 路由字段；经你确认新增 provider 时会先备份再追加 `[model_providers.<id>]`（只含 `env_key` 名称，不含原始 Key）。它不会读取/复制 `auth.json`；`codex app-server` 自己使用其原有配置发请求。
- 若你选择把 API Key 保存到本机，文件在 `~/.handoffctl/secrets.json`（不在仓库、不在 config.json，Unix 权限 0600，Windows 属主目录）；不要把它提交到任何仓库或分享给他人。更推荐在 shell 环境变量中自行设置同名 `env_key`。
- `worker.log`、`last-message.txt`、`diff.patch`、`prompt.txt` 属于本地状态，可能包含你的任务内容与代码，请勿提交到公开仓库（`.gitignore` 已忽略 `.handoffctl/`，但请不要把 `~/.handoffctl` 复制进仓库）。
- 日志和错误消息会对常见凭据格式做遮盖，但不能保证 100% 识别所有自定义格式；不要让任务提示词包含真实凭据，也不要要求工人打印 `.env` 或私钥文件。

## 与 `/harness-ceo` / Harness Anything 的关系

- 两者不在同一层：`harness-ceo` 负责 Harness Anything 的任务生命周期、`ha task`、worktree、委托、验收与合并；`handoffctl` 只是一个受限模型工人的有界执行/交接工具。
- **可以用在 Harness Anything 管理的项目里**：先按 `harness-ceo` 流程创建/复用 `ha task`，把 handoffctl 作为该任务内部的执行工具，并只在任务自己的受管 worktree 里 `handoffctl start --cwd <worktree>`；任务生命周期、验收、评审、合并仍由 `harness-ceo` 负责。若任务契约要求 `ha agent run`，让该 worker 在 worktree 内调用 handoffctl，或先与用户确认把 handoffctl 写入任务计划的执行方式；不要绕过 `ha task` 或自行复制工作树。
- 不要让 handoffctl 工人与 Harness worker 或其他 Agent 同时写同一目录；handoffctl 的同目录锁只覆盖它自己的工人。
- handoffctl 的结果不会自动写入 Harness ledger；如果确需作为某个 `ha` 任务的底层执行器，需要由任务 owner 自行记录产物与验收证据。
- 非 Harness 项目或未被 Harness 管理的独立长任务可独立使用，skills 名称和状态目录不重叠（`~/.handoffctl` vs Harness 数据）。

## 已知边界

- 仅通过 Codex `app-server` 的 stdio JSON-RPC 驱动一个 turn 型工人会话；不自动写下一段任务（由主控通过 CLI 决定）。
- 工人不会自动派生子代理；`historyItems` 口径为本地保守估计（见上）。
- 截止 v0.7.0，本仓库的自动化测试全部使用离线 mock app-server（包括模拟 `/v1/models` 返回）；没有在仓库内附带真实网关集成测试或“智商检测”。
- `setup` 可代为创建并写入 Codex provider；除此之外工作目录/模型/provider 仍需要 Codex CLI 与 `~/.codex/config.toml`（或运行环境）合法可用；如果 `codex app-server` 版本协议变动，需要同步更新 `src/worker-runner.mjs`。
- 本项目是独立本地工具，与 OpenAI / Codex / 任何网关厂商无隶属关系。

## 开发与测试

```sh
npm test
```

测试覆盖：配置校验与脱敏、配额/限流分类与复位时间计算、正常完成、软历史项阈值收口写交接单、软 token 阈值、硬阈值中断 + 兜底交接单、配额暂停后同一 `threadId` 自动恢复、并发排队、多 lane 独立并发、A lane 配额阻塞时新 A 排队 / B 独立执行 / A 恢复同一 thread、**助手消息低于最低值时保持同一 thread/进程并占用并发槽、`continue` 续派、仅 tool-call 的助手 completion 也计入轮数、用户轮数不足 2 时仍保持会话、达到轮换上限 `session_limit` 且不中断在途 turn、守护进程重启后同一 thread 恢复、最低合格值以下拒绝普通 stop**、`setup` 交互向导（单通道 / 双通道 / 无 provider 新用户流程：API Key 不回显、`GET /v1/models` 选模型、追加 Codex provider 与备份、保存本机 secrets、不泄漏密钥字段），以及 Agent 使用的 `setup --non-interactive` 单通道 / 多 lane 配置与参数解析回归。

给主控模型使用的操作规范见 [`SKILL.md`](./SKILL.md)。

## License

MIT
