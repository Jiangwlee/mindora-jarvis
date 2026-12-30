# Desktop pet: windows and sessions

English · [简体中文](desktop-pet.zh-CN.md) · [Developer guide](index.md)

The desktop shell owns the window, the web page handles interaction and the local service manages the session. Section numbers match the contract references in the source.

## 1. Interaction

Click the pet to start a conversation or interrupt speech during a call. Drag to reposition it. When ending the call, you can choose whether to stop unfinished background tasks.

## 2. Configuration

The [pet plugin](../packages/core/src/plugins/pet/index.ts) exposes the [settings](config-reference.md#pet). `enabled` controls the window and `pinMode` controls pinning and hiding. Leave `role` empty for the manifest default. `scale` and `uiScale` control window size and interface scaling independently.

## 3. Startup handshake

After the appearance line and before ready, the [local service](../packages/admin-server/src/desktop.ts) prints `[cpm-harness:pet]` and a single line of JSON containing `enabled`, `pinMode`, `startWithMainHidden` and `allWorkspaces`. It repeats this when settings change.

## 4. Native window

[pet.rs](../desktop/src-tauri/src/pet.rs) creates, positions and manages the window and lets clicks pass through transparent areas. Only the pet window can use the commands wrapped by [shell.ts](../apps/admin-web/src/pet/shell.ts).

## 5. Menu

The native menu shows the main window, navigates and quits. The page handles the call, mute, character and size controls. Browser previews use an in-page menu.

The main interface reports its language via `desktop_report_locale`; the pet page lacks that permission. The context menu and menu bar share this setting. Native menus support Chinese and English, falling back to English for other languages. IDs stay the same across languages. See [page messages](../apps/admin-web/src/i18n/messages/en/pet.ts) and [native strings](../desktop/src-tauri/src/menu_i18n.rs).

## 6. Character packages

The [bundled manifest](../apps/admin-web/public/pet/role-packages/index.json) includes **Nova** (default) and **Orb**. Obtain the Live2D runtime and character assets separately under their respective licenses. See [Live2D setup](pet-live2d.md).

## 7. Page

Move the pointer near the pet to switch the app's microphone. Click the captions during a call to type. On macOS, command mode supports [LivePilot voice delegation](livepilot-cua.md).

The entry point is [pet.html](../apps/admin-web/pet.html), served at `/pet`. See [src/pet](../apps/admin-web/src/pet/) for rendering, gestures and state transitions.

## 8. Session ownership

Only one window, either the main window or the pet, captures and sends audio. Other windows follow via `GET /api/v1/interaction/live` and the admin WebSocket, filling gaps by session and sequence number.

## 9. Settings

The settings page and context menu use the same character manifest and write the same settings. Neither can override keys pinned by a configuration file.

## 10. Verification

When changing fields shared across layers, check the configuration, handshake and actual window behavior together. See [desktop-pet.test.ts](../packages/admin-server/test/desktop-pet.test.ts) and [shell debugging](../desktop/README.md#开发调试).

## 11. Wake to talk

`pet.wakeToTalk` is off by default. When enabled, the microphone stays open while idle for local wake word detection. On a match, the app releases the idle capture before starting a normal voice session. See [privacy details](user-guide.md).
