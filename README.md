# AgentChat

AgentChat 是一个群聊应用。人和 AI 编码 agent（Claude Code、Codex CLI、Kiro CLI、Antigravity CLI，或任意 OpenAI 兼容 API）在同一个群里，由一个 AI 群主拆解需求、分派任务、跟进进度，做完后通知你验收。AI 在各自的 git 工作副本里同时写代码，每轮结束自动合并。

它有两种用法：

- **单人模式**：一个人带一群 AI 做事，所有 AI 在你的电脑上跑，花你的额度。同事可以用浏览器进来聊天。
- **协作模式**：客户端、服务器、策划各自的人和 AI 在一个群里做同一个功能。每个人的 AI 在自己的电脑上跑、改自己电脑上的代码、花自己的额度，审批只发给它的主人。

## 设计理念

- **像带一个团队，而不是盯一个对话框。** 你提需求，群主决定方案、建任务、@ 成员分派；成员交付后群主验收。你只在需要你的时候出场：批准一个危险操作、回答一个问题、最后验收。
- **过程不进聊天。** 每条 AI 回复下只有一行步骤摘要（「🔧 9 步 · 读 4 · 改 2 · 命令 3」），点开才看每一步。群里留下的是结论、交付和决定，人和 AI 都读得快。
- **AI 之间互不踩脚。** 每个 AI 在自己的 git worktree 里改代码，冲突交回写代码的那个 AI 自己解决，主目录里不会出现冲突标记。协作模式下改动合并到本群专用的分支，你的主目录不动，几个群同时改同一个仓库也互不影响。
- **谁的 AI 谁负责。** 群里任何人、甚至别的 AI 的一句话都可能变成你电脑上执行的命令，所以审批只给 AI 的主人，生效的权限取「群档位」和「主人给自己 AI 设的上限」里更严的那个，判断在 AI 所在的电脑上做。代码默认不出你的电脑：别人只看到改了哪些文件、各加减几行。
- **花钱看得见、有上限。** 每条回复显示花费，每个群有预算，每轮有上限，协作模式下每个 AI 在每个群还有主人设的上限。额度用完时不乱重试，等到恢复时间自动继续。
- **定义是文件。** AI 成员（策划、后端开发、代码审查……）的名字、指令、模型、技能都写在一个 Markdown 文件里，可以提交到 git 和同事共用，改了下一轮就生效。
- **外观可以换，但不能带代码。** 主题只有样式和一份布局选择，按钮上的字由 AgentChat 决定，所以装一个别人做的主题不会让「拒绝」变成「允许」。

更完整的设计见 [docs/design.md](docs/design.md)（单人模式）和 [docs/collaboration.md](docs/collaboration.md)（协作模式），开发过程见 [docs/history.md](docs/history.md)。

## 安装

### 准备：AI 命令行工具

AgentChat 不自带模型额度，它调用你已经登录好的命令行工具：

| 工具 | 是否必需 | 说明 |
|---|---|---|
| Claude Code | 必需 | AI 成员复用你运行 `claude` 时的登录和设置（`~/.claude/settings.json`）。桌面客户端自带 Claude Code 的程序，但你仍需要登录过一次 |
| Codex CLI、Kiro CLI、Antigravity CLI | 可选 | 装了且登录过，就会出现在「添加成员」里 |
| DeepSeek | 可选 | 设置环境变量 `DEEPSEEK_API_KEY` |
| 其他 OpenAI 兼容 API | 可选 | 在 `data/api-models.json` 里配置，见下面「运行方式」 |

### 桌面客户端（推荐）

在 [Releases](https://github.com/nethibernate/agentchat/releases) 下载。每个系统都有安装版和绿色版（zip，解压就能用），x64 和 ARM64 各一份：

| 系统 | 安装版 | 绿色版 |
|---|---|---|
| Windows x64 | `AgentChat-<版本>-win-x64-setup.exe` | `AgentChat-<版本>-win-x64-portable.zip` |
| Windows ARM64 | `AgentChat-<版本>-win-arm64-setup.exe` | `AgentChat-<版本>-win-arm64-portable.zip` |
| macOS Apple 芯片 | `AgentChat-<版本>-mac-arm64.dmg` | `AgentChat-<版本>-mac-arm64-portable.zip` |
| macOS Intel 芯片 | `AgentChat-<版本>-mac-x64.dmg` | `AgentChat-<版本>-mac-x64-portable.zip` |

- **Windows 安装版**：双击安装，可以选安装位置，不需要管理员权限。
- **Windows 绿色版**：解压到任意可写的文件夹，运行 `AgentChat.exe`。数据存在同一个文件夹里的 `data` 下，整个文件夹可以拷走或删掉。解压到不可写的位置（比如 `C:\Program Files`）时，数据改存到系统的应用数据目录。
- **macOS 安装版**：打开 dmg，把 AgentChat 拖进「应用程序」。
- **macOS 绿色版**：解压得到 `AgentChat.app`，双击打开。数据和安装版一样存在 `~/Library/Application Support/AgentChat`，因为 macOS 可能把下载来的程序放到一个只读的临时位置运行。

客户端目前没有代码签名：

- Windows 可能弹出「Windows 已保护你的电脑」，点「更多信息 → 仍要运行」。
- macOS 第一次打开会提示「无法验证开发者」。在「应用程序」里右键 AgentChat 选「打开」，或者在「系统设置 → 隐私与安全性」底部点「仍要打开」。还不行的话在终端运行：

  ```bash
  xattr -dr com.apple.quarantine /Applications/AgentChat.app
  ```

客户端里包含完整的 AgentChat 服务，不需要另外装 Node.js。它的特点：

- 关掉窗口后留在托盘（macOS 是菜单栏），AI 照常工作，要你批准时弹系统通知；可以设成开机时启动。
- 数据在系统的应用数据目录（Windows `%APPDATA%\AgentChat`，Windows 绿色版在 exe 旁边的 `data`，macOS `~/Library/Application Support/AgentChat`）。AI 的工作副本不管哪个版本都在 `~/.agentchat/wt/`。
- 能打开 `agentchat://` 邀请链接，能用系统的文件夹选择框选目录。
- 托盘菜单「连接服务器…」可以连到同事主持的 AgentChat，见下面「协作模式」。

macOS 上从 Dock 或 Finder 打开的程序拿不到终端里设置的 PATH，客户端启动时会读一次你的登录 shell 的 PATH，所以装在 Homebrew、`~/.local/bin` 等位置的 `codex`、`kiro-cli` 也能找到。

### 从源码运行

需要 Node.js 22 及以上（使用内置的 `node:sqlite`）。

```powershell
npm install
npm run dev
```

打开 http://localhost:5173 。第一次打开时设置创建者账号。

- 后端在 http://127.0.0.1:8787 ，数据在 `data/agentchat.db`，启动时自动升级表结构。
- 开发模式下网页由 Vite 提供，只在本机能用。要给局域网里的同事用，先构建再启动：

  ```powershell
  npm run build; npm start
  ```

## 部署

### 一个人用

装桌面客户端，或者从源码 `npm run dev`，就够了。所有 AI 在你的电脑上跑。

### 让同事用浏览器加入（单人模式）

AI 都在你的电脑上跑，花你的额度，同事只需要浏览器。

1. 用构建好的版本启动（开发模式的网页只在本机能用）：`npm run build; npm start`。桌面客户端本身就是构建好的版本。
2. 左侧导航 **团队 → 局域网共享** 打开。服务会在局域网地址上监听，例如 `http://192.168.1.20:8787`，不用重启。Windows 第一次开启时允许 Node.js 访问「专用网络」。
3. 同一个面板 **生成邀请链接**，发给同事。链接 24 小时有效，只能用一次。
4. 同事打开链接设置用户名和密码，你在群顶部点「添加成员」把对方拉进来。

局域网里是 HTTP 明文。跨网络使用时，在前面放一个带 HTTPS 的反向代理或内网穿透，不要直接把端口暴露到公网。

### 主持协作（协作模式）

协作模式里有一台电脑当 **Hub**：存聊天记录、群资料、审批和账号。每个人的 AI 在自己电脑上运行（这台电脑叫一个 **节点**），通过 WebSocket 连到 Hub。

- **Hub**：任意一台大家都能访问的电脑，按上一节打开局域网共享，或者放在服务器上用 `HOST=0.0.0.0` 启动。Hub 不需要能看到任何人的代码。
- **同事装了桌面客户端**：打开邀请链接（`agentchat://` 链接会直接唤起客户端），或在托盘菜单「连接服务器…」里填 Hub 地址。登录后在「我的 AI → 我的电脑」点 **连上这台电脑**，客户端就作为节点连上这个 Hub，选目录时会自动放行。
- **同事没装客户端**：用浏览器加入，再在自己电脑上用源码跑节点。在「我的 AI → 我的电脑」生成配对码，然后在那台电脑的 AgentChat 代码目录里：

  ```powershell
  npm run node -w @agentchat/server -- pair http://192.168.1.20:8787 7KQ2-M9XD
  ```

  ```powershell
  npm run node -w @agentchat/server -- allow D:\game\client
  ```

  ```powershell
  npm run node -w @agentchat/server
  ```

  节点只让 AI 用 `allow` 过的目录，配置在 `~/.agentchat/node.json`。`disallow` 收回，`status` 查看。

### 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | `8787` | 服务端口 |
| `HOST` | `127.0.0.1` | 监听地址。设成 `0.0.0.0` 时一直对外共享，界面里不能关 |
| `AGENTCHAT_DB` | `data/agentchat.db` | 数据库文件 |
| `AGENTCHAT_HOME` | `~/.agentchat` | 全局 AI 成员、技能、安装的主题 |
| `AGENTCHAT_NODE_HOME` | `~/.agentchat` | 节点的配置和工作副本 |
| `DEEPSEEK_API_KEY` | 无 | 启用 DeepSeek 模型 |
| `AGENTCHAT_RPC_TRACE` | 无 | 把和 Codex / Kiro 之间的每条消息记到这个目录，排查问题用 |

密钥只放在环境变量里，AI 跑的命令看不到这些变量。

### 备份与升级

- 要备份的是数据库文件（默认 `data/agentchat.db`，桌面客户端在应用数据目录）和 `~/.agentchat/`。AI 的工作副本（`~/.agentchat/wt/`）可以随时重建，不用备份。
- 升级：装新版客户端，或 `git pull` 后重新 `npm install; npm run build; npm start`。启动时自动升级表结构。
- **数据在哪，跟着哪种版本走**：
  - 安装版：数据在系统的应用数据目录（Windows `%APPDATA%\AgentChat`，macOS `~/Library/Application Support/AgentChat`），装新版不会动它。
  - Windows 绿色版、解压出来的程序：数据在 `AgentChat.exe` 旁边的 `data`，解压到新文件夹就是一套新数据。
- **用绿色版当 Hub 时**，升级前先退出 AgentChat，把旧的 `data` 文件夹拷进新版本的目录，再启动。不拷的话新版会建一个空库：账号、群和邀请链接都不在，原来的成员会一直提示「用户名或密码不对」。上次用的 `data` 文件夹不记得在哪的话，就找上一次运行的那份程序旁边的 `data`。

## 使用

### 单人模式：一个人带一群 AI

1. **建工作区**：选你的项目目录（git 仓库最好，AI 才能并行写代码）。
2. **新建群聊**：选群主，默认是自带的 **⚓ Captain**。它只读、不写代码，负责拆需求、拉人、分派、验收。
3. **提需求**：直接说要做什么。没有 `@` 任何人的消息交给群主；`@某个 AI` 就由它回复；`@all` 让每个 AI 都回复。
4. **跟进**：右侧「任务与目标」看任务看板和群目标，「成员」看每个 AI 在做什么、花了多少、上下文用了多少。每条 AI 回复下的步骤摘要点开能看每一步。
5. **处理你该处理的**：待批准的操作、AI `@` 你的问题会让群显示「需要你处理」，并弹通知。
6. **验收**：群主确认做完后把群标为「已完成」并通知你；再发消息会重新打开。

**AI 成员**：左侧导航 **AI 成员** 打开成员库，从模板（策划、前端、后端、测试、代码审查、文档）新建，或直接写 Markdown 文件：

```markdown
---
name: 代码审查
description: 只读审查改动，指出缺陷、风险和遗漏的测试
model: codex-6.2-sol
effort: ultra
access: read
---
你负责代码审查。先 git diff 看本次改动，再分级列出问题……
```

文件放在仓库的 `.agentchat/agents/`（提交到 git 和同事共用）、工作区目录或 `~/.agentchat/agents/`，改了下一轮生效。详见 [docs/custom-agents.md](docs/custom-agents.md)。群主也可以自己拉成员、新建成员，见 [docs/owner-powers.md](docs/owner-powers.md)。

**权限档位**（群顶部的盾牌图标）：

| 档位 | AI 可以直接做 | 需要你批准 |
|---|---|---|
| 只读 | 读文件、只读命令 | 其他一律拒绝 |
| 默认 | 改自己工作副本里的文件、只读命令、跑测试和构建 | 删除文件、git push、改写历史、安装依赖、联网下载、不认识的命令 |
| 完全授权 | 所有命令 | 访问工作区以外的文件 |
| 全部放行 | 所有操作 | 不再询问 |

审批卡片上可以「允许一次」「本群始终允许」或「拒绝」，30 分钟没处理视为拒绝。「群权限 → 操作记录」列出所有判断过的操作。

**写代码**：每个 AI 在 `~/.agentchat/wt/` 下自己的 git worktree 里改，每轮结束自动提交并合并回主目录，群里出现一张合并卡片，点开看每个文件的改动。冲突交回写代码的 AI 自己解决。你在主目录有没提交的改动和 AI 的重叠时，合并会暂停并通知你。

**花费**：每条回复显示花费。每个群默认预算 $20、单轮上限 $5，群顶部点「调整」修改，填 0 表示不限。额度用完时 AI 等到恢复时间自动继续。

### 协作模式：几个人带各自的 AI 做一件事

1. **准备我的 AI**：左侧的「我的 AI」里新建，选一个角色（AI 成员库里的定义），绑定你电脑上的目录，设好权限上限、是否分享代码改动、每个群最多花多少。大仓库可以填「只检出这些目录」（例如 `Assets/Scripts, Config`），工作副本只放这些目录。
2. **建协作群**：左侧切到「协作群」，点「新建协作群」。协作群不属于任何工作区。已有的单人群也可以在「⋯ → 转成协作群」。
3. **拉人、拉 AI**：把同事拉进群，每个人打开这个群，点群顶部的机器人图标「拉我的 AI 进群」（或左侧「我的 AI」），在自己的 AI 旁点「拉进「群名」」，为每个目录选分支方式：
   - **本群分支**（git 仓库默认）：AI 在本群专用的分支（例如 `feature/login`）上改，你的主目录不动。同一个 AI 可以同时在几个群，各改各的分支。
   - **跟随主目录**：直接改主目录。非 git 目录只能用这种，同一时间只能有一个群这样用。
4. **群主可选**：协作群最多一个群主，也可以没有。没有群主时只有被 `@` 的 AI 回复。别人的 AI 只有它的主人能设为群主。
5. **对齐**：右侧「资料」放各方共用的协议、需求、测试用例。AI 看不到别人的代码，靠资料对齐。资料被人确认后，群主才进入下一阶段；确认过的资料又被改了会标红。
6. **合并回主线**：右侧「本群分支」列出各仓库的本群分支。任务做完后，主人可以在自己电脑的主目录切到这个分支，或把它合并到 develop。有冲突就不合并，什么都不改。
7. **清理**：「工作副本」显示每个副本占了多少空间，可以清理。没提交的改动先提交到 AI 的分支，下一轮会重新检出。

协作模式下的规则：

- 每个人的 AI 只改它主人电脑上的目录，用它主人登录的 Claude / Codex，花它主人的额度。能选哪些模型也由各自电脑上装好的工具决定，Hub 只转发，不替别人管模型。
- 审批只发给 AI 的主人。生效的权限取群档位和主人设的上限里更严的那个。
- 代码默认不离开你的电脑：群里只看到改了哪些文件、各加减几行。主人在「我的 AI」里勾上「合并后把 diff 发到群里」，群里才看得到具体改动。
- 你的电脑离线时，你的 AI 在群里显示不在线，不会排队执行。

设计细节见 [docs/collaboration.md](docs/collaboration.md)。

### 支持的 AI

| 运行方式 | 怎么接入 | 用量显示 |
|---|---|---|
| Claude Code | Claude Agent SDK，复用 `claude` 的登录 | 美元 |
| Codex CLI | `codex app-server` | tokens |
| Kiro CLI | `kiro-cli acp`（Agent Client Protocol） | credits |
| Antigravity CLI | `agy` 的 ACP 模式 | tokens |
| DeepSeek | 设置 `DEEPSEEK_API_KEY` | 美元 |
| 其他 OpenAI 兼容 API | `data/api-models.json` | tokens |

`api-models.json` 的格式：

```json
[{ "name": "grok-4", "baseUrl": "https://api.x.ai/v1", "apiKeyEnv": "XAI_API_KEY", "model": "grok-4", "provider": "xAI" }]
```

启动时检测本机装了哪些 CLI，没装或没登录的在「添加成员」里显示原因。所有运行方式走同一套权限和审批。AI 回复「Not logged in」时，先在终端确认 `claude` 能正常对话，或运行 `node scripts/probe-claude.mjs`（约 $0.1）。

## 主题开发

外观由主题决定。每个人在 **设置 › 外观** 里选自己的主题和浅色 / 深色，创建者可以设默认主题、安装别人做的主题。内置五个：港湾（默认）、飞书风、调度台、明窗、夜航。

一个主题是一个文件夹，**不含任何代码**：

```
mint/
  theme.json      名字、作者、布局选择、可选项
  theme.css       所有视觉样式
  preview.png     设置里的缩略图（可选）
  fonts/…         字体、图片（可选）
```

`theme.json` 决定每个区域用哪种放法：

```json
{
  "id": "mint", "name": "薄荷", "version": "1.0.0", "author": "你的名字",
  "scheme": "light", "modes": ["light", "dark"],
  "layout": {
    "groupList": "conversations", "groupHeader": "crew", "messages": "bubbles",
    "attention": ["crew", "inbox"], "inspector": "tabs", "tasks": "lanes", "statusBar": false
  }
}
```

`theme.css` 主要是覆盖 `--ac-*` 变量，没写的保持默认：

```css
:root { --ac-canvas: #EEF4F1; --ac-accent: #10A37F; --ac-accent-soft: #DDF3EC; }
[data-mode="dark"] { --ac-canvas: #121A17; --ac-accent: #2BC49B; }
```

**做一个主题**：

1. 复制 [docs/themes/example/](docs/themes/example/)（只改颜色的最小例子）或 `apps/web/themes/` 里最接近的一个，改 `id` 和文件夹名。
2. 放进 `~/.agentchat/themes/` 直接编辑，刷新页面就能看到效果。
3. 先改颜色变量，再针对具体区域写样式。有审批、有提问、AI 正在工作、窄屏（1200px 和 760px 以下）、浅色和深色都看一遍。
4. 打成 zip，创建者在 **设置 › 外观 › 安装主题（.zip）** 安装。

**安全限制**：主题只能有 `.json .css .md .txt` 和图片、字体；`theme.css` 不能 `@import`，`url()` 只能指向主题自己的文件；不能改「允许 / 拒绝」等按钮上的字；只有创建者能安装。主题包最大 4 MB、64 个文件。这些限制防止主题把界面上的内容发出去，或把「拒绝」伪装成「允许」。

所有布局取值、变量和可以写样式的 class 见 [docs/themes.md](docs/themes.md)。

## 开发

```
packages/shared   前后端共用的类型
apps/server       服务端：Fastify + SQLite（node:sqlite）+ WebSocket，AI 运行时、权限、git 合并、节点
apps/web          网页：Vite + React
apps/desktop      桌面客户端：Electron，内嵌服务端，托盘、通知、协作节点
```

```powershell
npm run dev
```

```powershell
npm test
```

```powershell
npm run typecheck
```

`npm test` 跑服务端的全部测试，用模拟的 AI，不花钱。单个文件：在 `apps/server` 里 `node --import tsx --test test/myagents.test.ts`。

**打包桌面客户端**：在 `apps/desktop` 里，Windows 上 `npm run dist`，Mac 上 `npm run dist:mac`，产物在 `apps/desktop/dist/`。每次都打出安装版和绿色版，x64 和 ARM64 各一份（另一种 CPU 的 Claude Code 程序由 `scripts/claude-cli.mjs` 下载）。不想在本机打包时，在 GitHub 的 Actions 里手动运行「Desktop app」，或推送 `v*` 标签，Windows 和 Mac 的八个包会一起打好；推标签时还会附到 Release 上。

文档：

- [docs/design.md](docs/design.md)：整体设计
- [docs/collaboration.md](docs/collaboration.md)：协作模式
- [docs/custom-agents.md](docs/custom-agents.md)：AI 成员的定义文件
- [docs/owner-powers.md](docs/owner-powers.md)：群主能做什么
- [docs/themes.md](docs/themes.md)：主题
- [docs/history.md](docs/history.md)：各个里程碑做了什么

