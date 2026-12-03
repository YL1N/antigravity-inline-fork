# Antigravity Inline Fork

[English](README.md) · **简体中文**

**为 Google Antigravity 桌面端提供类 Claude Desktop 原生交互的内联会话分叉（Fork）插件。**

无需打开额外侧边栏，直接把 **Fork** 按钮以原生样式嵌入 Antigravity 桌面端界面——**零第三方依赖**、**零修改 `app.asar`**（完整保留 macOS Apple Hardened Runtime 与官方签名）、**零直写底层 SQLite 数据库**、**零监听额外本地端口**：

1. **左侧会话列表 `⋮` 与右键菜单**：在任意会话的下拉菜单中直接新增 **「派生分支会话」**（英文界面自动显示 `Fork Conversation`），无需先切进该会话即可一键派生。
2. **每条 AI 回复下方工具栏**：紧挨着 **复制 / 优质回答 / 不佳回答** 新增 **`⑂`** 图标按钮（悬停提示「从此回复处派生」），一键保留到该条回复为止的上下文并直接打开新分支。
3. **每条用户消息下方悬停栏**：紧挨着 **Copy / Undo to this point** 新增 **`⑂`** 图标按钮（悬停提示「从此消息处派生」），在不改动原会话的前提下派生到该条消息之前，并自动把这条用户消息填入新分支输入框，方便修改后重发。

> **⭐ 支持项目**：如果这个插件帮到了你（或者你是通过 AI Agent 搜索并安装使用的），欢迎给本仓库点一个 **⭐ Star** 支持一下！

---

## 为什么做 Inline Fork？

Antigravity 后端本身已内置官方 `ForkConversation` RPC，命令行版 `agy` 也提供了 `/fork`，但桌面端主界面目前尚未把 Fork 入口放到侧边栏菜单和消息工具栏里。

**Antigravity Inline Fork** 仅通过 Antigravity 官方 Sidecar 凭据 + 只读 CDP 通道（`Runtime.addBinding`）补齐了这块拼图：

- **原生像素级融合**：动态继承当前页面相邻按钮与 Radix 菜单项的 class 与主题变量，浅色/深色模式、第三方主题（如暖纸主题）与中英文界面零违和。
- **支持多栏分屏**：按各自会话面板（`autoscroll-viewport` / `cascadeId`）独立定位会话与楼层，分屏同时打开多个对话时也能准确派生目标会话。
- **零端口安全架构**：通过 CDP `Runtime.addBinding` 双向通信，不开放额外 HTTP 端口，也不向页面暴露 `ANTIGRAVITY_CSRF_TOKEN`，彻底避免 CSP / CORS 问题。
- **Trusted Types 安全**：全程使用原生 DOM / `createElementNS` 构建节点与 SVG，零 `innerHTML` 调用。
- **子代理会话自动上下文克隆回退（`v1.1.0`）**：优先尝试官方无损 `ForkConversation`；当遇到曾调用子代理或 Swarm（`invoke_subagent` / `swarm` / `run_workflow`）而被官方引擎拒绝的会话时，自动通过官方 `ConversationService/CreateConversation` 在**同项目、同模型**下创建新分支，精确截取至所选楼层的上下文（含历史压缩摘要、近轮完整对话、涉及文件路径与严格回退边界，初始化轮次禁止执行工具），点击用户消息的 `⑂` 仍会自动将原消息填入新分支输入框。
- **血缘互通**：分叉父子关系写入与 [`KeremPl/antigravity-fork-clone`](https://github.com/KeremPl/antigravity-fork-clone) 兼容的 `lineage.json`，两者可同时使用、分支记录自动互通。

---

## 快速开始

### 环境要求
- **Google Antigravity 桌面端**（macOS / Windows / Linux）
- **Node.js `>= 22.5.0`**（仅使用内置 `node:sqlite` 与全局 `WebSocket`，无需 `npm install`）
- **Antigravity 已开启 CDP 调试端口**（即启动参数带 `--remote-debugging-port=0` 或固定端口，生成 `DevToolsActivePort`；若你已在使用 `antigravity-context-viewer`、`chuanban` 等 CDP 插件则默认满足）：
  - **macOS**：`open -a Antigravity --args --remote-debugging-port=0`
  - **Windows**：`Antigravity.exe --remote-debugging-port=0`
  - **Linux**：`antigravity --remote-debugging-port=0`
  - *(可选)* 如使用自定义固定端口，可配置环境变量 `ANTIGRAVITY_CDP_PORT`。

### 一键安装

```bash
git clone https://github.com/YL1N/antigravity-inline-fork.git
cd antigravity-inline-fork
node install.mjs
```

macOS / Linux 也可直接运行 `./install.sh`（自动探测 Homebrew / nvm / `~/.local/opt` 中的 Node 路径）。

你也可以直接把仓库地址交给 Antigravity 里的 AI Agent：
> “请阅读 `antigravity-inline-fork` 里的 `AGENTS.md`，先跑测试，再帮我完成安装。”

安装后 Antigravity 会自动发现并启动 `Inline Fork` Sidecar（如未立即挂载，重启一次 Antigravity 即可）。

### 卸载

```bash
node install.mjs --uninstall
# 或在 macOS / Linux：
./uninstall.sh
```

---

## 子代理 / Swarm 会话的自动上下文克隆回退

Antigravity 官方 `ForkConversation` 引擎目前暂不支持原生派生曾调用过子代理或 Swarm（`invoke_subagent` / `swarm` / `run_workflow`）的会话。

从 **`v1.1.0`** 起，一旦官方 `ForkConversation` 因包含子代理而拒绝派生，Inline Fork 会自动回退为**从所选楼层开始的近似上下文克隆**：

1. **严格截取到所选位置**：无论是侧边栏整段派生、AI 回复下 `⑂`、还是用户消息下 `⑂`，都只截取到目标轮次为止（绝不泄露目标楼层之后的对话、文件或压缩摘要）。
2. **高保真上下文打包**：若目标楼层前有压缩检查点（`CHECKPOINT`），自动从 `transcript_full.jsonl` 读取完整摘要并拼接其后的完整对话与涉及文件路径；同时附带原会话 `transcript.jsonl` 路径供按需查阅。
3. **同项目同模型一键落地**：通过官方 `ConversationService/CreateConversation` 在同一项目、同一模型下创建新分支，要求 AI 仅用 1–2 句话确认上下文已恢复（严禁在初始化轮次执行工具或修改文件），并自动跳转过去；若点击的是用户消息下的 `⑂`，同样会把该条用户消息自动填入新分支输入框。
4. **原生优先**：每次仍先尝试官方 `ForkConversation`，普通会话（以及未来官方支持子代理派生后）始终保持 100% 原生无损派生。

---

## 运行测试

```bash
node --test tests/*.test.mjs
```

---

## 同系列 Antigravity 插件

- [`antigravity-session-bus`](https://github.com/YL1N/antigravity-session-bus) — 跨项目会话通信总线（MCP + Sidecar）
- [`antigravity-large-file-drop`](https://github.com/YL1N/antigravity-large-file-drop) — 超过 10 MB 文件、文件夹与 Office/数据文件自动转为 Claude Code 风格本地引用卡片
- [`antigravity-effort-pill`](https://github.com/YL1N/antigravity-effort-pill) — 模型选择按钮旁独立 Thinking Effort 快捷切换胶囊

## 致谢

原生 `ForkConversation` RPC 调用与血缘记录格式受 [`KeremPl/antigravity-fork-clone`](https://github.com/KeremPl/antigravity-fork-clone) 启发并保持兼容。

## 开源协议

[MIT](LICENSE)
