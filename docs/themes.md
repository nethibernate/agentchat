# 主题

AgentChat 的外观由主题决定。每个人在 **设置 › 外观** 里选自己的主题，创建者可以给没选过的人设一个默认主题，也可以安装别人做的主题。

一个主题就是一个文件夹，里面只有样式和一份布局选择，**不含任何代码**：

```
mint/
  theme.json      名字、作者、布局选择、可选项
  theme.css       所有视觉样式
  preview.png     设置里的缩略图（可选）
  fonts/…         字体、图片（可选）
```

最小的例子在 [themes/example/](themes/example/)：只改了几个颜色，二十来行。

## 内置的五个主题

| id | 名字 | 群列表 | 群顶部 | 消息 | 等你处理 | 右侧 | 任务 |
|---|---|---|---|---|---|---|---|
| `harbor` | 港湾（默认） | 会话列表 | AI 工位卡 | 气泡 | 工位卡 + 待处理 | 标签页 | 分栏 |
| `messenger` | 飞书风 | 会话列表 | IM 头部 | 气泡 | 右侧标签 + 待处理 | 标签页 | 列表 |
| `dispatch` | 调度台 | 卡片 | AI 工位卡 | 气泡 | 工位卡 | 标签页 | 分栏 |
| `daylight` | 明窗 | 按状态分组 | 标题栏 | 文档排版 | 卡片叠 | 标签页 | 列表 |
| `nightshift` | 夜航 | 资源树 | 标签页 | 名字对齐 | 底部面板 | 折叠分区 | 列表 |

它们在 `apps/web/themes/` 里，和社区主题的格式完全一样，可以照着改。

## theme.json

```json
{
  "id": "mint",
  "name": "薄荷",
  "version": "1.0.0",
  "author": "你的名字",
  "description": "一句话说明这个主题长什么样",
  "scheme": "light",
  "modes": ["light", "dark"],
  "layout": {
    "groupList": "conversations",
    "groupHeader": "crew",
    "messages": "bubbles",
    "attention": ["crew", "inbox"],
    "inspector": "tabs",
    "tasks": "lanes",
    "statusBar": false
  },
  "options": [
    { "id": "band", "label": "队伍栏", "default": "light",
      "choices": [{ "value": "light", "label": "浅色" }, { "value": "dark", "label": "深色" }] }
  ],
  "preview": "preview.png",
  "swatches": {
    "light": ["#EEF4F1", "#FFFFFF", "#10A37F", "#FFFFFF", "#F6FAF8"],
    "dark": ["#121A17", "#16201C", "#2BC49B", "#16201C", "#141D19"]
  }
}
```

| 字段 | 说明 |
|---|---|
| `id` | 小写字母、数字和 `-`，最多 40 个字符，要和文件夹同名。和内置主题同名时会替代内置的（删掉后内置的回来）。 |
| `name` `version` `author` `description` | 显示在设置里。 |
| `scheme` | `light` 或 `dark`：这个主题本来是浅色还是深色。使用者选的颜色模式这个主题没有时，就用它。 |
| `modes` | 这个主题有哪几套配色，`["light"]`、`["dark"]` 或 `["light", "dark"]`。不写就只有 `scheme` 那一种。见下面「颜色模式」。 |
| `layout` | 每个位置用哪种放法，见下一节。 |
| `options` | 让使用者在主题里再选一样东西，最多 6 个。选中的值写在 `<html data-opt-<id>="<value>">` 上，theme.css 用 `[data-opt-band="dark"] { … }` 匹配。 |
| `preview` | 主题文件夹里的一张图（png / jpg / webp / svg），设置里当缩略图。 |
| `swatches` | 没有预览图时，设置里画一张示意图用的五个颜色：页面背景、聊天区、主色、群顶部、群列表。按模式分开写，`{ "light": [...], "dark": [...] }`。只有一种模式时也可以写成 `"swatch": [...]`。 |

## 布局：每个位置有哪些放法

主题只能从下面这些放法里选。这些是 AgentChat 的程序做好的，所以审批、提问这些按钮在任何主题里都在、都能用。想要一种新的放法，请给 AgentChat 提代码，加进来以后所有主题都能选。

| 位置 | 可选值 |
|---|---|
| `groupList` 群列表 | `grouped` 按状态分组，每个群一个状态点 · `tree` 资源树，状态用符号表示 · `cards` 每个群一张卡，带成员头像和任务进度 · `conversations` IM 会话列表，群头像是成员头像拼图 |
| `groupHeader` 群顶部 | `title` 群名、目标、权限、花费、正在工作的 AI · `tabs` 打开的群是编辑器标签页，下面一行面包屑和目标 · `crew` 队伍栏：每个 AI 一张工位卡，显示它在做什么、上下文用量 · `im` IM 头部，下面一条「N 件事等你处理」的置顶提示 |
| `messages` 消息 | `document` 不用气泡，像文档 · `columns` 时间和头像、名字对齐成两列，像 IRC · `bubbles` 气泡，自己的在右边 |
| `attention` 等你处理（可多选） | `deck` 输入框上方一叠卡片，一次看一件 · `panel` 底部面板，像 IDE 的「问题」面板 · `crew` 审批放在提出请求的 AI 的工位卡上（要配合 `groupHeader: "crew"`） · `drawer` 右侧的「待处理」标签页 · `inbox` 群列表最上面一个「待处理」，汇总所有群 |
| `inspector` 右侧 | `tabs` 标签页 · `sections` 可折叠的分区，全部展开 |
| `tasks` 任务 | `list` 列表加进度条 · `lanes` 按「卡住了 / 进行中 / 待办 / 完成」分栏 |
| `statusBar` | `true` 底部一行状态栏：连接、权限、轮次、花费、运行中、待处理 |

`attention` 里只有 `inbox`、或者选了 `crew` 但群顶部不是工位卡时，AgentChat 会自动补上 `deck`，保证审批总有地方显示。

## 颜色模式

每个人在 **设置 › 外观** 里选 **浅色 / 深色 / 跟随系统**，对所有主题都有效。AgentChat 把结果写在 `<html data-mode="light">` 或 `<html data-mode="dark">` 上（跟随系统时随电脑设置变化），主题按这个属性给出对应的配色：

```css
:root { --ac-canvas: #EEF4F1; --ac-accent: #10A37F; }                        /* 浅色 */
[data-mode="dark"] { --ac-canvas: #121A17; --ac-accent: #2BC49B; }           /* 深色 */
```

- 在 theme.json 的 `modes` 里写上这个主题支持哪几种。本来是深色的主题（`scheme: "dark"`）就反过来：`:root` 写深色，`[data-mode="light"]` 写浅色。
- 深色下没写的变量用 AgentChat 自带的深色默认值，所以只改几个颜色也能得到能用的深色模式。但主题自己写死的颜色（比如 `.chat { background: #FFFFFF }`）不会跟着变：请把颜色都写成变量，在两种模式下各给一个值。
- 主题只做了一种模式时，使用者选了另一种，就用主题自己的 `scheme`，设置里会标「只有浅色」或「只有深色」。
- 选项和模式可以一起用：`[data-mode="dark"][data-opt-band="light"] { … }`。

## theme.css

AgentChat 的基础样式（`apps/web/src/base.css`）里所有颜色、字体、圆角、尺寸都来自 `--ac-*` 变量。只改变量就能换一套配色；想改得更多，可以给下面列出的 class 写样式。没写的部分保持默认。

### 变量

**表面**

| 变量 | 用在哪里 |
|---|---|
| `--ac-canvas` | 最底下的背景 |
| `--ac-surface` | 聊天区 |
| `--ac-raised` | 卡片、面板、弹窗 |
| `--ac-sunk` | 输入框、内嵌块、代码 |
| `--ac-hover` / `--ac-selected` | 悬停、选中 |
| `--ac-line` / `--ac-line-strong` | 分隔线、边框 |
| `--ac-backdrop` | 弹窗后面的遮罩 |
| `--ac-shadow-color` / `--ac-shadow` | 阴影 |
| `--ac-rail-bg` `--ac-rail-ink` `--ac-list-bg` `--ac-head-bg` `--ac-inspector-bg` `--ac-status-bg` | 左侧导航、群列表、群顶部、右侧、状态栏各自的背景 |

**文字**

| 变量 | 用在哪里 |
|---|---|
| `--ac-ink` / `--ac-ink-2` / `--ac-ink-3` | 正文 / 次要 / 最弱 |
| `--ac-on-accent` `--ac-on-attn` `--ac-on-gold` `--ac-on-avatar` | 放在对应颜色上面的文字 |

**含义**：每种都有 `-soft`（浅底）版本，部分有 `-ink`（文字）和 `-line`（边框）

| 变量 | 含义 |
|---|---|
| `--ac-accent` | 主色：主要按钮、链接、@ 提及、选中 |
| `--ac-accent-fill` | 填满主色的按钮底色（不写就用 `--ac-accent`）。深色模式下主色要够亮才能当文字和链接，但白字放在亮色上看不清，这时给按钮单独一个深一点的颜色 |
| `--ac-attn` | 等你处理：审批、提问、需要你的群 |
| `--ac-run` | 正在工作 |
| `--ac-ok` / `--ac-err` | 成功、合并 / 出错、删除 |
| `--ac-gold` | 群主 |
| `--ac-q` | AI 的提问卡片 |

**消息**：`--ac-mine-bg` `--ac-mine-ink`（自己的消息）、`--ac-bubble-bg`（别人的气泡）、`--ac-code-bg` `--ac-code-ink`（命令和代码块）

**头像**：`--ac-av-0` … `--ac-av-7`，按名字挑一个；`--ac-av-ink-0` … `--ac-av-ink-7` 是名字对齐排版里名字的颜色（不写就用头像色）

**队伍栏**（`groupHeader: "crew"`）：`--ac-band-bg` `--ac-band-card` `--ac-band-line` `--ac-band-ink` `--ac-band-ink-2` `--ac-band-ink-3` `--ac-band-run` `--ac-band-attn` `--ac-band-ask`（有审批的卡片背景）`--ac-band-code-bg` `--ac-band-code-ink`。默认是浅色，深色队伍栏要自己设。

**字体与尺寸**：`--ac-font` `--ac-font-display`（群名、标题）`--ac-font-mono` `--ac-font-size` `--ac-line-height` `--ac-radius-sm` `--ac-radius` `--ac-radius-lg` `--ac-avatar-radius`（人）`--ac-avatar-radius-ai`（AI）`--ac-icon-stroke` `--ac-rail-w` `--ac-list-w` `--ac-inspector-w` `--ac-chat-pad`

`--ac-rail-w` 默认 48px，左侧导航只显示图标（悬停看名字）。`--ac-list-w` 是群列表的默认宽度（默认 232px）；使用者拖动群列表右边缘可以调宽窄（180–480px，双击恢复），调过之后在这台电脑上对所有主题都生效。

**消息正文**（只影响聊天里的消息）：`--ac-msg-font` `--ac-msg-font-mono` `--ac-msg-font-size`（不写就跟着上面的界面字体）`--ac-inline-code-bg` `--ac-inline-code-ink`（行内代码的底色和字色）。

### 可以写样式的 class

这些 class 名是公开约定，改名会在更新说明里写出来。

| 区域 | class |
|---|---|
| 外框 | `.app`（带 `list-<groupList>` `with-head-<groupHeader>` `has-status`）`.rail` `.ws-item` `.rail-btn` `.sidebar` `.side-head` `.new-group` `.chat` `.statusbar` `.toast` |
| 群列表 | `.group-list` `.cv`（会话）`.g`（分组）`.row`（树）`.gc`（卡片）`.inbox-row` `.mosaic` `.g-label` `.g-prog`，状态写在 class 上：`.need-user` `.running` `.idle` `.done` `.on` |
| 群顶部 | `.group-head` `.head-title` `.head-tabs` `.head-crew` `.head-im` `.group-title` `.group-goal` `.state-pill` `.perm-btn` `.meters` `.live-chip` `.tab` `.crumbs` `.band` `.stat` `.crew` `.crew-card`（`.ask` `.busy`）`.crew-crown` `.pinbar` |
| 消息 | `.messages`（带 `layout-document` / `layout-columns` / `layout-bubbles`）`.msg`（`.mine` `.agent` `.human` `.owner-msg` `.streaming` `.error` `.cont`）`.msg-meta` `.bubble` `.mention` `.sys`（`.alert` `.ok` `.merge`）`.steps-line` `.question` `.q-opt` `.merge-card` |
| 输入框 | `.composer` `.composer-box` `.composer-foot` `.composer-hint` `.prompt-mark`（默认隐藏）`.composer-keys`（默认隐藏）`.mention-pop` |
| 等你处理 | `.approval` `.ap-head` `.ap-cmd` `.ap-btns` `.att-deck` `.att-panel` `.att-drawer` `.inbox-view` |
| 右侧 | `.inspector`（`.tabs` / `.sections`）`.insp-tabs` `.insp-sec` `.goal-sec` `.task`（状态同上）`.lane` `.members` `.member` `.worktrees` |
| 通用 | `.btn`（`.primary` `.ghost` `.danger`）`.icon-btn` `.link-btn` `.tag` `.badge` `.avatar`（`.ai` `.human` `.xs` `.sm`）`.ic`（线条图标）`.modal` |

## 安全规则

主题会被很多人装到自己的电脑上，而 AgentChat 的界面里有「允许 AI 执行命令」这样的按钮，所以主题受这些限制：

- **没有代码。** 只能有 `.json .css .md .txt` 和图片、字体文件。装主题时服务器会拒绝其他任何文件。
- **不能从别处加载东西。** theme.css 不能用 `@import`，`url()` 只能指向主题文件夹里的文件（或 `data:` 图片、字体），也不能写外部网址、`expression()`、`behavior`、`-moz-binding`、反斜杠转义（`content` 里的除外）。安装时检查一遍，每次发给浏览器前再检查一遍，不通过的会说明是哪一行。页面本身也有 CSP（内容安全策略），即使检查漏了，浏览器也不会去外部加载样式和字体。
- **按钮上的字由 AgentChat 决定。** 主题能改样式，不能改「允许 / 拒绝」这些字，也不能增删按钮。
- **只有创建者能安装和删除主题。** 防止有人装一个把「拒绝」伪装成「允许」的主题。成员只能在已安装的主题里选。
- 主题包最大 4 MB、64 个文件，theme.css 最大 512 KB。

## 打包和安装

1. 把文件夹打成 zip。文件夹本身在不在 zip 里都行：`mint.zip` 里是 `theme.json` 或 `mint/theme.json` 都可以。
2. 创建者在 **设置 › 外观 › 安装主题（.zip）** 选择文件。会先显示名字、版本和作者，确认后安装。
3. 主题装在 `~/.agentchat/themes/<id>/`（设置了 `AGENTCHAT_HOME` 时在它下面）。直接把文件夹放进去也行，刷新页面就能看到。

改主题时，把文件夹放在 `~/.agentchat/themes/` 里直接编辑，刷新页面就能看到效果。

## 怎么做一个主题

1. 复制 `docs/themes/example/` 或 `apps/web/themes/` 里最接近的一个，改 `id` 和文件夹名。
2. 在 `theme.json` 里选布局。
3. 先只改颜色变量，看整体效果；再针对具体区域写样式。
4. 有审批、有提问、有 AI 正在工作、窄屏（1200px 以下右侧会收起，760px 以下是手机布局）都看一遍。
5. 两种颜色模式都切换着看一遍（头像菜单里能直接切）。
6. 字体请放进主题文件夹用 `@font-face` 加载：AgentChat 常在局域网里用，不能指望访问外网，而且主题本来也不允许加载外部字体。没放字体时，写在 `--ac-font` 里的字体会在装了它的电脑上生效，没装的就退回下一个。
