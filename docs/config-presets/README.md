# Configuration presets (CPM_CONFIG_FILE)

English · [简体中文](README.zh-CN.md) · [Developer guide](../index.md)

Precedence is **file > Settings (database) > code defaults**. Keys in the file are read-only in Settings; restart after editing. Include only the keys you want to override. Settings continues to manage all others. See the [configuration reference](../config-reference.md).

```sh
# Start with this preset, or copy its contents to ~/.cpm-harness/config.json
CPM_CONFIG_FILE=docs/config-presets/headless-sandbox.json node packages/core/dist/index.js
```

For larger configurations, point `CPM_CONFIG_FILE` at a root file and split foreground, background and tool settings with `$include`. Paths resolve relative to the file declaring them.

```json
{
  "$include": ["./config/foreground.json", "./config/background.json", "./config/tools.json"]
}
```

Later entries override earlier ones. The root overrides all includes. Missing, malformed or circular files are skipped individually. Check `GET /api/v1/config/source` for diagnostics or hover over a configuration file badge in Settings to see its source.

Export a preset with `GET /api/v1/config/export` (redacted, changed non-default settings only) or `node scripts/export-config.mjs --db <database> --out <file>` (optionally with `--exclude` or `--set`). Use the output directly as `CPM_CONFIG_FILE`.

## Available presets

| File | Environment | Behavior |
| --- | --- | --- |
| None | **Local desktop** (default) | Canvas (`canvas.*`), opening paths (`open_path`) and direct web reads (`read_web` / search by URL) are on. For browser control, enable `browser` (Playwright MCP) in the task model's MCP settings. |
| [headless-sandbox.json](headless-sandbox.json) | **Headless or sandbox** | Disables desktop-dependent features. Direct web reads and canvases still work because the browser renders canvases. |

## What changes in headless mode

- `brain-tools.openPathEnabled: false` removes `open_path` from the tool list. It would otherwise report that the desktop is unavailable, costing tokens and an unnecessary call.
- Leave the `browser` entry in `mcp.servers` off. It would start Chrome on the host. **The entire array is one key**: setting it in a file locks server switches and authentication overrides in the UI. Omit it to manage servers in Settings.
- Add endpoints, keys, recording and perception options as needed. See the [reference](../config-reference.md) and [defaults](../config.example.json).

> Secrets use file > Settings > environment. Empty strings are skipped, so a redacted template can be used as is. If you store secrets in plaintext, restrict file access (for example, `chmod 600`).
