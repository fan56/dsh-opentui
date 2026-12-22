# ADR-0015: Cross-Process Plugin UI Architecture & Multi-Version Jump-Upgrade Invariants

Date: 2026-12-22
Status: accepted

## Context

`dsh-opentui` runs across two separate processes and runtimes: a Node/Cordis host and a Bun/`@opentui/solid` client. Today, plugins lack a clean UI extension seam:

- `dsh-orchestrator` UI is hardcoded directly inside `packages/tui-base` (4,365+ LOC across 5 files plus `packages/bridge/src/orchestrator-events.ts`).
- `packages/panel-kit` is private and coexists with legacy vendored dialogs (`src/ui/dialog*.tsx`).
- Only a small subset of OpenTUI 0.8.1 primitives is used; `SlotRegistry` and `@opentui/core/runtime-plugin` are unused.
- Production users jump across multiple versions via `dsh-opentui upgrade`, which only replaces the `@aiwayds/dsh-opentui` package and performs no pre-migration on profiles, configs, or companions.

This ADR extends [ADR-0002](./0002-two-channels-no-shim.md) to the cross-process client-mode architecture and fixes the upgrade compatibility invariants required for multi-version jumps.

## Decision

### 1. Two-Tier Cross-Process Plugin UI Architecture

#### Tier A — Declarative Surface Protocol (`@aiwayds/dsh-ui-protocol`, types-only)

- The host bridge exposes an optional Cordis service `ctx.uiSurface` with zero runtime dependencies on Solid, OpenTUI, or Bun.
- Service surface: `status`, `dock`, `panel`, `transcriptCard`, `onSessionReplay`, `settingsSection`, `command`, `toast`, `confirm`, and `pick`.
- Typed `UiBlock` primitives map 1:1 to OpenTUI 0.8.1 native renderables:
  - `markdown`, `code` (+ `line-number`), `diff`, `table` (`text-table`), `list` (`select`), `tabs` (`tab-select`), `form`, `card`, `progress`, `badges`, `kv`, `text`, `divider`.
  - Unknown block types carry optional `fallbackText` for forward compatibility and degrade gracefully without crashing the TUI.
- **Interaction model**: the client handles immediate interactive state locally (filtering, tab switching, form edits, scrolling). Only explicit actions and submits cross stdio via `surface.action` RPC.
- **Wire protocol (additive JSON-lines)**:
  - Host → Client: `surface.upsert`, `surface.remove`, `surface.open`, `surface.close`, `surface.toast`.
  - Client → Host: `surface.snapshot`, `surface.action`, `surface.replay`.
  - Bridge coalesces updates at ≤20Hz per `(pluginId, surfaceId)` and enforces frame-size and dock-line quotas with per-plugin error containment.
- **Reference plugins (public)**: `dsh-llm-stats`, `dsh-cron`, `dsh-mcp-adapter`. (`dsh-workflow` is a private repository and is explicitly out of scope.)

#### Tier B — Client-Side OpenTUI Slot Plugins + Public `@aiwayds/dsh-opentui-kit` SDK

- `@dsh-opentui/panel-kit` evolves into the public `@aiwayds/dsh-opentui-kit` package shared by the shell and external Tier-B plugins.
- External plugins installed in the `opentui-monday` profile declare `package.json#dsh.opentui`:
  - `apiVersion: 1`, pre-built ESM `entry`, `slots`, and `eventPrefixes`.
- The client loads plugin entries through `@opentui/core/runtime-plugin` (`createRuntimePlugin`), injecting singleton `@opentui/core`, `@opentui/solid`, `solid-js`, and `@aiwayds/dsh-opentui-kit`, eliminating split `useRenderer` contexts.
- Plugins mount via `@opentui/solid` `createSolidSlotRegistry` into five named slots:
  - `session.statusline`
  - `session.dock`
  - `session.transcript.card`
  - `session.panel`
  - `session.overlay`
- Every slot configures `pluginFailurePlaceholder` so a crashing plugin degrades to an inline notice without affecting the active session.
- Plugins receive a constrained `PluginHostContext` (theme, `syntaxStyle`, locale/i18n, panels, keymap routed through `FocusRouter`, shared `AnimationClock`, and namespace-scoped bridge RPC/events). They must never import internal `tui-base` modules or `BridgeSessionSeam`.
- **Trust boundary**: only plugins declared in the profile manifest are loaded (never code from workspace directories). Escape hatches `--safe-mode` and `DSH_OPENTUI_DISABLE_UI_PLUGINS=1` disable all external UI plugins.
- **Reference plugin**: `dsh-orchestrator` (unified Tier B). While older installed `dsh-orchestrator` versions lack `dsh.opentui`, the built-in adapter remains as a fallback and yields automatically once the plugin declares the slot.

### 2. Multi-Version Jump-Upgrade Invariants

Users may upgrade directly across multiple releases (e.g., `0.2x` / `1.0.0` / `1.0.2` → `1.3` / `2.0`) without running intermediate versions.

1. **Target-owned convergence**: all migration and convergence run inside the target version's boot/provision chain (`bin/dsh-opentui.mjs` + `provision-inproc-profile.mjs`). Never rely on an older `upgrade.mjs` to pre-migrate anything.
2. **Versioned cumulative config migrations**: `config.json` and `ui-state.json` carry an explicit integer `schemaVersion` (absent = `0`). Migrations are append-only pure functions chained `v0 → v1 → ... → CURRENT` in memory before atomic write, preserving unknown keys from future versions and all user preferences.
3. **Append-only patch retirement**: `RETIRED_MANAGED_IDS` and `RETIRED_INSERT_IDS` in `patch-ownership.mjs` only grow; `migration.mjs` stays intact for `0.x` dual-profile jump upgrades.
4. **Fast-path invalidation**: any boot fast-path stamp must hash `(launcherVersion, schemaVersion, bridgeSha256, dshVersion, patchTemplateRevision, companionPolicyHash)` so any jump upgrade forces full convergence on first boot.
5. **Capability negotiation**: bridge handshakes advertise `protocolVersion` and `capabilities[]`. The client enables new UI paths based on declared host/companion capabilities (not assumed version parity) and degrades gracefully when companions lag or start offline.
6. **Snapshot jump-matrix gate**: anonymized historical `$DSH_HOME` config/patch snapshots are tested directly against HEAD in unit CI (`packages/shell/test/jump-upgrade-matrix.test.ts`).

## Consequences

- Zero-build host plugins gain rich native OpenTUI surfaces without taking Solid/OpenTUI/Bun dependencies.
- Rich interactive plugins reuse the shell's OpenTUI kit and runtime singletons with crash isolation.
- Multi-version jump upgrades remain deterministic, idempotent, and safe for user-owned config/providers/plugins.
- Incremental migration order: Phase 0 (this ADR, jump-upgrade net, dead code removal, typecheck, test speed) → Phase 1 (kit + OpenTUI native widgets + fast-path) → Phase 2 (Tier A + Tier B implementation) → Phase 3 (split oversized bridge/seam modules).
