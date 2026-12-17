# 07 测试架构（门禁阶梯的职责分层）

> 出处约定见 [README.md](README.md)。**命令表、何时必跑、判绿口径的逐层清单在 `docs/workflows/README.md` 的「测试架构总表」**；本文只说明每层**守什么结构不变量、为什么不能互相替代**，不复制那张表。评审分档协议见 `docs/workflows/w4-review-gate.md`。

## 7.1 判绿通则（结构约束）

判绿通则的权威表述在 `docs/workflows/README.md`（测试总表末段：机器可判才进门禁、环境不可达显式豁免、既有断言零删除）。本节只钉其结构属性：门禁是回归网，删除断言等于静默降覆盖（`024-s2-credentials-slice.md:109-115`）。

## 7.2 阶梯的六层职责

| 层 | 守的结构不变量 | 为什么不能被上一层替代 | 出处 |
|---|---|---|---|
| 单测（默认 `node scripts/test-parallel.mjs --tier unit`；逃生口 `test:tier:unit` = `node scripts/test-tier.mjs unit`，只 unit 分类；逐包全量 `for p in packages/*/; do (cd "$p" && bun test); done` 跑包内全部测试，两者不等价） | bridge/seam 逻辑、投影字段集、seq 判序、负例（NOT_WIRED/BAD_PARAMS/stream 四件套）；捕获栈矩阵与帧计数 | 纯函数/模块级，无 bundle、无宿主、无终端 | `packages/tui-base/test/focus-router.test.tsx`；`024-s2-credentials-slice.md:109-115`（既有断言零删除） |
| 契约门禁（现 **PASS=22**，0.24 起于 14 项，W2 逐批扩到 22） | CapIR/capcontract 字节级自洽、引用完整、`@deepseek-ai` 扫描零、声明行覆盖、无裸 `ctx.<service>`、`wired_protocol` 名集、`wired_manual==0`、host-face provenance(#9)、dispatch 可执行(#10)、#11–#16 deny/PARAMS/SERVICE/PROJECTED/通用放行/写 confirm 集、#17 写闸、#18 SCOPE 表 | 只跑纯 Node 对已提交文件，不联网、不构建；#9/#10 由臆造 Face 红事件立 | `scripts/check-capcontract.mjs:1-21,250-304,349-411`；`docs/workflows/README.md:61`；`024-base-core-review-oldfox.md:30-49`；本刀复跑 `PASS=22 NOT_RUN=0 FAIL=0` |
| 真机配方（名 verify70，实 64 项） | 真 TUI 起机、composer、pane-focus、palette、settings/agents、80x24、auto-resume 等**只有真实渲染才暴露**的行为 | keymap 病史全是真渲染才现形的 P0；无需 runner 条件 | `scripts/real-client-gate.sh:4,249-256`；`024-s6-review-oldfox.md:63-73`（「70」为陈旧文案，真实 64）；v3 `:108` |
| E2E families（**旧 podman 容器层已于 025-w3-2 下线**） | pack 门禁 + CapIR 能力域 + 握手/降级 + sessionId 隔离 + exit code + keymap/modality + verify-gate 的**跨进程/跨会话**行为；旧容器槽现记 **NOT RUN（≠ PASS、不计绿）**，`--skip-container` 保留为 no-op | 单元层看不到进程边界、sessionId 串台与信号退出码；容器环境与本层始终是两套、互不冒充（A.5 接管表 STOP=0） | `e2e/families/run-all.sh:73-82`；`e2e/families/FLAKY-LAWS.md` 顶部状态注（§2/§3/§4/§6 历史、§1/§5 在役）；`docs/adr/0013-legacy-container-e2e-retirement.md`；`.proof/025-w3-2/01-legacy-retirement/takeover-table.md`；`024-e2e-rework.md:22-31,64-74` |
| pack / 冷启动 | tarball 只含 dist/bridge、无 `@deepseek-ai` 副本、fresh-prefix 安装、握手；桥 bundle 内 `@deepseek-ai/*` 仅 import | 验证分发形态与 symlink 依赖，源码层门禁看不到 npm tarball | `024-s1-model-slice.md:88,91`；`docs/adr/0009-inprocess-session-bridge.md:48`；CI `Pack / cold start / bridge handshake` job |
| 干净 worktree + frozen-lockfile | 无手工软链依赖、lockfile 最新 | 0.9.6 教训；多 worktree 交叉污染会使 green 不可信 | `024-s6-legacy-slice.md:334-338`；`024-tag-premise-adjudication-oldfox.md:83` |

另有一条**证据 sink backstop**：脱敏扫描（`scripts/scan-stdio-secrets.mjs`）只在证据采集最后一步跑，self-test 每 pattern 命中 + 证据零命中（`024-s4-pkce-slice.md:77,114`）。它是采集侧防线，不是功能门禁（见 [06](06-security-privacy.md)）。

## 7.3 已知 flake 与「70 vs 64」口径

- verify 门禁既存 flake：5 复跑中 1 次 63/64（composer branch segment 首帧 paint 时序，非能力面回归；`024-tag-premise-adjudication-oldfox.md:87`）。处理按 w4 分档法，不自判豁免。
- shell ft 层已知 flake（2026-12-16，CI Ubuntu，PR #101 头 `9373f09`）：`key routing vs focus scopes (Home/End, pure transcript state) > session.first ctrl+home leg jumps to the top; ctrl+g no longer routes there`（`packages/shell/test/key-routing-ft.test.tsx`）首跑失败一次，单文件重跑通过，同代码 macOS 通过。重跑口径：在包根（bunfig 的 `[test].preload` 只在包根生效）单文件重跑一次 `cd packages/shell && bun test test/key-routing-ft.test.tsx`；重跑一次仍红就停下排查，不豁免、不继续重试。
- tui-base ft 层已知 flake（2026-12-17 03:11–03:13Z，CI macOS，PR #104 run `49965515705` 首跑，域 ft-tui-base-1）：`ask panel body (spec §2-§5, §8) > selection is a glyph: selected-but-not-cursor is distinguishable without colour`（`packages/tui-base/test/ask-panel.test.tsx`）首跑失败一次、之后通过，期间代码未变（#104 未改 `packages/` 下任何文件）；同一用例在 PR #105 的 run `49965562612` 中通过。重跑口径同 shell ft 条目：单文件重跑一次，再红停下排查。
- tui-base ft 层已知 flake（2026-12-17 03:11–03:13Z，CI macOS，PR #105 run `49965562612` 首跑，域 ft-tui-base-2）：`turn-cancel ctrl+c quit dialog (real renderer, DialogConfirm stack) > idle: a single ctrl+c opens the quit dialog (no interrupt, no quit yet)`（`packages/tui-base/test/turn-cancel-ft.test.tsx`）首跑失败一次；#105 只改 bridge，03:34 重跑通过；同一用例在 PR #104 的 run `49965515705` 中通过。重跑口径同 shell ft 条目：单文件重跑一次，再红停下排查。
- **verify70 终态 64/64**：波3 w3-1 boot 有界轮询修复后首跑 `verify70.log` 即 `exit 0 (all 64 items)`，`item 60` 以真分支名画在顶边框；w1b 遗留 3 项 NOT RUN（2× `autoResume:"last"` + composer-git）全转绿（`.proof/025-w3-1/03-gate-wrapper.log`、`:verify70.log:91-98`；`025-w3-review-oldfox.md` §3.2）。禁区不重跑，64/64 已终裁。
- `real-client-gate.sh` 的「70 items」是陈旧文案（现脚本头已统一 64，:368 分节尾巴属无害注释），实际 64 项（`024-s6-review-oldfox.md:63-73`）；`docs/workflows/README.md` 已如实登记。
- CI `real-client` job skipped 是 workflow 条件（`vars.DSH_REAL_CLIENT_GATE` 未开），非失败；本地 `real-client-gate.sh` 实跑 PASS，两者不互相冒充（`024-tag-premise-adjudication-oldfox.md:88`）。
- **I-1 教训（服务键探针 ≠ lookup 语义可达，波2 执行报告 §5）**：A-1 `ctx.get(service)` 成功只证 cordis 注册在档，不证参数 lookup 语义可达——批内中间态 goals 面 string agentId 经宿主 `assertLive` 必败，单测 mock host 用 string 断言通过发现不了，只有真机 discovery 暴露。scope 家族 id 首参是 lookup 语义（wire 收字符串、宿主收活体对象），须带 lookup 语义探针或依赖 W2-0 data-driven resolver 底座（AMEND-5 §11.1），不按旧 §2 原文省略 resolver。这解释「单测全绿≠真机可用」，是测试层次不可互相替代的实证（`.proof/025-w2-5/18-goal-lookup-finding.md`）。

## 7.4 与 workflows 的接口

- 每层**命令、触发时机、判绿短语** → `docs/workflows/README.md:58-68`。
- 门禁阶梯执行顺序（每片） → `docs/workflows/w1-capability-slice.md` / `w2-command-face.md`。
- RED 停车、裁决即终稿、verify70 五档表 → `docs/workflows/w4-review-gate.md`。
- 发版 tag 前提十项对账 → `docs/workflows/w6-release.md`。
- 底座 V1–V4 全绿与冻结门槛 → `024-base-frozen.md:5-15`。

## 7.5 并行执行层（testpar-01，2026-12-11）

并行层是**执行编排，不是新的门禁层**：不改变 7.2 阶梯任何一层的职责与判绿口径，
只把同一批测试按"域"并发跑（`scripts/test-parallel.mjs` + 域表
`scripts/lib/parallel-domains.mjs`，共 24 域三类）。**自 2026-12-11 起它是默认测试入口**
（ci.yml `test` job 与 release.yml `publish` job 均以 `--tier unit,ft` 跑门禁）；
`scripts/test-tier.mjs` 作为逃生口保留、未删除、零改动（别名 `test:tier:*`），仍是分类
唯一事实源。分层定义与入口命令见 `docs/testing.md` §1.4。

- **域表三类**：bun-test 类 6 域（worker 池 N=min(CPU,8)，每包子进程、cwd=包根——bun
  只读 cwd 的 bunfig.toml，缺 `[test].preload` 时响应式测试静默空转且照常绿，逐包 cwd
  是结构性防线）；real-host 互斥类 12 域；comp 类 6 域（requireEnv 预检：dsh CLI /
  tmux / registry 可达，缺失 NOT RUN exit 2，**不算过**）。
- **real-host 互斥类（类内 N=1）**：凡 spawn 真 dsh 客户端 / mock-llm / 命名 tmux
  会话的域，类内串行——e2e families 族串行纪律（`e2e/families/FLAKY-LAWS.md` §4）与
  **025-w1a 孤儿进程竞态事故史**不在并行线重开，这是该类存在的理由。comp 六域按 design
  §2.4 成员口径并入同一互斥链（排 real-host 队列之后单链顺序执行，无第二条并发循环；
  comp 活宿主与任何 real-host 域零重叠——verifygate=real-client-gate 的孤儿 dsh 预检
  不误判）。`e2e-family-00pack`
  排类首位并持**全局 barrier**：它经 packages/shell prepack 重建 dist/bridge，而
  unit-shell / bridge smoke 域读该产物，barrier 运行窗内 bun-test worker 不放行
  （runner timeline 可证，预注册 ②b/⑪）。
- **real-client-gate 维持串行**：verify-gate 族（`e2e-family-verifygate` 域）复用
  `scripts/real-client-gate.sh`（脚本自带全局互斥锁，`real-client-gate.sh:371`），
  真机门的历史互斥不因并行层放松；并行线只以 `--out` 注入输出目录，门本身零改动。
- **两道防线对假绿**：① case 对账——并行逐域 case 合计 == 串行基线合计
  （`.proof/testpar-01/baseline.json`，按层分别对账），兜 skipIf 缺产物假绿；②
  `verify:` 名字哨兵——携带 `verify:` 测试名的文件必须在输出出现 `(pass) verify:` 行，
  否则域红（兜 bunfig 空转；与 ci.yml `bun test -t '^verify:'` 腿同源）。
- **与 08 冻结面的关系**：并行层对既有测试文件与断言**零删改**（预注册唯一白名单 =
  `packages/shell/test/fresh-home-provision.test.ts`，更新非删除、旧值逐字留注释），
  `test-tier.mjs` 与 FLAKY-LAWS 零改动；[08-frozen-surfaces.md](08-frozen-surfaces.md)
  的既有断言零删改原则不受并行层影响。

## 维护责任

门禁层数、某层的判定职责或已知 flake/口径（70 vs 64）变化时更新本文档；仅调整命令参数或触发时机（不改职责）时只更新 workflows 的测试总表。
