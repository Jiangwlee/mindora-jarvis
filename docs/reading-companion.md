# Browser reading companion

English · [简体中文](reading-companion.zh-CN.md) · [Developer guide](index.md)

## 1. Enable the extension

The companion is off by default. Enable it in **Settings → Reading companion** and export the extension. Open the extensions page in a Chromium browser, enable Developer mode, choose **Load unpacked** and select the exported directory. Its `config.js` contains a local connection token. Do not commit or share it.

## 2. Data flow

The [extension](../packages/core/src/plugins/reading-companion/extension/) reads the structure of the current tab and assigns numbers to paragraphs and controls. The [local plugin](../packages/core/src/plugins/reading-companion/) communicates over a token-authenticated loopback WebSocket. With the main switch off, it does not listen on a port.

## 3. Messages

The extension uses `hello` and `ping` to establish and maintain the connection. Commands and results pair by `id`. Page changes and user clicks arrive as events. See the [shared protocol](../packages/protocol/src/reading-companion.ts).

## 4. Foreground tools

`page_read`, `page_highlight` and `page_tour` read, locate and explain content step by step. The switch is `o5-adapter.readingCompanionEnabled`.

## 5. Background tools

`brain-tools.pageReadEnabled` controls long reads and tour preparation. Translation and browser actions have separate switches. Translation sends the page text to the task model. Tool permissions govern clicks, form entry and tab operations.

## 6. Configuration and diagnostics

After changing the port or token, export and reload the extension. Check `GET /api/v1/reading-companion/status` for connection status. See [settings](config-reference.md#reading-companion) and the [tool guide](user-guide.md).
