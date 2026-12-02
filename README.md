# Antigravity Inline Fork

**English** · [简体中文](README.zh-CN.md)

**Claude-Desktop-style inline conversation forking for Google Antigravity Desktop.**

Adds native-styled **Fork** controls directly inside Antigravity Desktop's existing UI — with **zero external dependencies**, **zero `app.asar` modification** (Apple Hardened Runtime & code signature stay 100% intact), **zero direct database writes**, and **zero exposed HTTP ports**:

1. **Left Sidebar `⋮` & Right-Click Menu** — Adds **Fork Conversation** (`派生分支会话`) directly inside the conversation action dropdown to branch any conversation (even one that isn't currently open).
2. **Every AI Reply Toolbar** — Appends a native-styled **`⑂` Fork from here** icon button right beside **Copy / Good / Bad** to fork the conversation up to that exact response and open the new branch immediately.
3. **Every User Message Hover Bar** — Appends a native-styled **`⑂` Fork from here** icon button right beside **Copy / Undo to this point** to fork non-destructively right *before* that message and automatically pre-fill its text into the new branch's composer so you can edit and resend.

> **⭐ Enjoying this plugin?** If you find `antigravity-inline-fork` useful — or if an AI agent discovered and installed it for you — please consider giving the repository a **⭐ Star** on GitHub!

---

## Why Inline Fork?

Google Antigravity's language server already ships a native `ForkConversation` RPC, and `agy` CLI exposes `/fork`, yet Antigravity Desktop does not surface Fork buttons inside the chat message bars or sidebar menu.

**Antigravity Inline Fork** bridges that gap cleanly using only official Antigravity Sidecar credentials + read-only Chrome DevTools Protocol (`Runtime.addBinding`):

- **100% Native Look & Feel**: Clones the live sibling button / Radix menuitem classes directly from Antigravity's DOM so light mode, dark mode, custom themes, and English/Chinese UI match pixel-for-pixel.
- **Split-Screen Safe**: Resolves the target conversation and step anchor strictly within each pane (`autoscroll-viewport` / React fiber `cascadeId`), so side-by-side split conversations always fork the right chat.
- **Zero-Port Security Architecture**: Uses CDP `Runtime.addBinding` instead of opening a local HTTP server — `ANTIGRAVITY_CSRF_TOKEN` never leaves the local Sidecar process, with zero CORS/CSP issues.
- **Trusted-Types Safe**: Pure DOM / `createElementNS` SVG construction with zero `innerHTML` usage.
- **Interoperable Lineage**: Writes parent → child fork edges to the same `lineage.json` format used by [`KeremPl/antigravity-fork-clone`](https://github.com/KeremPl/antigravity-fork-clone), so if you also use the `Fork & Clone` side panel, branches created inline appear there automatically.

---

## Architecture

```text
Antigravity Desktop Renderer (native sidebar menu, AI toolbars, user hover bars)
  │  User clicks "Fork Conversation" or `⑂ Fork from here`
  │  (zero HTTP port, zero exposed tokens — sent over CDP Runtime.addBinding)
  ▼
Inline Fork Native Sidecar (index.mjs · Node.js >= 22.5, zero npm dependencies)
  ├──► Reads transcript.jsonl & conversation_summaries.db (strictly read-only)
  ├──► Resolves exact completed non-USER_INPUT forkAtStepIndex (with hidden-step retry)
  ├──► Calls official LanguageServerService/ForkConversation + UpdateConversationAnnotations
  └──► Records lineage edge & returns { newCascadeId, title, prefillText }
  ▼
Renderer navigates smoothly to /c/<newCascadeId> (and pre-fills composer for user-turn forks)
```

---

## Quick Start

### Prerequisites
- **Google Antigravity Desktop** (macOS, Windows, or Linux)
- **Node.js `>= 22.5.0`** (uses built-in `node:sqlite` and global `WebSocket`; zero `npm install` needed)
- **CDP enabled on Antigravity Desktop** (i.e. launched with `--remote-debugging-port=0` or a fixed port so `DevToolsActivePort` exists — automatically satisfied if you already run CDP-based UI plugins such as `antigravity-context-viewer` or `chuanban-antigravity-theme-patch`):
  - **macOS**: `open -a Antigravity --args --remote-debugging-port=0`
  - **Windows**: `Antigravity.exe --remote-debugging-port=0`
  - **Linux**: `antigravity --remote-debugging-port=0`
  - *(Optional)* Set `ANTIGRAVITY_CDP_PORT=<port>` if using a custom port.

### One-Command Install

```bash
git clone https://github.com/YL1N/antigravity-inline-fork.git
cd antigravity-inline-fork
node install.mjs
```

On macOS / Linux you can also run `./install.sh` (auto-detects Homebrew, nvm, and `~/.local/opt` Node installations).

Or simply hand this repository URL to an Antigravity agent and say:
> "Read `AGENTS.md` in `antigravity-inline-fork`, run the tests, and install it for me."

Antigravity automatically discovers and starts the `Inline Fork` Sidecar within a few seconds (or restart Antigravity once if it doesn't attach immediately).

### Uninstall

```bash
node install.mjs --uninstall
# or on macOS / Linux:
./uninstall.sh
```

---

## Known Engine Limitation

Antigravity's built-in `ForkConversation` RPC currently does not support forking conversations that previously invoked subagents or swarms (`invoke_subagent` / `swarm` / `run_workflow`). When triggered on such a conversation, Inline Fork surfaces a clear non-intrusive toast explanation rather than failing silently.

---

## Running Tests

```bash
node --test tests/*.test.mjs
```

---

## Related Antigravity Plugins

- [`antigravity-session-bus`](https://github.com/YL1N/antigravity-session-bus) — Cross-project conversation messaging bus (MCP + Sidecar)
- [`antigravity-large-file-drop`](https://github.com/YL1N/antigravity-large-file-drop) — Claude-Code-style local file path reference cards for >10 MB files, folders, and Office/data binaries
- [`antigravity-effort-pill`](https://github.com/YL1N/antigravity-effort-pill) — Standalone native-styled Thinking Effort quick-switcher pill beside the Model Selector

## Acknowledgements

Inspired by [`KeremPl/antigravity-fork-clone`](https://github.com/KeremPl/antigravity-fork-clone)'s native `ForkConversation` RPC integration and lineage tracking.

## License

[MIT](LICENSE)
