# Appearance and color palettes

English · [简体中文](appearance-and-palettes.zh-CN.md) · [Developer guide](index.md)

The main and coding interfaces both offer standard and glass themes. Check changes in the browser and desktop shell, especially the light or dark appearance on first paint and after switching palettes.

- **Palettes:** the [main app](../apps/admin-web/src/theme/palettes.ts) and [coding app](../apps/coding-web/src/theme/palettes.ts) maintain their own palettes. Use theme variables in components.
- **Scope:** put glass styles under `html[data-cpm-theme='glass']`. Use CSS fallbacks where native materials are unavailable.
- **Windows:** the [native layer](../desktop/src-tauri/src/appearance.rs) sets materials, transparency and title bars using the [sidecar handshake](../desktop/README.md). Detect optional capabilities and respect the system's Reduce Transparency setting.
- **Verification:** try light and dark modes, switching back to the standard theme, resizing and a fresh launch. On macOS, `bash desktop/dev/test-shell.sh` opens a real window.

[Settings](config-reference.md#appearance) · [Platform differences](multiplatform.md)
