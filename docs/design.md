# AgentChat 设计文档

人与多个 AI 编码 agent 组成群聊、由 AI 群主统筹解决需求的 Web 应用。

## 1. 已确定的决策

| 主题 | 决策 |
|---|---|
| 成员身份 | 一个模型 = 一个成员；effort 是成员在群内的配置，不单独成为个体 |
| 接入方式 | 优先本地 CLI（Codex CLI / Claude Code / Kiro CLI），API 模型为可选补充 |
| 部署形态 | 后端运行在代码所在机器上，浏览器访问；局域网或内网穿透让同事加入 |
| 人类角色 | 创建者（你）、成员；无访客 |
| 并发写代码 | 群主拆任务并标注只读/写；写任务每个 agent 一个 git worktree，群主合并 |
| 群主介入 | 事件驱动，见第 6 节 |
| 权限 | 每群三档：只读 / 默认（危险操作需审批）/ 完全授权 |

## 2. 总体架构

```
浏览器 (React)  ──WebSocket + REST──▶  后端 (Node.js / TypeScript)
                                          ├─ 群聊服务：消息、成员、@ 路由
                                          ├─ 群主调度器：监控事件、触发群主
                                          ├─ Agent 运行时：每个成员一个会话
                                          │    ├─ CLI 适配器 (ACP / 各家 SDK)
                                          │    └─ API 适配器 + 内置工具集
                                          ├─ Worktree 管理器
                                          ├─ 权限网关：审批、档位
                                          └─ SQLite：持久化
```

技术选型理由：
- **Node.js + TypeScript**：Claude Agent SDK、Codex SDK、ACP SDK 都有 TypeScript 版本，前后端共用类型。
- **SQLite**：单机部署、零运维；多人同时在线的规模（个位数到几十人）完全够用。
- **WebSocket**：消息流、agent 输出流、通知都需要服务器主动推送。
- **React + Vite**：现有原型的交互可以直接迁移成组件。

## 3. Agent 接入

### 3.1 统一适配器接口

所有接入方式实现同一个接口，群聊服务不关心底层是 CLI 还是 API：

```ts
// apps/server/src/agents/adapter.ts（实际实现）
interface AgentAdapter {
  run(req: TurnRequest): AsyncIterable<AgentEvent>;   // 一轮：启动或续接会话、发提示词、流式返回
}

interface TurnRequest {
  runtime: Runtime; model: string; effort: string;
  cwds: string[];             // 第一个是工作目录（通常是该 agent 的 worktree）
  editsAllowed: boolean; writableDirs: string[];
  prompt: string;             // 本轮新的群消息
  systemAppend: string;       // 该成员固定的说明
  resumeId: string | null;    // 运行方式自己的会话 id
  signal: AbortSignal;        // 停止
  budgetUsd: number;
  tools: GroupTool[];         // 群工具
  toolsUrl?: string;          // 同一组工具的 MCP 地址（ACP agent 用）
  approve(req: ApprovalRequest): Promise<{ allow: boolean; message?: string }>;  // 每个需要判断的操作
}

type AgentEvent =
  | { type: 'session'; id: string }
  | { type: 'segment' }                       // 新的一段助手消息
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; id: string; ok: boolean }
  | { type: 'result'; text: string; isError: boolean; costUsd: number; durationMs: number; usageText?: string; budgetExceeded?: boolean }
  | { type: 'error'; message: string; resumeFailed?: boolean };
```

权限请求不作为事件，而是适配器调用 `approve()`，由 runner 按工作区规则、权限档位和群规则决定，需要时发审批卡片并等待。

### 3.2 各接入方式

| 运行方式 | 适配器 | 登录 | 说明 |
|---|---|---|---|
| Claude Code | Claude Agent SDK（TypeScript） | 复用本机 Claude 订阅登录 | SDK 提供流式事件、权限回调 `canUseTool`、会话恢复；群工具是进程内 MCP |
| Codex CLI | `codex app-server`（stdio JSON-RPC，开启 experimentalApi） | 复用本机 Codex 登录 | 审批策略 `untrusted` + 沙箱；群工具是 dynamic tools |
| Kiro CLI | ACP：`kiro-cli acp --agent-engine v2` | 复用本机 Kiro 登录 | v3 引擎在 ACP 下要求另行登录，所以固定用 v2；群工具通过 MCP over HTTP |
| 其他 ACP agent | `AcpAdapter` + `ACP_AGENTS` 里加一条配置 | 各自 | 命令、参数、传模型的参数即可 |
| API 模型（Grok 等） | OpenAI 兼容 Chat Completions + 函数调用 | 密钥放在环境变量里，`data/api-models.json` 只记录变量名 | 文件操作由后端内置工具执行，见 3.3 |

每轮启动一个子进程，结束即关闭。会话由各运行方式自己保存（Claude Code 与 Codex 存在用户目录下，Kiro 由 `session/load` 加载，API 模型存在 `data/api-sessions/`），AgentChat 只记会话 id。

### 3.3 API 模型的内置工具

后端为 API 模型实现一组精简工具，全部限定在成员被授权的目录内：

| 工具 | 作用 | 危险操作 |
|---|---|---|
| `read_file` / `list_dir` / `search` | 读取与检索 | 否 |
| `edit_file` / `write_file` | 修改与新建 | 否（在 worktree 内） |
| `delete_file` | 删除 | 是 |
| `run_command` | 执行 shell 命令 | 白名单外为是 |

路径相对工作目录解析。每次调用都以 Claude Code 的工具名（Read、LS、Grep、Write、Edit、Bash）交给群的 `approve()`，所以 API 模型和其他运行方式走同一套规则：worktree 内的读写自动放行，主目录写入被拒绝并提示改 worktree，工作区外的路径需要批准，删除按 `rm` 判断。

### 3.4 成员与模型目录

```ts
interface AgentModel {
  id: string;          // 群内显示名：'claude-opus-5.5'、'codex-6.2-sol'、'grok-4.7'
  model: string;       // 传给运行方式的模型 id；Kiro 的 'kiro'（auto）为空
  runtime: Runtime;    // 'claude-code' | 'codex' | 'acp:<agent>' | 'api:<name>'
  efforts: string[];   // 空数组表示不能选 effort
  defaultEffort: string;
  note?: string;       // 例如 Kiro 的 '2.70x credits'
}
```

每个目录项只有一种运行方式。同一个模型能从多处使用时分成不同成员，名字不重复：Kiro 里和 Claude Code 重名的模型加前缀 `kiro-`。后端启动时探测本机已安装且已登录的 CLI；不可用的运行方式在拉人入群时显示原因。探测失败如果不是「没有安装」，打开「添加成员」时最多每分钟重新探测一次。成员表记录 `runtime`（v7 迁移），已经入群的成员不依赖目录，运行方式不可用时在群里提示一次。

### 3.5 实现记录（M6）

- **群工具。** Claude Code 用进程内 MCP；Codex 用 dynamic tools；ACP agent 用每轮一个随机地址的 MCP（streamable HTTP，无状态，只接受本机连接，回合结束即失效）；API 模型用函数调用。Codex 和 ACP 的工具列表在会话开始时就固定了，所以非 Claude 成员总是拿到全部四个工具，仅群主可用的工具对其他成员调用时报错。
- **没有 MCP 的 agent。** Kiro 访问自己的服务端检查失败时，会发 `_kiro.dev/mcp/governance_disabled`（`apiFailure: true`），然后忽略所有 MCP 服务器；检查成功时 MCP 正常（实测 grok-4.7 通过 MCP 更新了任务看板）。前一种情况下，提示词里附上「文字调用」说明：在回复末尾写 ```` ```agentchat ```` 代码块，每行一个调用（工具名 + JSON 参数）。runner 在回合结束后按该成员的工具集和参数校验执行，执行情况记入这条回复的工具列表，失败原因发到群里供它下一轮看到。
- **ACP 权限请求。** 按工具 kind 映射：execute → Bash（命令），edit/delete/move → Write/Edit（路径），read/search → Read/Grep，fetch → WebFetch。只选 `allow_once` / `reject_once`。只有 kind 为 other、名称里同时出现 `agentchat` 和群工具名的调用才算群工具、免审批；最初按标题包含 `update_task` 判断，Kiro 用 grep 搜「task」时被误放行，已改。Agent 常在后续的 `tool_call_update` 里才给出参数，所以 runner 允许同一 id 的工具调用再报一次，用新的参数更新显示。
- **Codex 命令。** 审批请求里的 `command` 是完整调用的 POSIX 引号拼接（如 `"C:\\…\\pwsh.exe" -Command '…'`，脚本里的 `'` 写成 `'"'"'`），先按 shell 规则拆词、取出 `-Command` / `-lc` 后面的脚本，再交给命令分类器。Codex 常在测试后加 `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`，分类器因此学会了跳过控制结构、只判断里面的命令。
- **Codex 改文件。** 有 apply_patch 的模型产生 fileChange 审批，按路径判断。实测用自定义 provider 的模型没有 apply_patch（`include_apply_patch_tool`、`features.apply_patch_freeform` 都无效），会改用 PowerShell 脚本或用户 MCP 里的编辑工具；前者按「不认识的命令」审批，后者通过 `mcpServer/elicitation/request`（`_meta.codex_approval_kind = mcp_tool_call`）交给群审批。用户 MCP 无法通过 `config` 覆盖整体关闭（`mcp_servers = {}` 是合并而不是替换），所以不关闭，和 Claude Code 一样逐个审批。
- **拒绝原因。** Claude Code 和 API 模型能直接看到；Codex 的拒绝没有原因字段，原因通过 `turn/steer` 追加给模型；ACP 只能让工具失败。
- **用量。** Claude Code 报美元；Codex 报 tokens（第一次 `thread/tokenUsage/updated` 的 total − last 作为基线，避免续接会话时把历史算进去）；Kiro 在 `_kiro.dev/metadata` 里报本轮 credits。只有美元计入群预算。
- **调试。** `AGENTCHAT_RPC_TRACE=<目录>` 记录 Codex / ACP 的全部 JSON-RPC 消息。

## 4. 数据模型

```
User        id, name, role(owner|member), password_hash, disabled_at?, last_seen_at?
Session     token_hash, user_id, expires_at
Invite      code, kind(join|reset), user_id?, created_by, expires_at, used_by?, revoked
Setting     key, value          （lan_share 等）
Workspace   id, name, created_by
WorkspaceDir id, workspace_id, path, is_git_repo
Group       id, workspace_id, name, owner_member_id, state, permission_tier, budget_usd
Member      id, group_id, kind(human|agent), user_id?, model_id?, effort?, runtime?, session_id?
Message     id, group_id, sender_member_id, kind(text|system|tool|approval|handoff), body, mentions[], created_at
Task        id, group_id, title, assignee_member_id, mode(read|write), state(todo|run|stuck|done), worktree_id?
Worktree    id, group_id, member_id, dir_id, path, branch, base_commit, state(active|merging|merged|abandoned)
Approval    id, group_id, member_id, action, detail, state(pending|approved|denied), decided_by?
Notification id, user_id, group_id, kind, body, read
```

- `Group.state` 取值：`idle` / `running` / `need-user` / `done`，由调度器根据事件计算，驱动群列表的状态显示。
- `Message.mentions` 在写入时解析，同时用于路由和 @ 通知。
- 群聊上下文：每个 agent 的 CLI 会话自己保存对话历史；新消息只把"自该 agent 上次发言以来的群消息"作为增量发给它，避免每次重发全量历史。

## 5. 消息路由

1. 消息写入后解析 `@`：
   - @ 了 agent → 唤起这些 agent（并行）。
   - @ 了人类 → 给对方发通知，群状态转为 `need-user`。
   - 人类发言且没有 @ 任何人 → 交给群主。
   - agent 发言且没有 @ 任何人 → 进入"无人认领"检测（第 6 节）。
   - `@all` / `@所有人`：
     - **人类发**：所有人类收到通知，所有 AI 都被唤起并各自回复。各 AI 回复后照常走"无人认领"，群主可能再被叫来汇总一次。
     - **AI 发**：只是公告。所有人类收到通知，其他 AI 只有被点名时才唤起，否则每个 AI 都要回一句"收到"。
     - `all` 和 `所有人` 是保留名，用户和 AI 角色都不能用。
2. 同一 agent 正在运行时收到新的 @，消息排队，当前回合结束后送达；人类可以点"中断"立即打断。
3. agent 之间可以互相 @，实现交接；交接消息在界面上显示为"交接给 X"。

## 6. 群主调度

群主是一个普通 agent 成员（默认是第一个加入的 AI，创建者可随时更换）。调度器本身是确定性代码（`apps/server/src/agents/runner.ts`），只负责**何时唤起谁**，决策由群主做。

| 事件 | 触发条件 | 动作 |
|---|---|---|
| 人类发需求 | 人类消息没有 @ 任何人 | 交给群主；@ 了 AI 则交给被 @ 的 AI；只 @ 了人类则不唤起 AI |
| 交接 | agent 回复里 @ 了其他 AI | 唤起被 @ 的 AI（计入自主轮次） |
| 无人认领 | 非群主 agent 回合结束，未 @ 任何人，10 秒内无人类发言 | 发系统提示，唤起群主判断下一步；群主自己的回复不 @ 人则视为本轮结束 |
| 失败 | agent 报错或进程退出 | 自动重试 1 次（重试能看到同样的消息）；仍失败则交给群主；被人或群主停止、或单轮预算用尽的不重试 |
| 无输出 | agent 运行中 10 分钟无任何事件（等待审批期间不算） | 发系统提示，唤起群主；群主可用 stop_member 停掉它 |
| 等待人类 | AI 或系统 @ 了人类且之后没有人类发言，或有待审批 | 群状态 `need-user`；30 分钟未处理发一次提醒 |
| 群主卡住 | 群主自身失败或无输出 | @ 创建者 |
| 失控保护 | 无人类发言下 agent 连续 20 轮，或本群花费达到预算 | 停止唤起 agent，@ 创建者；人类发消息（轮次）或提高预算后继续 |
| 完成 | 群主调用 mark_done | 群状态转为 `done`，@ 创建者验收；下一条人类消息重新打开 |

群状态优先级：有待审批 → `need-user`；群主标记完成 → `done`；有 agent 在工作 → `running`；在等人类回复 → `need-user`；否则 `idle`。

### 群工具

群主通过「群工具」维护群状态，不解析回复文本。工具是运行时无关的定义（`GroupTool`：名称、描述、zod 参数、处理函数），每种运行时自己接入：Claude Code 通过进程内 MCP 服务器 `agentchat`，API 模型将来通过函数调用。

| 工具 | 谁能用 | 作用 |
|---|---|---|
| `create_tasks` | 群主 | 在任务看板建任务（标题、负责人、读/写） |
| `update_task` | 群主；成员只能改分给自己的任务 | 改状态（todo/doing/blocked/done）、备注；群主还能改负责人 |
| `mark_done` | 群主 | 标记需求完成，通知创建者验收 |
| `stop_member` | 群主 | 停止一个卡住的 AI 成员 |

两个实测中发现的坑：
- **工具名会被改写。** 本机的 Claude Code 把 MCP 工具以改写后的名字（如 `transform_mcp16`）展示给模型，只保留描述。所以每个群工具的描述以 `【群工具 名称】` 开头，提示词也按这个标记指代工具，而不是按工具名。
- **工具不能延迟加载。** 装了很多插件时，Claude Code 会把 MCP 工具放到 ToolSearch 后面按需加载，模型因此用错过工具。群工具设置了 `alwaysLoad`。

### 提示词

系统提示词只放稳定内容（Claude Code 会为每个会话记录一次系统提示词）。角色、群主是谁、创建者、工作目录、任务看板、职责说明放在每轮的提示里，换群主或改目录后下一轮立即生效。审批卡片折叠进它所属的那条 AI 回复里展示（否则按插入顺序会排在回复之后，被误读成回复之后的新请求）。

## 7. 并发写与 worktree

实现见 `apps/server/src/git/worktree.ts`（git 操作）和 `apps/server/src/agents/workspace.ts`（每轮的目录安排）。和最初设想相比改了三点，原因写在后面。

1. **每个 AI 成员在每个 git 仓库都有自己的 worktree**，第一次轮到它时创建：路径 `~/.agentchat/wt/<群 id 前 8 位>/<成员名>/<序号>-<仓库名>`（M9 起在任何项目目录之外，避免读到无关的 CLAUDE.md），分支 `agentchat/<群 id 前 8 位>/<成员名>`。不区分读写任务，所有 agent 都在自己的 worktree 里工作，主目录对它们只读。
2. **每轮开始**：worktree 干净且没有未合并的提交时，快进到主目录当前的 HEAD，agent 总是从大家已合并的最新代码开始。
3. **每轮正常结束**：后端提交 worktree 里的全部改动（作者是该 AI，提交标题优先用它本轮处理的任务标题），先把主目录的新提交合并进 worktree，再把主目录快进到 worktree 的结果。同一仓库的合并串行执行。群里发「🔀 已把 X 的改动合并到 …」。
4. **冲突在 agent 自己的 worktree 里解决**：合并主目录新提交时冲突，就把冲突留在 worktree（不碰主目录），叫回这个 agent，提示里列出冲突文件；它解决后结束本轮，后端完成合并。这一轮的回复先不路由（不唤起它 @ 的人），解决后的回复再路由。两次没解决交给群主，群主自己则通知创建者。
5. **主目录拒绝合并**（通常是创建者在主目录有未提交、且重叠的改动）：不动主目录，改动留在 agent 分支，通知创建者；之后该 agent 任何一轮正常结束都会自动重试。
6. **没正常结束的轮次**（出错、被停止）不合并，改动留在 worktree，面板显示「有未合并改动」，下一次正常结束时一起合并。
7. **非 git 目录**（或本机没有 git、仓库还没有提交）：直接用原目录，同一时间只有一个成员能写。其他成员这一轮对它只读：读取自动放行，写入被拒绝并告诉它谁在写。如果某成员这一轮没有任何可写目录，它以只读方式运行（编辑都要经过权限检查），而不是排队等待，群主因此总能协调或停止卡住的成员。
8. 读工作区内的文件（主目录和本群任何成员的 worktree）不弹审批；写主目录会被拒绝，并提示改 worktree 里的对应文件。

改动的原因：
- **worktree 放在 AgentChat 的数据目录，不放在仓库里**：放在仓库里，测试框架、lint、编辑器会扫到 worktree 里的重复代码。
- **每轮自动合并，而不是群主发起合并**：被人直接 @ 的 AI 没有群主参与，它的改动也必须回到主目录；人看到的主目录始终是最新结果。并发写的隔离发生在轮次期间，冲突在合并时由写代码的 agent 解决。
- **worktree 长期保留并在每轮同步，而不是任务结束就删**：Claude Code 的会话按工作目录保存，固定的 worktree 路径让会话能续接。
- 主目录有顶层 `node_modules` 时，worktree 里会建一个指向它的目录链接（Windows 上是 junction），否则测试跑不起来。`.env` 这类未提交的文件不会出现在 worktree 里。

## 8. 权限

实现见 `apps/server/src/agents/commands.ts`（命令分类）、`permissions.ts`（档位策略）和 `runner.ts` 的 `permit()`。

| 档位 | 行为 |
|---|---|
| 只读 | 读文件、只读命令（ls、cat、git status/log/diff、grep 等）放行；任何修改、其他命令、联网一律自动拒绝，不弹卡片 |
| 默认 | 改自己工作副本里的文件、只读命令、常用开发命令（跑测试、构建、类型检查、`node <脚本>`）放行；危险操作和不认识的命令弹审批卡片 |
| 完全授权 | 所有命令放行；访问工作区以外的文件仍弹卡片 |

**命令分类**：命令按 `&&`、`||`、`;`、`|` 拆段，每段分为 read / safe / unknown / danger，取最严重的一段。命令替换（`$(...)`、反引号）无法逐段判断，算 unknown。
- danger：删除文件（rm、del、Remove-Item…）、`git push`、改写或丢弃历史（reset --hard、rebase、clean、checkout、merge…，提交与合并由 AgentChat 负责）、安装或修改依赖（npm install、pip install…）、联网下载（curl、iwr…）、系统级命令（sudo、taskkill…）。
- unknown：不在任何清单里的程序、嵌套 shell、`node -e`、切到或写到工作区以外的路径。

**权限请求的处理顺序**（每个请求都经过 `permit()`）：
1. 工作区规则：读工作区内文件放行；改自己的工作副本放行；写主目录被拒绝并提示改工作副本；写别人占用的非 git 目录被拒绝。
2. 档位策略，加上本群的「始终允许」规则。
3. 需要人判断时发审批卡片：写明原因（如「删除文件」）和规则（如 `rm`）。按钮为「允许一次」「本群始终允许「rm」」「拒绝」，访问工作区外的路径没有「始终允许」。

- 只有创建者可以审批、切换档位、取消规则、查看操作记录。切到「完全授权」会自动批准待处理的卡片（工作区外的除外），切到「只读」会拒绝它们。
- 除了工作区内的读取，每个经过判断的请求都写入操作记录（审计日志），包括自动放行和自动拒绝的。
- 档位也写进每轮提示，agent 知道哪些事会被拒绝。

实测中发现的坑：
- **Claude Code 必须用 `default` 模式**，不能用 `acceptEdits`：`acceptEdits` 下，Claude Code 会自行批准工作目录内的 rm、mv、cp 等文件命令，绕过档位（实测中 `rm` 没弹卡片就执行了）。改用 `default` 后每次编辑都会问 AgentChat，由第 1 步放行工作副本内的编辑。
- `default` 模式下，Claude Code 会把工作目录内的文件命令也报成「blocked path」；只有确实在所有工作区目录之外的路径才按「工作区外」处理。

## 9. 多用户

- 创建者首次启动时设置密码；成员通过创建者生成的邀请链接加入，使用一次性 token 换取会话。
- 后端默认只监听 `127.0.0.1`；开启"局域网共享"后才监听局域网地址，并在界面上提示当前访问地址。
- 人类成员在群里与 agent 地位相同：可以被 @、可以 @ 别人；但审批与权限设置只属于创建者。
- 所有 agent 以创建者本机账号运行，成员不需要安装任何 CLI。

### 9.1 实现（M7）

- **局域网共享**（`apps/server/src/share.ts`）。主服务始终只监听 `127.0.0.1`。开启共享时，为每个局域网 IPv4 地址各建一个 `http.Server`，把 `request` / `upgrade` 事件转给 Fastify 的主服务器（`@fastify/websocket` 监听的也是主服务器的 `upgrade`），所以路由、钩子、WebSocket 完全一样。
  - 不改成监听 `0.0.0.0`，是为了能在运行时开关，而且默认不触发防火墙提示。
  - 关闭时关掉这些监听，并销毁从这些监听进来的连接，局域网用户立刻断开，本机连接不受影响。
  - 开关状态存在 `settings` 表（v8 迁移），重启后在 `listening` 事件里恢复。
  - 共享期间每分钟同步一次网卡地址（DHCP、换网络）。
  - 按网卡名识别 Hyper-V、WSL、虚拟机、Docker 的虚拟网卡，排到后面并标注。
  - 以 `HOST=0.0.0.0` 启动时视为一直共享，界面里只读。
  - 后端没有构建好的网页（开发模式）时，界面提示先 `npm run build`。
- **链接**。邀请和重置密码共用 `invites` 表（`kind = join | reset`，reset 带 `user_id`），都是一次性的，可撤销，24 小时过期。同一个人只有最新的重置链接有效。`GET /api/links/:code` 让页面在要求输入密码前先确认链接有效，并显示重置的是谁。重置成功后结束这个人的所有会话。
- **账号**。创建者可以停用 / 启用成员（`users.disabled_at`）。停用会删除会话，并以 4401 关闭对方的 WebSocket；之后登录返回「已停用」（只在密码正确时才这样说）。停用的人保留在群里，聊天记录不受影响，但不能被拉进新群。`users.last_seen_at` 在连接打开、关闭时更新。成员加入、停用、启用时广播 `users.changed`。
- **会话**。修改密码、「退出其他设备」会删除除当前会话外的所有会话。Hub 记录每个 WebSocket 属于哪个会话，并关闭其他会话的连接。前端收到 4401 关闭，或接口返回 401 时，回到登录页并说明原因，不再重连。
- **防护**。
  - 登录、改密码：每个 IP 10 分钟内失败 10 次后，暂时拒绝（429）。非本机地址还按用户名计数，本机不按用户名计数，免得别人把创建者锁在外面。
  - 链接兑换、查询：同样按 IP 计数。
  - 写请求（非 GET）如果带 Origin，Origin 的主机必须等于 Host。原因是 SameSite=Lax 把同一主机的其他端口视为同站，Origin 检查把它们挡在外面。WebSocket 原本就做同样的检查。
  - `/mcp/:token` 只接受本机连接，局域网共享不影响它。
- **找回创建者**：`npm run reset-link -- <用户名>` 直接在数据库上生成重置链接。

## 10. 实时通知

- 通知由服务端统一生成：任何一条完成的消息只要 @ 了某个人，就给这个人生成一条通知（发消息的人自己除外）。系统提示和审批卡片也通过 @ 创建者来通知，所以只有这一个入口。
- 通知类型按消息区分：审批（🛡）、完成（✅）、暂停（⏸，失控保护或预算）、出错或卡住（⚠/⏳）、提醒（⏰）、普通 @。
- 左上角铃铛显示未读数，面板列出最近的通知，点击跳到对应群。打开群并读到某条消息时，这条及之前的通知自动标为已读；审批被处理或失效时，它的通知也标为已读。
- 不在看的群来了通知时弹应用内提示；标签页在后台时再弹系统通知。标签标题显示未读消息数。
- 30 分钟提醒每条只发一次，重启后也不会重复（以聊天记录里是否已有提醒为准）。
- 群列表排序：需要介入 → 处理中 → 空闲 → 已完成。

## 11. 里程碑

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| M1 骨架 | 后端 + 前端、workspace/群/成员 CRUD、WebSocket 消息、SQLite | 人类之间能在群里聊天 |
| M2 第一个 agent | Claude Code 适配器、@ 路由、流式输出、工具调用展示 | @claude 能在指定目录改代码并回复 |
| M3 群主 | 调度器、群主指令、任务看板、无人认领检测、失控保护 | 发布需求后群主能分派、追踪并宣布完成 |
| M4 并发写 | worktree 管理、合并流程、目录锁 | 两个 agent 同时改同一仓库，由群主合并成功 |
| M5 权限与通知 | 三档权限、审批卡片、系统通知 | 危险操作被拦截并可在通知中一键审批 |
| M6 扩展接入 | Codex、Kiro（ACP）、API 模型适配器 | 四种运行方式都能在同一个群协作（已实测 Claude Code + Codex + Kiro；API 模型用本地假服务测试） |
| M7 多用户 | 邀请链接、局域网共享 | 同事从另一台电脑加入并 @ agent（已实测：通过局域网地址加入、@claude-haiku-5.5 实时收到回复） |
| M8 自定义 AI 成员 | 成员定义文件（项目 / 工作区 / 全局）、技能、导入导出、@all、改名为 AgentChat | 策划 + 后端开发 + 代码审查三个 AI 成员在一个群里完成需求（已实测）。见 [custom-agents.md](custom-agents.md) |
| M9 群主权限扩展 | 群主拉入 / 创建 AI 成员、模型标签、旁听人类对话（低价模型先判断）、DeepSeek（Claude Code + API）、上下文显示与压缩、worktree 移出项目目录 | 群主拉入后端开发、新建文档成员并写出文档；两个人类的群里闲聊不叫醒群主、提需求时叫醒（已实测）。见 [owner-powers.md](owner-powers.md) |
| M10 实际使用后的改进 | 全部放行档位、审批请求移出聊天、删除群聊、Markdown 渲染、单轮上限可调、subagent 加载 MCP 工具的说明 | 审批区、全部放行、Markdown、预算、删除群聊在单独实例里实测 |

## 12. 风险

- **CLI 接口变动**：各家 CLI 更新频繁。适配器层隔离变化，Codex 和 ACP 适配器各有一个模拟对端的测试（`apps/server/test/fixtures/`），`scripts/probe-*` 用来对照真实 CLI。
- **非美元用量**：Codex 和 Kiro 的 tokens / credits 不计入群预算，只靠 20 轮失控保护和人工停止兜底。
- **Windows 上的 Codex 沙箱**：没有确认 Codex 在 Windows 上的沙箱是否真正限制写入范围。AgentChat 不依赖它：改文件的脚本仍按命令规则审批。
- **上下文膨胀**：长群聊会撑爆单个 agent 的上下文。增量发送群消息；超过阈值时由群主生成阶段小结，新加入或上下文已满的 agent 从小结开始。
- **费用失控**：群预算 + 失控保护；界面实时显示本群累计花费。
- **订阅条款**：用订阅账号做程序化调用需符合各家使用条款，上线前逐一确认。
- **局域网明文**：共享走 HTTP，密码和会话 cookie 在局域网内明文传输。只适合可信网络；跨网络请用带 HTTPS 的内网穿透或反向代理（`AppOptions.secureCookie` 可给 cookie 加 Secure）。
- **DNS 重绑定**：没有校验 Host 头。被重绑定到本机的网页拿不到用户的 cookie，只能访问不需要登录的接口：首次初始化、登录（受限流）、链接（随机码）。所以暂不处理，加入内网穿透域名白名单时再考虑。
