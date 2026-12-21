<div align="center">
  <h1 align="center">dsh-opentui</h1>
  <p><strong>终端即应用。</strong><br><a href="https://github.com/deepseek-ai/deepseek-harness">dsh</a> 的下一代 TUI —— OpenTUI + Solid，跑在 Bun 上。</p>
  <p>
    <a href="https://www.npmjs.com/package/@aiwayds/dsh-opentui"><img src="https://img.shields.io/npm/v/@aiwayds/dsh-opentui" alt="npm version"></a>
    <a href="https://github.com/fan56/dsh-opentui/actions/workflows/ci.yml"><img src="https://github.com/fan56/dsh-opentui/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
    <a href="https://github.com/fan56/dsh-opentui/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-2f6f4f" alt="License: Apache-2.0"></a>
    <a href="https://github.com/fan56/dsh-opentui/stargazers"><img src="https://img.shields.io/github/stars/fan56/dsh-opentui" alt="GitHub stars"></a>
  </p>
  <p><a href="README.md">English</a> | 简体中文</p>
</div>

<div align="center">
  <h3>觉得好用？<a href="https://github.com/fan56/dsh-opentui/stargazers">去 GitHub 点个 Star</a>，<br>再到 <a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书</a> 关注作者。</h3>
</div>

## 功能亮点

- **真正的 Agent TUI，不是日志尾巴。** 输入问题，整个过程就地展开：思考流暗色滚动，写类工具弹出审批卡，回复以 Markdown 渲染——提问、审批、看答案，手不离键盘。
- **默认安全。** 写类工具（`bash` / `write` / `edit` / `apply_patch`）执行前先问你——Enter 放行一次，Esc 拒绝，工作区之外的写入被沙箱直接拒绝；只读工具直接放行。老手可用 `DSH_OPENTUI_APPROVAL_GATE=off` 关掉审批门。
- **界面中英双语。** 面板、提示、对话框全部内置中英两套文案，`/language` 随时切换。
- **34 套主题开箱即用。** 默认 `dsh-blue`；`/theme` 在 34 套内置主题间切换，另有跟随终端配色生成的 `system` 主题。动效系统（`/motion`）在 tmux、SSH、非真彩终端上自动降级。
- **沿用你现有的 dsh 配置。** 模型默认值来自宿主，provider 地址与 API key 来自 `$DSH_HOME`；工作区里的 `./.dsh/config.yml` 可覆盖主题与模型偏好；环境变量 `DSH_OPENTUI_THEME` / `DSH_OPENTUI_MODEL` 优先级最高。
- **完整命令面，接的是真实宿主数据。** 30 多个斜杠命令由会话桥驱动——`/model`、`/btw` 边问、`/plugins` 插件管理、`/goal`、`/search`、`/history`、`/subagents`、`/skills`、`/settings`、`/preset`、`/permission`、`/prune` 等。`/help` 查看全部。
- **会话找得回来。** `/search` 全文检索历史会话，`/resume` 支持回填与分叉，`/subagents` 实时查看子代理并可插话、叫停。自动恢复上次会话是可选项（`--resume-last`），普通启动总是开新会话。
- **首次启动自动接线。** 自动开通 `opentui-monday` profile，装好 18 个默认伴生插件（orchestrator、vault、MCP adapter、web search、cron、topics memory、feishu 等），每次启动自愈校验桥副本；`dsh-opentui upgrade` 从 npm 升级启动器。

## 演示

<p align="center"><kbd>你提问</kbd> → <kbd>思考流滚动</kbd> → <kbd>写工具？审批卡——Enter / Esc</kbd> → <kbd>回复以 Markdown 渲染</kbd></p>

会话记录与输入框是两个面板：<kbd>F6</kbd>（或点击）切换焦点；获得焦点的面板带粗边框，另一个变暗。

## 安装

前置要求：

- [Bun](https://bun.sh) >= 1.3.14（`npm i -g bun`）——客户端 bundle 的运行时
- dsh CLI（`npm i -g @deepseek-ai/dsh`）——会话载体；支持的宿主版本窗口为 `>=0.3.0-rc.1 <0.4.0`
- Node >= 26.13.1（24.22 LTS 线也可）——运行 `dsh-opentui` 启动器

```bash
npm i -g @aiwayds/dsh-opentui
dsh-opentui
```

首次启动会自动开通 `opentui-monday` profile 并进入 TUI——没有重启环节，在任意终端里运行即可。启动器全部参数见 `dsh-opentui --help`（`--resume-last`、`--session <id>`、`--repair-bridge` 等）。

## 上手

| 你想 | 怎么做 |
|---|---|
| 提个问题 | 在输入框输入，按 Enter |
| 切换焦点 | <kbd>F6</kbd> 或点击；↑/↓ 逐行滚动，PgUp/PgDn 翻页，Home/End 跳顶底 |
| 停止运行中的回合 | Esc，再 Esc，然后确认——同时停掉回合**和**所有活跃子代理 |
| 退出 | Ctrl+C 打开退出确认对话框——不会因为误按键直接退出 |
| 切换界面语言 | `/language` |
| 换主题 / 动效 | `/theme` · `/motion` |
| 恢复上次会话 | 启动时加 `--resume-last`，或在 profile 配置里设 `"autoResume": "last"` |
| 查看全部命令 | `/help` |

## 更多细节

- [CONTEXT.md](CONTEXT.md) —— 仓库术语表。
- [docs/architecture/](docs/architecture/) —— 系统拓扑、能力层、安全与隐私说明。
- [docs/adr/](docs/adr/) —— 架构决策记录（Solid 渲染层、进程内桥、CapIR 分发等）。
- [CHANGELOG.md](CHANGELOG.md) —— 近期版本变更。
- [packages/tui-base/](packages/tui-base/) 与 [packages/panel-kit/](packages/panel-kit/) —— Shell 所依赖的视图栈与面板原语。

---

<div align="center">
  <p><strong>如果这个 TUI 让你的终端像了个真正的应用</strong></p>
  <p><a href="https://github.com/fan56/dsh-opentui/stargazers">去 GitHub 点个 Star</a> · <a href="https://xhslink.cn/o/Qf1iWPJZiM">到小红书关注作者</a></p>
  <p><sub>Apache-2.0 License · <a href="https://github.com/fan56/dsh-opentui">fan56/dsh-opentui</a></sub></p>
</div>
