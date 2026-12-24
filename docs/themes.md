# 主题与外观定制指南

AgentChat 的界面视觉与排版布局由主题系统驱动。每个人在 **设置 › 外观** 中自由选择主题、颜色模式（浅色 / 深色 / 跟随系统）与分组导航模式（同屏树形 / 可展开左侧栏）。

> **桌面端本机优先机制**：在桌面客户端中，外观偏好（主题、颜色模式、分组布局）与已安装的第三方 `.zip` 主题全部独立存放在**你本机 `~/.agentchat/`**（`ui-prefs.json` 与 `themes/`），由本机外壳 `local-ui.ts` 直接从本地磁盘提供，切换连接不同远程 Hub 时外观始终保持一致且无需 Hub 权限；纯网页端访问时则沿用 Hub 侧账号偏好（由 Hub 创建者管理全局默认主题与 `.zip` 安装）。

一个主题就是一个纯声明式文件夹，**不含任何 JavaScript 代码**：

```text
mint/
  theme.json      名称、作者、布局组合、可选配置项
  theme.css       视觉样式与 --ac-* 变量覆盖
  preview.png     设置页缩略图（可选）
  fonts/…         本地字体与图片资源（可选）
```

最小示例见 [themes/example/](themes/example/)：只覆盖几个颜色变量，约二十行即可生效。

---

## 1. 内置的五个主题

内置主题源码位于 `apps/web/themes/`，与社区主题使用完全相同的格式，全部支持**浅色 + 深色**双模式：

| id | 名称 | 群列表 | 群顶部 | 消息排版 | 待处理展示 | 右侧栏 | 任务 |
|---|---|---|---|---|---|---|---|
| `harbor` | **港湾（默认）** | 会话列表 | AI 工位卡 | 气泡 | 工位卡 + 输入框上方卡片叠 + 待处理 | 标签页 | 分栏 |
| `messenger` | **飞书风** | 会话列表 | IM 头部 | 气泡 | 右侧标签 + 置顶提示 + 待处理 | 标签页 | 列表 |
| `dispatch` | **调度台** | 卡片 | AI 工位卡 | 气泡 | 工位卡 + 输入框上方卡片叠 | 标签页 | 分栏 |
| `daylight` | **明窗** | 按状态分组 | 标题栏 | 文档排版 | 输入框上方卡片叠 | 标签页 | 列表 |
| `nightshift` | **夜航** | 资源树 | 标签页 | 名字对齐 | 底部面板 | 折叠分区 | 列表 |

> 在 `harbor` 与 `dispatch` 主题中，顶部 AI 工位卡保留紧凑的审批快捷按钮，同时聊天输入框正上方也会弹出完整的卡片叠（`Deck`），确保查看完整命令与原因时不离开聊天视线区。

---

## 2. `theme.json` 规范

```json
{
  "id": "mint",
  "name": "薄荷",
  "version": "1.0.0",
  "author": "你的名字",
  "description": "一句话说明这个主题的风格",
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
    {
      "id": "band",
      "label": "队伍栏",
      "default": "light",
      "choices": [
        { "value": "light", "label": "融入页面" },
        { "value": "dark", "label": "深色突出" }
      ]
    }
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
| `id` | 小写字母、数字和 `-`，最多 40 字符，须与文件夹同名；与内置主题同 id 时可覆盖内置主题（删除后内置自动恢复） |
| `name` / `version` / `author` / `description` | 展示在设置页主题卡片中 |
| `scheme` | 主题基准色系：`light` 或 `dark`；当用户选择该主题不支持的颜色模式时回退到此值 |
| `modes` | 声明支持的配色列表：`["light"]`、`["dark"]` 或 `["light", "dark"]` |
| `layout` | 7 个核心界面的布局选型，见第 3 节 |
| `options` | 主题自定义子选项（最多 6 个），选中值写入 `<html data-opt-<id>="<value>">`，CSS 中用 `[data-opt-band="dark"]` 匹配 |
| `preview` | 主题目录内预览图路径（`png` / `jpg` / `webp` / `svg`） |
| `swatches` | 无预览图时用于绘制示意图的 5 个代表色（页面背景、聊天区、主色、群顶部、群列表），按模式分键填写 |

---

## 3. 布局选项（`layout`）

所有交互区域的结构和按钮语义由 AgentChat 核心代码锁定，主题仅从以下已验证布局中组合选择，保证任何主题下审批、提问、权限、工作台都不会丢功能：

| 位置 | 可选值 |
|---|---|
| `groupList` 群列表 | `grouped`（按状态分组） · `tree`（紧凑树列表） · `cards`（卡片带成员与任务进度） · `conversations`（IM 会话列表 + 拼图头像） |
| `groupHeader` 群顶部 | `title`（标题栏 + 指标） · `tabs`（多群标签页 + 面包屑） · `crew`（AI 工位卡队伍栏） · `im`（IM 头部 + 置顶待处理条） |
| `messages` 消息排版 | `document`（无气泡文档风） · `columns`（IRC 双列对齐） · `bubbles`（聊天气泡） |
| `attention` 待处理区（可多选） | `deck`（输入框上方卡片叠） · `panel`（底部 IDE 问题面板） · `crew`（AI 工位卡 + 自动附带输入框上方卡片叠） · `drawer`（右侧待处理标签页） · `inbox`（左侧顶部跨群待处理入口） |
| `inspector` 右侧栏 | `tabs`（标签页切换） · `sections`（可折叠分区） |
| `tasks` 任务看板 | `list`（列表 + 进度条） · `lanes`（按阻塞 / 进行中 / 待办 / 完成分栏） |
| `statusBar` | `true` / `false`（底部状态栏：连接状态、当前服务器、权限、轮次、花费、运行中、待处理） |

> 注：左侧分组导航（`nav-tree` 同屏树形分组 vs `nav-rail` 可展开左侧分组栏）属于用户个人偏好，与主题正交，所有主题均自动适配。

---

## 4. 颜色模式与 CSS 变量契约

AgentChat 在 `<html>` 上维护 `data-mode="light"` 或 `data-mode="dark"`（选择「跟随系统」时实时监听操作系统切换）：

```css
:root { --ac-canvas: #EEF4F1; --ac-accent: #10A37F; }
[data-mode="dark"] { --ac-canvas: #121A17; --ac-accent: #2BC49B; }
```

所有基础样式（`apps/web/src/base.css`）均由 `--ac-*` 变量驱动，未覆盖的变量自动继承默认浅/深色盘：

- **表面色**：`--ac-canvas`、`--ac-surface`、`--ac-raised`、`--ac-sunk`、`--ac-hover`、`--ac-selected`、`--ac-line`、`--ac-line-strong`、`--ac-backdrop`、`--ac-shadow-color`、`--ac-shadow`；区域专用 `--ac-rail-bg`、`--ac-rail-ink`、`--ac-list-bg`、`--ac-head-bg`、`--ac-inspector-bg`、`--ac-status-bg`
- **文字色**：`--ac-ink`、`--ac-ink-2`、`--ac-ink-3`、`--ac-on-accent`、`--ac-on-attn`、`--ac-on-gold`、`--ac-on-avatar`
- **语义色**（均配套 `-soft`，部分含 `-ink` / `-line`）：`--ac-accent`、`--ac-accent-fill`（实心主按钮底色）、`--ac-attn`（审批/提醒）、`--ac-run`（运行中）、`--ac-ok`、`--ac-err`、`--ac-gold`（群主）、`--ac-q`（AI 提问）
- **消息与代码**：`--ac-mine-bg`、`--ac-mine-ink`、`--ac-bubble-bg`、`--ac-code-bg`、`--ac-code-ink`、`--ac-msg-font`、`--ac-msg-font-mono`、`--ac-msg-font-size`、`--ac-inline-code-bg`、`--ac-inline-code-ink`
- **头像与队伍栏**：`--ac-av-0`…`--ac-av-7`、`--ac-av-ink-0`…`--ac-av-ink-7`；队伍栏 `--ac-band-bg`、`--ac-band-card`、`--ac-band-line`、`--ac-band-ink`、`--ac-band-ink-2`、`--ac-band-ink-3`、`--ac-band-run`、`--ac-band-attn`、`--ac-band-ask`、`--ac-band-code-bg`、`--ac-band-code-ink`
- **字体与尺寸**：`--ac-font`、`--ac-font-display`、`--ac-font-mono`、`--ac-font-size`、`--ac-line-height`、`--ac-radius-sm`、`--ac-radius`、`--ac-radius-lg`、`--ac-avatar-radius`、`--ac-avatar-radius-ai`、`--ac-icon-stroke`、`--ac-rail-w`、`--ac-list-w`（用户可拖动调节 180–480px）、`--ac-inspector-w`、`--ac-chat-pad`

### 公开可定制 Class 概览

| 区域 | Class |
|---|---|
| 外框与导航 | `.app`（带 `list-*` `with-head-*` `nav-tree`/`nav-rail` `has-status`）`.rail` `.rail-btn` `.sidebar` `.side-head` `.folder-tree` `.ft-head` `.rf-badge` `.chat` `.statusbar` `.toast` |
| 群列表 | `.group-list` `.cv` `.g` `.row` `.gc` `.inbox-row` `.mosaic` `.g-label` `.g-prog`（状态 `.need-user` `.running` `.idle` `.done` `.on`） |
| 群顶部 | `.group-head` `.head-title` `.head-tabs` `.head-crew` `.head-im` `.group-title` `.group-goal` `.state-pill` `.perm-btn` `.meters` `.live-chip` `.tab` `.crumbs` `.band` `.stat` `.crew` `.crew-card`（`.ask` `.busy`）`.crew-crown` `.pinbar` |
| 消息与输入 | `.messages`（`layout-document`/`layout-columns`/`layout-bubbles`）`.msg`（`.mine` `.agent` `.human` `.owner-msg` `.streaming` `.error` `.cont`）`.bubble` `.mention` `.sys` `.steps-line` `.question` `.merge-card` `.composer` `.composer-box` `.mention-pop` |
| 待处理与右侧 | `.approval` `.ap-head` `.ap-cmd` `.ap-btns` `.att-deck` `.att-panel` `.att-drawer` `.inbox-view` `.inspector` `.goal-sec` `.task` `.lane` `.members` `.member` `.worktrees` `.docs-pane` |
| 通用与弹窗 | `.btn` `.icon-btn` `.link-btn` `.tag` `.badge` `.avatar` `.ic` `.modal` `.modal.workbench` |

---

## 5. 安全沙箱规则

因为界面中包含「允许 AI 执行命令」等敏感审批交互，主题系统实施严格沙箱检查：

- **禁止任何脚本**：压缩包内仅允许 `.json`、`.css`、`.md`、`.txt` 及图片/字体文件；单包上限 **4 MB / 64 文件**，`theme.css` 上限 **512 KB**，内置防 Zip Bomb 校验。
- **禁止外部请求与 CSS 注入**：`theme.css` 严禁 `@import`、外部 `http(s)://` URL、`expression()`、`behavior`、`-moz-binding` 与非 `content` 反斜杠转义；`url()` 仅允许主题目录内相对资源或图片/字体 `data:` URI；安装时与输出到浏览器前双重校验，并叠加页面 CSP 兜底。
- **核心交互文案锁定**：按钮文案（如「允许一次」「拒绝」）与 DOM 行为完全由程序控制，防止视觉钓鱼。
- **本地开发与打包**：把主题目录直接放到 `~/.agentchat/themes/<id>/` 即可热刷新调试；完成后打成 `.zip` 在 **设置 › 外观 › 安装主题（.zip）** 安装预览。自定义字体请内置进主题文件夹并通过 `@font-face` 加载，确保内网离线环境可用。
