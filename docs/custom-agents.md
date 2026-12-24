# AI 成员角色、模型解耦与技能系统

本文说明 AgentChat 的 AI 角色定义格式、7 个内置角色、角色与模型的彻底解耦机制、四级存储作用域、技能分发以及导入导出方式。

---

## 1. 核心理念：角色是文件，角色与模型解耦

在 AgentChat 中，一个 **AI 角色**（Role）由一份标准 Markdown 文件（YAML frontmatter + 指令正文）定义：
- **定义即文件**：可提交到仓库的 `.agentchat/agents/` 里与团队共享，编辑后下一轮自动生效。
- **角色与模型彻底解耦**：
  - 角色可以不写死某个具体模型名，而是声明**能力档位**（`tier: top | strong | mid | light`），在每台电脑上自动匹配该电脑当前可用的对应档位模型（无论对方装的是 Claude Code、Codex、Kiro、Antigravity 还是 DeepSeek）。
  - 即使某个自定义角色写死了某款模型而当前电脑恰好没装，**在建群 / 添加成员工作台里依然可以把它加入右栏**——卡片会标红提示模型失效，用户在右栏现场下拉改选本机可用模型即可入群（运行时固定按所选 `modelId` 锁死，后续更新 `.md` 正文指令也不会覆盖你的模型选择）。
- **单群专长定制**：同一个通用角色拉入不同群时，可在工作台右栏或群内侧栏「设置」里**快速改名和覆写本群专长说明**（例如把通用 `Git专员` 改为 `客户端Git专员`，说明改为「负责拉取客户端 proto 与策划配置表」），不改动原始 `.md` 文件。

---

## 2. 七个开箱即用的内置角色

位于 `apps/server/builtin/agents/*.md`，全部使用能力档位 `tier`，开箱适配任意已登录的运行时：

| 文件 id | 名称 | 能力档位 | 权限 | 头像 | 定位与专长 |
|---|---|---|---|---|---|
| `captain` | **Captain** | `top` | `read`（只读） | `captain` | 群主：盯住目标、组建团队、分派任务、跟进进度、防止跑偏；自己不写代码 |
| `server` | **服务器开发** | `top` | `write` | `redbean` | 服务端逻辑、接口、数据库、协议生成与后端测试 |
| `client` | **客户端开发** | `strong` | `write` | `orange` | 客户端界面、交互、协议对接、配置读取与客户端测试 |
| `planner` | **策划** | `top` | `write` | `custard` | 整理需求方案、配置表结构、验收标准与文档，对齐前后端口径 |
| `qa` | **测试** | `strong` | `write` | `blueberry` | 编写和运行自动化测试，复现、定位缺陷并验证验收标准 |
| `reviewer` | **代码审查** | `top` | `read`（只读） | `mint` | 只读审查改动，指出缺陷、安全隐患、并发风险与遗漏测试 |
| `git` | **Git专员** | `strong` | `write` | `taro` | 专注 Git 分支管理、规范提交、合并/变基/cherry-pick、冲突排查与发布整理 |

内置角色只读不可直接删改，可通过「复制到…」复制到项目、个人或全局目录按需定制。

---

## 3. 定义文件格式

一个角色对应一个 `<id>.md` 文件（`id` 为不含 `.md` 的文件名，支持字母、数字、中文、`-`、`_`、`.`）：

```markdown
---
name: 后端开发
description: 负责接口、数据库、性能和后端测试
tier: top
# 或显式指定首选与备用模型：
# model: [claude-opus-5.5, codex-6.2-sol]
effort: high
skills: [js-testing]
access: write
avatar: redbean
---

你是资深后端工程师。
- 改接口前先看调用方；新接口写清楚请求和响应示例。
- 每次改完运行相关测试，在回复里贴出结果。
```

### 字段说明

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 否（默认取文件名） | 默认群内显示名，1–32 字符，不含空格或 `@`，不能使用保留名 `all` / `所有人` |
| `description` | 强烈建议 | 一句话专长（单行展示），会注入群主看到的成员名单用于任务分派 |
| `tier` | 二选一（推荐） | 能力档位：`top`（顶级）/ `strong`（强）/ `mid`（中）/ `light`（轻量）；自动匹配目标电脑上该档位可用模型 |
| `model` | 二选一 | 显式指定模型 id，或备用列表 `[modelA, modelB]`（按序取首个可用）；不可用时仍可在工作台现场覆写 |
| `effort` | 否 | 思考力度（如 `low`/`medium`/`high`/`xhigh`/`max`）；不写或模型不支持时回退模型默认值 |
| `skills` | 否 | 启用的技能名称列表，见第 6 节 |
| `access` | 否 | `write`（默认）或 `read`（只读成员，所有档位下硬拦截写入，不建 worktree） |
| `avatar` | 否 | 内置头像 id、Emoji 或 1–2 个字；不填时入群自动分配本群未占用的内置头像 |

> 界面可视化编辑器保存文件时会自动保留不认识的 frontmatter 字段和注释，同时提供「编辑原文」模式直接改 Markdown。

### 内置头像库

定义于 `packages/shared` 的 `AVATARS` 与 `apps/web/src/avatars.tsx`（含动态眨眼/张望/飘浮动画，开启系统「减少动态效果」时自动静止）：

| 分组 | 头像 id |
|---|---|
| 小伙伴 | `captain`（Captain 专用，不自动分配）、`orange`、`redbean`、`mint`、`blueberry`、`custard` |
| 原画 | `persimmon`、`taro` |
| 抽象 | `dot`、`block`、`peak`、`cloud`、`drop`、`star`、`eye`、`flower` |
| 小幽灵 | `ghost`、`boo`、`glow`、`spook`、`sleepy`、`lantern` |

---

## 4. 四级存储作用域与优先级

按覆盖优先级从高到低排列（同名 id 自动高亮标注「被更高优先级覆盖」）：

| 优先级 | 作用域 | 存放路径 | 说明 |
|---|---|---|---|
| 1 | **`project`（项目）** | `<仓库目录>/.agentchat/agents/<id>.md` | 随代码进 Git 团队共享；从主目录读取，不从 worktree 读取 |
| 2 | **`personal`（个人 / 节点本机）** | 已配对节点本机的 `~/.agentchat/agents/<id>.md`（技能在 `~/.agentchat/skills/`；未配对节点时存于 Hub `<data>/users/<userId>/agents/`） | 仅属于本人，桌面端跨群/跨服务器复用；远程节点 AI 保存角色时直接写回自己电脑节点 |
| 3 | **`global`（全局）** | `~/.agentchat/agents/<id>.md`（受 `AGENTCHAT_HOME` 控制） | Hub 创建者的全局角色目录，对全员只读可见（但不会覆盖普通成员看到的内置角色） |
| 4 | **`builtin`（内置）** | `apps/server/builtin/agents/<id>.md` | 随应用发布的 7 个默认角色，只读不可改删 |

> **安全隔离**：Hub 创建者在 `~/.agentchat/agents/` 下如果建了与内置同名的角色（如覆盖 `captain`），仅对自己生效；普通成员视角（以及普通成员 AI 的运行时解析）会自动隔离，始终使用干净的内置版本。

---

## 5. 运行时热刷新与群内覆写

成员入群时会在 `members` 表保存定义引用（`def_id`）、快照（`def_snapshot`，含项目来源目录与是否锁定 `modelPinned`）以及可选的**单群说明覆写**（`members.description`）：

- **每轮开始前自动重读 `.md`**：
  - 指令正文更新 → 在本轮 Prompt 附上 `【你的设定已更新】` 送达模型（即使续接旧会话也立即生效）。
  - 未锁模型且改了不同运行时 → 自动开启新会话并附最近聊天记录，发系统提示告知切换。
  - 若入群时手动改选了模型（`modelPinned: true`）→ 即使 `.md` 里的默认模型在当前电脑不可用，重读 `.md` 时依然只校验文件结构合法性、保留你锁定的模型，绝不误报警告。
  - 若设置了单群专长说明覆写（`members.description`）→ 优先于 `.md` 里的 `description`；群内成员「设置」里清空或点「恢复角色默认」即回归跟随 `.md`。
  - 文件丢失或损坏 → 沿用上次快照继续运行，并在群内发一次提醒。
- **指令送达各运行时的方式**：
  - Claude Code：写入 `systemAppend` 的「你的设定」
  - Codex CLI：写入 `developerInstructions`
  - Kiro / Antigravity（ACP）：注入新会话首条消息开头
  - OpenAI 兼容 API：写入 `system` 消息

---

## 6. 技能系统（Skills）

技能采用与 Claude Code / Codex 兼容的 Agent Skills 目录格式：`<作用域根目录>/skills/<技能名>/SKILL.md`（可附带脚本与参考资料），遵循与角色相同的四级作用域优先级。

仅向角色注入其 `skills:` 列表中显式声明的技能：

| 运行时 | 技能注入方式 |
|---|---|
| **Claude Code** | 动态组装本地插件目录（含 `.claude-plugin/plugin.json` 与指向技能文件夹的链接）并通过 SDK `plugins` 加载，技能名为 `agentchat-skills:<name>` |
| **Codex CLI** | 通过 `skills/extraRoots/set` 注册技能根目录 |
| **Kiro / Antigravity / API** | 在提示词中附上可用技能清单（名称、描述与 `SKILL.md` 路径），由模型按需读取 |

读取技能目录内的文档自动放行（不受工作目录边界限制）；技能里的可执行脚本仍受群权限档位与命令分类器约束。

---

## 7. AI 成员库操作（导入 / 导出 / Claude Code 迁移）

通过左侧导航 **AI 成员** 打开成员库：
- **新建与编辑**：提供常用模板，支持表单可视化编辑与 Markdown 原文编辑，实时展示结构错误与模型可用性提示。
- **复制到其他位置**：可连同该角色引用的技能文件夹一起复制。
- **导出 / 导入 `.md` 与 `.zip`**：导出会自动打包 `agents/<id>.md` 及关联的 `skills/<name>/...`；导入支持上传文件或直接粘贴文本，先执行 `dryRun` 预览（新建 / 覆盖 / 跳过与校验问题）确认后再落盘。
- **从本机 Claude Code 一键导入**：桌面端通过本机 IPC 直接扫描**当前电脑**的 `~/.claude/agents/`（以及项目目录的 `.claude/agents/`），自动映射 `opus`/`sonnet`/`haiku` 档位与只读工具集，无需经由远程 Hub。
