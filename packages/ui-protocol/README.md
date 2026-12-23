# @aiwayds/dsh-ui-protocol

Zero-dependency cross-process plugin UI protocol and Tier-B OpenTUI slot contract for [`dsh-opentui`](https://github.com/fan56/dsh-opentui) (ADR-0015).

- **Tier A (`ctx.uiSurface`)**: declarative `UiBlock` specs, status pills, docks, panels, transcript cards, settings sections, commands, and replay projections.
- **Tier B (`dsh.opentui`)**: `OpenTuiPluginManifest`, `OPENTUI_SLOT_NAMES`, `PluginHostContext`, and pure validators (`validateSurfacePayload`, `validatePluginManifest`).

Host plugins only need this package as a `devDependency` for types; it has zero runtime dependencies on Solid, OpenTUI, or Bun.
