# 项目演进记录

本文记录 AgentChat 从早期单机原型（M1）演进到当前 **Peer-Node-First 节点对等架构（`v0.3.7`）** 的完整历程。架构与设计详情见 [design.md](design.md) 与 [collaboration.md](collaboration.md)。

---

## 一、从「单机工作区」到「统一节点对等」：`v0.2.x` – `v0.3.7`

### `v0.3.7` — 聊天视线区审批体验优化
- **港湾与调度台主题补齐底部审批浮卡**：移除 `Chat.tsx` 对 `crew` 主题 `Deck` 的 `skip={['approval']}` 过滤，权限审批与 AI 提问统一在聊天输入框正上方展示完整命令、原因与操作按钮，同时保留顶部 AI 工位卡快捷入口。

### `v0.3.6` — 双层真人职能说明与群内独立昵称
- **账号级默认职能（数据库 v35）**：`users` 新增 `description` 列；用户在 **设置 › 账号与密码** 设置一次默认职能，Hub 创建者也可在 **团队** 面板替同事维护，跨群自动继承。
- **群内独立昵称 + 本群职能覆写**：建群、邀请同事或入群后（本人与群管理员均可）随时修改真人的本群显示名（如 `A` → `策划A`）与本群说明，永不影响登录账号名；改名发系统通知并事务同步共享资料 `confirmed_by`。
- **全链路透传**：统一注入群主 Prompt 名单、旁听分诊 `TriageInput.people` 与聊天输入框 `@` 补全检索（支持按职能如 `@策划` 检索未改昵称的同事）。
- **CI 改进**：修复 GitHub Actions 流水线并新增 `mac-v*` / `workflow_dispatch` 向已有 Release 补传 macOS 包的支持。

### `v0.3.5` — 角色与模型彻底解耦、群内专长说明覆写
- **模型失效角色可先加入再改选**：拆分 `.md` 文件结构错误（`fileProblems`）与模型不可用问题（`modelProblem`）；默认模型缺失的角色可直接加入双栏工作台右栏，标红提示并在现场改选模型，入群后锁定所选模型，后续更新 `.md` 正文指令不误报不冲掉模型。
- **单群 AI 专长说明覆写（数据库 v34）**：`members` 新增 `description` 列，支持为任意角色型或裸模型 AI 覆写当前群的专长说明（如将内置 `Git专员` 快速改名为 `客户端Git专员` 并定制说明），同步生效于群主 Prompt 与成员自身系统提示。

### `v0.3.4` — 内置 Git 专员、双模式分组导航与 CI 发版解耦
- **内置 `Git专员` 角色**：扩充至 7 个开箱即用的跨运行时能力档位角色（`captain` / `server` / `client` / `planner` / `qa` / `reviewer` / `git`）。
- **双模式个人分组导航（数据库 v33）**：为 `group_folders` 增加色标（`color`）与 Emoji 图标（`icon`）；提供「同屏树形分组（默认）」与「可展开左侧分组栏（自动消歧双字徽标）」两套布局，并优化树形侧栏顶栏紧凑度（移除冗余「全部群聊」块）。
- **GitHub Actions 发版解耦**：OTA 增量包 + Windows 优先独立发布，不被 macOS 队列阻塞。

### `v0.3.3` — 全局默认 + 单群覆写三级预算与轮次体系
- **全局预算与轮次（数据库 v32）**：新增 **设置 › 预算与轮次**（`GET/PATCH /api/settings/group-limits`），集中配置默认群预算、单轮花费上限与自主轮次上限；各群可单独覆写或一键恢复跟随全局（并严格封堵非创建者借「恢复全局」绕过硬上限的权限边界）。
- **账号与密码合入设置页**：`AccountPane` 内嵌至 `SettingsModal` 页签，切换设置子页不再丢失返回路径。

### `v0.3.2` — 统一双栏建群与添加成员工作台
- **一步完成建群**：`GroupModal` 与 `MembersModal` 收敛为同一双栏工作台 `MemberWorkbench`；建群时一次配好群名、分组、权限、多位 AI、指定群主（`ownerIndex`）、邀请同事、各自目录与防护，彻底省去「先建群再逐个拉人」的割裂流程。
- **项目级角色无缝解析**：`POST /api/groups` 与加人接口自动对齐 `recent_dirs` 与同批目录，并在 `DefSnapshot` 持久化项目来源目录避免首轮误报。

### `v0.3.0` – `v0.3.1` — 跨平台 ~2 MB 增量热更新（OTA）
- **Thin-Shell + OTA 分层**：固化 5.5 KB 零依赖引导壳 `boot.cjs`，将主进程、preload、服务端、节点、前端、内置主题与内置角色打包为约 2 MB 的跨平台 `.zip` 增量包；支持 SHA-256 校验、流式防 Zip Bomb、5 秒健康检查与连续 2 次崩溃自动回退。
- **Electron 45 手动重定向下载器**：使用 `net.request` 逐跳校验 HTTPS / 域名白名单、禁带 Cookie 并修复响应流终态与选服页空栏问题，客户端应用内一键热更落地。

### `v0.2.x` — 架构大收口：节点对等、去工作区化与去「我的 AI」
- **去工作区化与默认直接写（数据库 v28）**：废除 `workspaces` 与 `workspace_dirs` 表，所有群统一模型，目录按 AI 成员独立绑定，默认采用 `direct` 直接写模式（按需切换 `worktree` / `branch`），支持 `access: 'read'` 全档位硬只读参考目录与单 AI 自动免 `@` 回复。
- **去「我的 AI」中间层（数据库 v30）**：删除 `my_agents` 表与冗余页面；将默认权限上限、Diff 分享开关与每群预算上限直接沉降到 **我的电脑（`nodes`）**，支持入群与群内按单 AI 覆写；`recent_dirs` 按 `(user_id, node_id, path)` 严格隔离；私有 Diff 门禁在成员移出后 Fail-Closed。
- **节点对等 & 本机优先（数据库 v31）**：
  - 桌面端收敛为单进程本机节点守护（`node.mjs daemon`）+ `window.agentchat.local` 直连 IPC；
  - `local-ui.ts` 拦截静态前端与本机 `~/.agentchat/themes` 直接本地加载，禁用 `/api/*` 跨源 `30x` 重定向；
  - 本机工具检测（含 Antigravity CLI `agy` 与桌面端提示）、模型目录/标签/旁听偏好、飞书 `lark-cli` 文档导入全部下沉节点本机；
  - 多人旁听分诊下沉到群主所在节点（`triage.run` RPC）；
  - 群分组改造成按用户完全隔离的 `user_group_folders`（每人维护自己的分组结构）；
  - 新增 `open` / `passcode` / `invite` 三种团队加入策略与 `spaces.json` 多空间切换器。

---

## 二、早期里程碑归档（M1 – M12e）

- **M1 骨架**：创建者初始化、认证会话、邀请链接、早期工作区、群聊与 WebSocket 实时消息、`@` 路由与桌面通知。
- **M2 第一个 Agent**：统一 `AgentAdapter` 接口与 Claude Code 适配器、流式输出、审批卡片、Markdown 渲染、20 轮失控保护。
- **M3 群主**：确定性调度器 + AI 群主、无人认领/失败重试/无输出监测、进程内 MCP 群工具、任务看板与群预算。
- **M4 并发写**：独立 git worktree 生命周期、每轮自动提交与串行合并、冲突退回原 AI 解决。
- **M5 权限与通知**：权限档位、命令分类器、本群始终允许规则、审计日志与通知中心。
- **M6 多运行时扩展**：Codex CLI（`codex app-server`）、Kiro CLI（ACP）、OpenAI 兼容 API 适配器与内置工具集、MCP 文字调用回退。
- **M7 多用户与局域网共享**：免重启运行时局域网监听（`share.ts`）、账号启停/密码重置链接、限流与 Origin 校验。
- **M8 自定义 AI 成员与技能**：Markdown 角色定义、Agent Skills 分发、成员库导入导出与 Claude Code subagent 转换、`@all`。
- **M9 群主自治与 DeepSeek**：`invite_member` / `create_member`、模型标签、多人旁听分诊、DeepSeek 双通道、上下文用量与压缩/重开。
- **M10 体验打磨**：`bypass` 全部放行档位、过程步骤折叠出聊天、审批区剥离、单轮预算上限、删除群聊、内置 `Captain`。
- **M11 安全、协作与主题**：环境变量脱敏、合并卡片与按行引用 Diff、消息编号精简与 `read_message`、`ask_human` 提问卡、群目标与已定决策、无代码主题系统（5 套内置主题 + 明暗颜色模式）。
- **M12 多机协作雏形**：`AgentHost` 抽象（`LocalHost` / `RemoteHost`）、WebSocket 节点协议、本群分支与 `sparse-checkout`、Electron 桌面客户端、共享群资料与版本确认门禁、四阶段协作流程（随后在 `v0.2.x` 中进一步演进为彻底统一的对等节点架构）。
