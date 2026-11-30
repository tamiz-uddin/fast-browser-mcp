# Fast Browser MCP v2 (`fast-browser-mcp`)

High-speed **MCP Server + Chrome Extension (Manifest V3)** to directly control your **live, logged-in Google Chrome profile** from **Claude Code**, **Claude Desktop** and **Antigravity**.

## Contents

- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Setup](#setup)
- [Connecting MCP clients](#connecting-mcp-clients)
- [Always-on bridge service (Linux, systemd)](#always-on-bridge-service-linux-systemd)
- [Extension popup](#extension-popup)
- [Tools](#tools)
- [Updating after code changes](#updating-after-code-changes)
- [Troubleshooting](#troubleshooting)
- [Security notes](#security-notes)
- [Configuration reference](#configuration-reference)
- [Development](#development)

---

## How it works

```
Claude Code / Claude Desktop / Antigravity
        │  stdio (MCP)
        ▼
MCP server  (node dist/index.js)
        │  HTTP POST /rpc  (Bearer token)      ← only when another process already hosts the bridge
        ▼
Bridge      (127.0.0.1:19222, hosted by the MCP server or by the systemd service)
        │  WebSocket /ws?token=…  (extension origin only)
        ▼
Chrome extension (service worker + content script)  →  your real Chrome tabs
```

- The **MCP server** exposes the `browser_*` tools to the AI client over stdio.
- The **bridge** is a small HTTP/WebSocket server on `127.0.0.1:19222`. On startup the MCP server checks whether a bridge is already running. If one is, it relays commands to it via `POST /rpc`. If not, it hosts the bridge itself.
- The **Chrome extension** connects out to the bridge over WebSocket and runs commands in your tabs, using the Chrome Debugger Protocol (CDP) for real mouse and keyboard input.
- Authentication uses a random token stored in `~/.fast-browser-mcp/token`. The same token is copied into `extension/bridge-config.json` so the extension can read it.

## Requirements

- Node.js 18 or later (`fetch` and `AbortSignal.timeout` are used)
- Google Chrome (or another Chromium browser that supports Manifest V3 and `chrome.debugger`)
- An MCP client: Claude Code, Claude Desktop or Antigravity

## Setup

Run these steps in order. The extension reads `bridge-config.json` at startup, so create it (step 2) before loading the extension (step 3).

### 1. Install and build

```bash
git clone https://github.com/tamiz-uddin/fast-browser-mcp.git
cd fast-browser-mcp
npm install
npm run build
```

### 2. Create the token and the extension config

```bash
npm run sync-token
```

This creates:

| File | Contents |
| --- | --- |
| `~/.fast-browser-mcp/token` | Bridge token (mode `0600`) |
| `extension/bridge-config.json` | `{ host, port, token }` read by the extension (git-ignored) |

The MCP server and the bridge also run this sync on every start, so the files are recreated if they are missing.

### 3. Load the Chrome extension

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder of this repository.
4. Pin **Fast Browser MCP Bridge** to the toolbar so you can see its status badge.

If you loaded the extension before running step 2, click **Reload (↻)** on it.

### 4. Connect your MCP client

See [Connecting MCP clients](#connecting-mcp-clients).

### 5. Check the connection

The toolbar badge should show **ON** (green) within about 15 seconds of a bridge starting. To check from a terminal:

```bash
curl -s -H "Authorization: Bearer $(cat ~/.fast-browser-mcp/token)" \
  http://127.0.0.1:19222/status
# {"ok":true,"port":19222,"extensionConnected":true,"extensionInfo":{...,"paused":false,...}}
```

From the AI client you can also call `browser_debug` with `op: "status"`.

## Connecting MCP clients

Replace `/path/to/fast-browser-mcp` with the absolute path of your clone.

### Claude Code

```bash
claude mcp add --scope user fast-browser -- node /path/to/fast-browser-mcp/dist/index.js
claude mcp get fast-browser      # should show: Status: ✔ Connected
```

- `--scope user` makes the server available in every project. Leave it out to add it to the current project only.
- Restart Claude Code (or run `/mcp` in a session) so the `browser_*` tools load. Sessions started before the server was added do not see the tools.
- To remove it: `claude mcp remove fast-browser -s user`

### Claude Desktop

Add this to `claude_desktop_config.json` under `mcpServers`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "fast-browser": {
      "command": "node",
      "args": ["/path/to/fast-browser-mcp/dist/index.js"]
    }
  }
}
```

### Antigravity

Add the same `fast-browser` entry to `~/.gemini/config/mcp_config.json`, then refresh via **Additional Options (`...`) → MCP Servers → Refresh**.

### Using more than one client at once

Only one process can listen on port 19222. The first MCP server to start (or the systemd service) hosts the bridge, and every other MCP server relays to it. If the hosting MCP server exits, the next tool call from another client starts a new bridge automatically. Running the [always-on service](#always-on-bridge-service-linux-systemd) avoids this hand-over entirely.

## Always-on bridge service (Linux, systemd)

Without a running bridge the extension shows **OFF / Waiting for MCP**. This happens whenever no MCP client has the server running. To keep the bridge up from login, install a systemd user service.

Create `~/.config/systemd/user/fast-browser-bridge.service`:

```ini
[Unit]
Description=Fast Browser MCP bridge (local WebSocket for the Chrome extension)
After=default.target

[Service]
Type=simple
WorkingDirectory=/path/to/fast-browser-mcp
ExecStart=/usr/bin/node /path/to/fast-browser-mcp/dist/standalone-bridge.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=default.target
```

Check the Node path with `which node` and adjust `ExecStart` if it differs. Then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now fast-browser-bridge.service
```

Common commands:

```bash
systemctl --user status fast-browser-bridge      # status
systemctl --user restart fast-browser-bridge     # after npm run build
journalctl --user -u fast-browser-bridge -f      # live logs
systemctl --user disable --now fast-browser-bridge   # turn off
```

The MCP server detects the running bridge and relays to it, so the service and Claude Code do not conflict.

Without systemd (macOS, Windows, or for a quick test), run the bridge in a terminal instead:

```bash
npm run bridge
```

## Extension popup

Click the toolbar icon to open the popup.

| Control | What it does |
| --- | --- |
| Status badge | **Connected**, **Waiting for MCP** or **Paused** (see below) |
| Pause / Resume AI Control | Blocks every command from the AI while paused. Saved in `chrome.storage`, so it stays paused across Chrome restarts and extension reloads until you resume. |
| Macro Name + Start Recording | Records your clicks and form fills on the current tab and saves them to `~/.fast-browser-mcp/macros/` for replay with `browser_macro`. Password values are never recorded. |
| Blocked Domains | One domain per line. The AI cannot open or act on these domains or their subdomains. |
| Local Bridge Port / Bridge Token | Manual override. Normally filled in from `bridge-config.json`. **Save & Reconnect** stores the override and reconnects. |

Toolbar badge meanings:

| Badge | Meaning |
| --- | --- |
| **ON** (green) | Connected to the bridge; AI control is active |
| **OFF** (grey) | No bridge on the configured port. Start an MCP client, the systemd service or `npm run bridge`. The extension retries every 15–24 seconds. |
| **PAUS** (amber) | Paused from the popup. Click **Resume AI Control**. The extension never pauses on its own. |
| **REC** (red) | Macro recording in progress |

## Tools

| Tool | Purpose | Main options |
| --- | --- | --- |
| `browser_open` | Manage tabs; returns a snapshot after navigation | `op`: `open`, `list`, `switch`, `close`, `reload`, `back`, `forward` |
| `browser_snapshot` | Numbered list of interactive elements across the page, open Shadow DOM and iframes | `viewportOnly`, `diff`, `ignoreModal`, `screenshot` (annotated JPEG), `maxElements` |
| `browser_act` | Run one or more steps in a single call, then verify the outcome | `steps[]`, `returnSnapshot`, `dialogAction`, `switchToNewTab` |
| `browser_extract` | Clean page content | `text`, `markdown`, `links`, `tables` |
| `browser_network` | Capture XHR/fetch calls and read JSON responses | `enable`, `list`, `get_body`, `clear` |
| `browser_macro` | Self-healing macros with `{{var}}` templates | `list`, `get`, `save`, `run`, `delete` |
| `browser_debug` | Bridge status, console errors and failed requests | `status`, `logs` |

### `browser_act` step actions

| Action | Notes |
| --- | --- |
| `click`, `double_click`, `right_click`, `hover` | Target by `ref`, `selector` or `target` fallbacks |
| `click_text` | Click a button/link by visible text (`value`) without a snapshot |
| `fill`, `fill_label`, `type` | `fill_label` finds the input by label/placeholder (`label`); `submit: true` presses Enter |
| `press` | Key combo in `value`, e.g. `Enter`, `Control+a` |
| `select`, `check` | Dropdown option (`value`) / checkbox state (`checked`) |
| `drag` | Destination via `targetRef`, `targetSelector` or `targetLabel` |
| `scroll` | `direction` and `amount`, or scroll a specific container by `ref` |
| `wait` | Fixed pause of `timeoutMs` ms (default 1000, max 30000), e.g. while an upload finishes |
| `wait_for` | Wait until `selector` or text (`value`) appears, up to `timeoutMs` |
| `wait_for_human` | Shows a **Continue AI ▶** banner so you can complete OTP/2FA/payment by hand |
| `wait_for_download` | Wait for a download to finish |
| `navigate`, `back`, `forward` | URL in `value` for `navigate` |
| `upload` | Attach local files (`filePath` / `filePaths`) to `<input type="file">` via CDP |

### Capabilities

1. **Event-based smart settle:** tracks live XHR/fetch requests and DOM `MutationObserver` quiet windows instead of fixed sleeps.
2. **Delta (`diff: true`) and `viewportOnly` snapshots:** cut token usage and latency on long pages and feeds. Elements scrolled out of view inside a scrolling container (for example a list inside a modal) count as off-screen.
3. **One-shot intent actions (`click_text`, `fill_label`):** click buttons or fill labelled inputs without taking a snapshot first.
4. **Cross-origin iframe indexing:** `allFrames: true` with frame ref mapping to read and act inside embedded widgets.
5. **Self-healing macros:** stores fallback chains (`role`, `label`, `text`, `placeholder`, `name`, `selector`) and reports when a broken selector was healed.
6. **Post-action verification:** reports URL changes, visible toasts/alerts and new `4xx/5xx` network or console errors after every `browser_act`.
7. **Background API capture (`browser_network`):** read raw JSON API responses without DOM scraping.
8. **Human-in-the-loop pause (`wait_for_human`):** on-page banner to hand control to you and back.
9. **Live macro recorder:** record in the popup, replay in under a second with no tokens.
10. **Local file upload (`upload`):** via CDP `DOM.setFileInputFiles`.
11. **Set-of-Mark screenshots:** `screenshot: true` draws numbered boxes matching the snapshot refs. Only the visible part of each element is outlined; clipped elements are not drawn.

## Updating after code changes

| Changed | Do this |
| --- | --- |
| `src/` (MCP server / bridge) | `npm run build`, then restart the MCP client (or `/mcp` in Claude Code) and `systemctl --user restart fast-browser-bridge` if the service is installed |
| `extension/` | Click **Reload (↻)** on the extension in `chrome://extensions` |
| `extension/content-indexer.js` | Also bump the `version` string at the top and bottom of the file. Pages that already have the same version injected skip re-injection and keep running the old code. |

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Badge **OFF** / popup says "Waiting for MCP" | No bridge is running. Start an MCP client, the systemd service or `npm run bridge`. |
| Badge **PAUS** | Paused from the popup. Click **Resume AI Control**. |
| Error "Chrome Extension is not connected…" | The bridge is up but the extension has not connected yet. Wait up to 24 seconds, or reload the extension. Check that `extension/bridge-config.json` exists (`npm run sync-token`). |
| Popup shows "Missing token" | Run `npm run sync-token`, then reload the extension. |
| `401 Unauthorized` from the bridge | The token in the extension or client does not match `~/.fast-browser-mcp/token`. Run `npm run sync-token`, reload the extension, and clear any manual token override in the popup. |
| `browser_*` tools missing in Claude Code | The session started before the server was added, or the server failed to start. Restart Claude Code and run `claude mcp get fast-browser`. |
| Port 19222 already in use by something else | Set `FBM_PORT` for the MCP server/service, run `npm run sync-token` with the same `FBM_PORT`, and reload the extension. |
| "Cannot automate restricted browser page" | `chrome://`, `chrome-extension://`, `devtools://` and the Chrome Web Store cannot be automated. |
| "Domain '…' is blocked" | The domain is in the popup's Blocked Domains list. |

Bridge logs: `journalctl --user -u fast-browser-bridge -f` (service) or the terminal running `npm run bridge`. Extension logs: `chrome://extensions` → **Fast Browser MCP Bridge** → **Service worker** → Console.

## Security notes

- The extension has the `debugger`, `tabs`, `scripting` and `downloads` permissions on `<all_urls>`, and it acts in your **real logged-in profile**. Anything the AI does uses your live sessions. Consider a separate Chrome profile for automation, especially around customer data, payments or admin consoles, and use **Blocked Domains** for sites the AI must never touch.
- The bridge binds to `127.0.0.1` only. `/status` and `/rpc` require `Authorization: Bearer <token>`. The WebSocket requires the token and a `chrome-extension://` origin. Only `/health` is unauthenticated.
- `~/.fast-browser-mcp/token` and `extension/bridge-config.json` both contain the token. `bridge-config.json` is git-ignored. Do not commit or share either file. To rotate the token, delete `~/.fast-browser-mcp/token`, run `npm run sync-token`, restart the bridge and reload the extension.
- The macro recorder never stores password field values.

## Configuration reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `FBM_PORT` | `19222` | Bridge port |
| `FBM_DATA_DIR` | `~/.fast-browser-mcp` | Token and macros directory. Setting it also disables writing `extension/bridge-config.json` (used by tests). |
| `FBM_SKIP_EXTENSION_SYNC` | unset | Set to `1` to stop writing `extension/bridge-config.json` |

Data locations:

| Path | Contents |
| --- | --- |
| `~/.fast-browser-mcp/token` | Bridge token |
| `~/.fast-browser-mcp/macros/` | Saved and recorded macros (JSON) |
| `extension/bridge-config.json` | Token and port for the extension |

Bridge endpoints (all on `127.0.0.1:<port>`):

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Liveness probe used by the extension |
| `GET /status` | Bearer token | Bridge and extension status |
| `POST /rpc` | Bearer token | `{ method, params, timeoutMs }` relay used by secondary MCP servers |
| `WS /ws?token=…` | token + extension origin | Extension connection |

## Development

```bash
npm run dev          # run the MCP server from source (tsx)
npm run bridge       # run the standalone bridge from source
npm run build        # compile to dist/
npm test             # bridge tests
```
