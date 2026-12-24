# 节点对等与多机协作架构

> 本文档说明 AgentChat 当前的 **Peer-Node-First（节点对等、本机优先）** 分布式协作架构：Hub 与节点的职责边界、本机优先外壳、WebSocket RPC 协议、目录协作模式与零信任安全模型。

---

## 1. 核心理念：节点对等，而非「主从瘦客户端」

早期版本曾把 AgentChat 拆分为「单人模式（依赖工作区）」和「协作模式（依赖『我的 AI』中间层）」，且连上远程 Hub 后前端页面、主题、工具检测甚至飞书导入都曾依赖 Hub 转发。

在重构后，AgentChat 确立了一条贯穿全工程的铁律：

> **每一个节点本身都是完整、对等的 AgentChat 客户端。只有在某个节点接入某个 Hub 后，Hub 才负责在群聊层面转发消息与指令；除此之外，本地功能一律以节点自己为主。**

这意味着：
1. **无单人 / 协作模式割裂**：所有群聊共用一套数据模型与界面；一台电脑自用就是「本机同时跑 Hub + 本机节点」，多人联调只是「多个节点连入同一个 Hub」。
2. **本机能力永不降级**：无论当前窗口连的是本机服务还是同事的远程 Hub，你的桌面端始终直接在本机完成：
   - 前端静态外壳与本机主题加载（`apps/desktop/src/local-ui.ts`）
   - 本机工具检测（`env-check.ts`：Git、Claude、Codex、Kiro、Antigravity、飞书 CLI）
   - 本机模型目录、模型标签与旁听判断模型偏好（`~/.agentchat/model-tags.json` / `listen-model.json`）
   - 本机 `~/.claude/agents` 子代理读取与角色转换
   - 本机 `lark-cli` 飞书文档拉取（导入后以纯 Markdown 写入群资料，同事绝不借用 Hub 主人的飞书凭据）
3. **本机防护统一沉降到电脑节点**：不再有冗余的「我的 AI」中间层。每台已配对的电脑（`nodes`）维护一份默认安全防护（权限上限、是否共享 Diff、单 AI 每群预算上限）；把 AI 拉进群时自动继承，且支持按单 AI 在入群时或群内「设置」随时覆写。

---

## 2. 系统拓扑与进程模型

### 2.1 桌面端进程结构（`apps/desktop`）

```text
Electron 主进程 (boot.cjs → main.cjs)
  ├─ 协议拦截器 (local-ui.ts)
  │    ├─ 页面 / 静态资源 / themes/*  ──▶ 直接读本机磁盘（最新 OTA 包 + ~/.agentchat/themes）
  │    └─ /api/* & /api/ws            ──▶ 透传到当前选中的 Hub（禁用跨源 30x 重定向防 SSRF）
  ├─ 本机服务子进程 (server.mjs，仅「进入本机」或主持协作时按需启动)
  │    └─ Fastify + SQLite + LocalHost + 局域网监听 (share.ts)
  ├─ 单一本机节点守护进程 (node.mjs daemon)
  │    ├─ 维护唯一一份本机 ModelCatalog 与 ~/.agentchat 配置
  │    ├─ 通过 Electron IPC (window.agentchat.local) 直接响应本机工具/模型/主题/飞书请求
  │    └─ 复用同一进程同时维持到 0..N 个远程 Hub 的 WebSocket 节点连接
  └─ 托盘、系统通知、空间切换器 (join.html)、增量 OTA 更新器 (updater.ts)
```

### 2.2 Hub 与节点的职责分工

| 职责 | Hub（协调中心） | 节点（AI 所属电脑） |
|---|---|---|
| 群聊、消息、任务、共享资料、通知 | ✓ 持久化与广播 | — |
| `@` 路由、排队、无人认领、群预算、自主轮次 | ✓ 调度控制 | — |
| 拼装提示词的「群上下文部分」（历史、名单、目标、任务、资料清单） | ✓ | — |
| 执行群工具（`create_tasks`、`write_doc`、`ask_human` 等） | ✓ | — |
| 准备本机工作目录、worktree / 分支同步、群资料只读镜像 | — | ✓ (`turn.prepare`) |
| 探测本机 CLI 与模型目录、管理本机模型标签与旁听模型 | — | ✓ (`models.updated` / 本机 IPC) |
| 运行 AI 运行时（Claude / Codex / Kiro / Antigravity / API） | — | ✓ (`turn.run`) |
| 执行旁听分诊判断（当群主 AI 在本节点时） | 仅转发 | ✓ (`triage.run`) |
| 权限上限、目录白名单、受保护路径、命令分类裁决 | 仅传递群档位与审批卡片 | ✓ **最终裁决者** |
| 每轮提交、合并到本群分支、按需返回 Diff（仅限主人或开启分享） | 仅展示文件变更统计 | ✓ (`turn.finish` / `diff.get`) |

---

## 3. 执行抽象与 Hub ↔ 节点协议

### 3.1 `AgentHost` 抽象层（`apps/server/src/agents/host.ts`）

`AgentRunner` 不关心某个 AI 是在本机还是远程电脑，它只面向统一的 `AgentHost` 接口编程，由 `RoutingHost` 按 `member.nodeId` 透明分发：
- **`member.nodeId == null`** → `LocalHost`（Hub 本机直接执行）
- **`member.nodeId != null`** → `RemoteHost`（经 `NodeRegistry` 通过 WebSocket RPC 转发到目标节点）

一轮对话拆为两阶段：
1. **`prepare`**：节点准备本地目录、同步分支/副本、写入群资料只读镜像，返回 `TurnDirInfo`（cwd、分支、冲突、可用技能目录等）。
2. **`run`**：Hub 拿到 `TurnDirInfo` 拼出完整 Prompt 后下发 `turn.run`，节点流式回传 `AgentEvent`，回合结束时节点执行 `finish`（提交/合并）并上报统计。

### 3.2 WebSocket RPC 消息协议（`apps/server/src/node/`）

节点配对后通过 `ws(s)://<hub>/api/node/ws`（HTTP Upgrade 头携带 `Authorization: Bearer <nodeToken>`）主动连向 Hub，走带请求 ID 的 JSON-RPC + 单向通知：

| 方向 | 方法 / 通知 | 用途 |
|---|---|---|
| 节点 → Hub | `hello` | 握手上报 `{ protocol, kinds, compactKinds, name }`；协议版本不匹配时由 Hub 拒绝（`4426`）并提示升级 |
| 节点 → Hub | `models.updated` | 本机慢速探测器（如 `agy`）完成或修改模型标签后实时推送最新 `Catalog`（Hub 缓存并在 `ensureModels` 时避免空占位短路） |
| Hub → 节点 | `models.list` / `defs.list` / `defs.read` / `defs.write` / `defs.delete` / `defs.readSkill` / `defs.writeSkill` | 按需查询节点模型目录、读写节点本机 `~/.agentchat/agents/` 个人角色与技能、把群内临时 AI 保存为节点个人 `.md` |
| Hub → 节点 | `dirs.check` | 拉人或改目录时实时校验路径存在性、Git 状态与是否在节点 `allowedDirs` 白名单内 |
| Hub → 节点 | `turn.prepare` / `turn.run` / `turn.abort` / `turn.finish` / `turn.afterFailure` / `turn.release` / `turn.approve` / `turn.lark` | 准备目录、启动/中断回合、提交合并与收尾释放、按需执行单次审批或本机 `lark-cli` |
| 节点 → Hub | `turn.event` / `worktree.save` | 实时透传流式文本、工具步骤、用量与结果事件，同步 worktree 持久化状态 |
| 节点 → Hub | `turn.tool` → Hub 回执 | 远程 AI 调用群工具（参数契约在 `packages/shared` 共享，执行与鉴权在 Hub） |
| 节点 → Hub | `turn.policy` / `turn.audit` / `turn.ask` / `turn.askAbort` | 节点拉取本群策略、上报审计日志，并在本地判定需人工审批时向 Hub 推送审批请求（仅允许 AI 主人决断） |
| Hub → 节点 | `triage.run` / `triage.abort` | 当群主 AI 位于该节点时，由该节点用本机旁听模型执行多人闲聊分诊（严格校验输入长度与回传 `costUsd`） |
| Hub → 节点 | `compact` / `compact.abort` / `trees.measure` / `trees.remove` / `group.remove` / `branches.state` / `branches.op` / `diff.get` | 压缩上下文、查询与清理副本、删群清理、本群分支状态与检出/合并/推送、按权限拉取单个文件 Diff |

**断线与离线行为**：
- 节点离线时，该节点上的 AI 在群内标为离线，不排队盲跑；群主提示词会获知其离线状态。
- 回合中途断线按中断/失败处理，不执行合并，未提交改动保留在本地工作副本中。
- 节点删除或撤销配对后，其关联的 AI 永久失效，**绝不会静默回退到 Hub 的 `LocalHost` 执行**。

---

## 4. 代码目录协作模式

每个 AI 成员可独立绑定多个本地目录（`member_dirs`），各自指定访问权限与写入方式：

1. **直接写（`direct`，默认）**：直接在绑定目录工作，零额外磁盘占用、无自动提交、无跨群写锁；适合日常联调、非 Git 目录、以及希望立刻在 IDE 里看到 AI 实时改动的场景。
2. **独立副本（`worktree`）**：为每个 AI 建独立 git worktree（本机 Hub 与纯 CLI 节点位于 `~/.agentchat/wt/<群前8位>/<成员名>/<序号>-<仓名>`；桌面端连接远程 Hub 时按服务器隔离在 `<应用数据目录>/nodes/<hub-host>/wt/` 下）；每轮开始快进同步主目录，每轮正常结束自动提交并合并回主目录；有冲突时退回该 AI 在自己 worktree 内解决，主目录永不留冲突标记。
3. **本群分支（`branch`）**：为当前群维护一条专用分支（默认取群功能分支名或 `agentchat/<群前8位>/group`），每轮通过 `git update-ref`（带旧值校验）快进分支本身，**开发者主目录完全不动**；多个群可以同时改同一个仓库的不同分支。
   - **稀疏检出（`sparse-checkout`）**：面向大型游戏或 Monorepo 仓库，可指定只检出相对子目录（如 `Assets/Scripts`、`Config`），大幅减少工作副本创建耗时与磁盘占用。
   - **分支收尾操作**：在右侧「本群分支」中，仅 AI 主人可执行 `checkout`（主目录干净时切到该分支运行调试）、`merge`（支持 git ≥ 2.38 无检出 `merge-tree` 合并回目标分支）与 `push`（推送远端并自动提取安全的 PR/MR 链接）。
4. **只读参考（`access: 'read'`）**：可将关联仓库（如客户端 proto/配置表目录）以只读模式挂给服务端 AI；所有档位（含 `bypass`）均硬拦截对该目录及其子目录的写入、删除与 shell 重定向写入。

---

## 5. 零信任安全与隐私边界

当多人连入同一个 Hub 时，AgentChat 遵循「**不信任远程 Hub、不信任其他群成员、不信任模型输出**」的防御原则：

| 防线 | 机制说明 |
|---|---|
| **节点本地最终裁决** | 节点在本地独立强制执行 `allowedDirs` 白名单、`ceiling` 权限上限与 `protectedPaths`（拦截读写 `node.json`、数据库、`updates/`、`updater.json`、`spaces.json` 等）；即使 Hub 下发 `bypass`，也不会突破节点上限。 |
| **审批人隔离** | 远程 AI 的任何审批请求只发给其主人（`agentOwnerId`），其他群成员（甚至 Hub 创建者）无法替别人点「允许」。 |
| **代码 Diff 隐私（Fail-Closed）** | 远程节点 AI 默认 `shareDiff = false`，合并卡片只展示文件名和增删行数；非主人请求 `GET /api/groups/:id/diff` 返回 `403`；该 AI 被移出群后直接返回 `410`，永不 Fail-Open 回退到 Hub 读文件。 |
| **本机外壳防跨源重定向** | `local-ui.ts` 透传 `/api/*` 时禁用自动跟随 `30x` 重定向，防止恶意远程 Hub 借助 `302`/`307` 探测本机回环端口或外泄登录 Cookie。 |
| **飞书与角色隔离** | 桌面端飞书导入固定走本机 `lark-cli`；Hub 的 `/api/lark` 与 `/doc/import` 仅限 Hub 创建者使用。非创建者看不到 Hub 创建者 `~/.agentchat` 对内置角色的全局覆盖。 |
| **节点配对门禁** | 未配对节点时，远程 Hub 网页脚本无法静默扫描本机 `~/.claude/agents` 或写入本机目录。 |
