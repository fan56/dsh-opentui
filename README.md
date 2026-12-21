<div align="center">
  <h1 align="center">dsh-opentui</h1>
  <p><strong>The terminal is the app.</strong><br>A next-generation TUI for <a href="https://github.com/deepseek-ai/deepseek-harness">dsh</a> — OpenTUI + Solid, running on Bun.</p>
  <p>
    <a href="https://www.npmjs.com/package/@aiwayds/dsh-opentui"><img src="https://img.shields.io/npm/v/@aiwayds/dsh-opentui" alt="npm version"></a>
    <a href="https://github.com/fan56/dsh-opentui/actions/workflows/ci.yml"><img src="https://github.com/fan56/dsh-opentui/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
    <a href="https://github.com/fan56/dsh-opentui/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-2f6f4f" alt="License: Apache-2.0"></a>
    <a href="https://github.com/fan56/dsh-opentui/stargazers"><img src="https://img.shields.io/github/stars/fan56/dsh-opentui" alt="GitHub stars"></a>
  </p>
  <p>English | <a href="README.zh.md">简体中文</a></p>
</div>

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-opentui/stargazers">Give it a Star on GitHub</a>,<br>and follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a>.</h3>
</div>

## Highlights

- **A real agent TUI, not a log tail.** Type a question and watch the turn happen in place: thinking streams in dim, write tools pop an approval card, the reply renders as markdown — ask, approve, answer, without leaving the keyboard.
- **Safe by default.** Write-class tools (`bash` / `write` / `edit` / `apply_patch`) ask before they run — Enter allows once, Esc declines, and writes outside the workspace are denied by the sandbox. Read-only tools run straight through. Power users can disable the gate with `DSH_OPENTUI_APPROVAL_GATE=off`.
- **Speaks English and 简体中文.** The whole interface — panels, hints, dialogs — ships both locales; `/language` switches on the fly.
- **34 themes bundled, one of them probably yours.** `dsh-blue` by default; `/theme` switches among 34 built-in themes, plus a `system` palette generated from your terminal colors. The motion system (`/motion`) scales itself down on tmux, SSH and non-truecolor terminals.
- **Bring your own dsh config.** Model defaults come from the host, provider baseUrls and API keys from `$DSH_HOME`; a workspace-local `./.dsh/config.yml` overlays theme and model preferences; `DSH_OPENTUI_THEME` / `DSH_OPENTUI_MODEL` win over the file.
- **A full command surface on real host data.** 30+ slash commands backed by the session bridge — `/model`, `/btw` side questions, a `/plugins` manager, `/goal`, `/search`, `/history`, `/subagents`, `/skills`, `/settings`, `/preset`, `/permission`, `/prune` and more. `/help` lists them all.
- **Sessions you can get back.** Full-text `/search` over stored sessions, `/resume` with refill and fork, live subagent transcripts with steer/stop. Auto-reopening your last session is opt-in (`--resume-last`), so a plain launch always starts fresh.
- **First launch does the wiring.** It provisions the `opentui-monday` profile with 18 default companion plugins (orchestrator, vault, MCP adapter, web search, cron, topics memory, feishu and more), converges the bridge copy on every start, and `dsh-opentui upgrade` upgrades the launcher from npm.

## Demo

<p align="center"><kbd>You ask</kbd> → <kbd>Thinking streams in</kbd> → <kbd>Write tool? Approval card — Enter / Esc</kbd> → <kbd>Reply renders as markdown</kbd></p>

The transcript and composer are two panes: <kbd>F6</kbd> (or a click) moves focus between them; the focused pane carries a heavy frame, the other dims.

## Install

Prerequisites:

- [Bun](https://bun.sh) >= 1.3.14 (`npm i -g bun`) — the client bundle's runtime
- The dsh CLI (`npm i -g @deepseek-ai/dsh`) — the session carrier; the supported host window is `>=0.3.0-rc.1 <0.4.0`
- Node >= 26.13.1 (the 24.22 LTS line also works) — runs the `dsh-opentui` launcher

```bash
npm i -g @aiwayds/dsh-opentui
dsh-opentui
```

The first launch provisions the `opentui-monday` profile automatically and boots the TUI — no restart step, just run it in any terminal. Run `dsh-opentui --help` for the full launcher options (`--resume-last`, `--session <id>`, `--repair-bridge`, …).

## Getting started

| You want to | Do |
|---|---|
| Ask something | Type in the composer, press Enter |
| Move focus | <kbd>F6</kbd> or click; ↑/↓ scroll a line, PgUp/PgDn a page, Home/End jump to top/bottom |
| Stop a running turn | Esc, then Esc again, then confirm — stops the turn **and** every live subagent |
| Quit | Ctrl+C opens a quit confirmation — nothing dies on a stray keystroke |
| Switch UI language | `/language` |
| Change theme / motion | `/theme` · `/motion` |
| Reopen your last session | Launch with `--resume-last`, or set `"autoResume": "last"` in the profile config |
| See every command | `/help` |

## More details

- [CONTEXT.md](CONTEXT.md) — the glossary for repo terms.
- [docs/architecture/](docs/architecture/) — system topology, the capability layer, security and privacy notes.
- [docs/adr/](docs/adr/) — the architecture decision records (Solid layer, in-process bridge, CapIR dispatch, …).
- [CHANGELOG.md](CHANGELOG.md) — what changed in recent releases.
- [packages/tui-base/](packages/tui-base/) and [packages/panel-kit/](packages/panel-kit/) — the view stack and panel primitives the Shell is built on.

---

<div align="center">
  <p><strong>If this TUI makes your terminal feel like the app</strong></p>
  <p><a href="https://github.com/fan56/dsh-opentui/stargazers">Star it on GitHub</a> · <a href="https://xhslink.cn/o/Qf1iWPJZiM">Follow the author on Xiaohongshu</a></p>
  <p><sub>Apache-2.0 License · <a href="https://github.com/fan56/dsh-opentui">fan56/dsh-opentui</a></sub></p>
</div>
