# Fast Browser MCP v2 (`fast-browser-mcp`)

High-speed **MCP Server + Chrome Extension (Manifest V3)** to directly control your **live, logged-in Google Chrome profile** from **Antigravity** and **Claude**.

## v2 Capabilities
1. **Event-Based Smart Settle:** Tracks live XHR/fetch requests + DOM `MutationObserver` quiet windows instead of slow fixed sleeps.
2. **Delta (`diff: true`) & `viewportOnly` Snapshots:** Cuts LLM token usage and latency by 50%+ on long pages/feeds.
3. **One-Shot Intent Actions (`click_text`, `fill_label`):** Click buttons or fill labeled inputs in 1 call without taking a snapshot first.
4. **Cross-Origin `iframe` Indexing:** Uses `allFrames: true` + frame ref mapping to read and interact inside embedded widgets/iframes.
5. **Self-Healing Macros:** Stores resilient fallback chains (`role`, `label`, `text`, `placeholder`, `name`, `selector`) and reports when broken selectors are auto-healed.
6. **Post-Action Verification:** Automatically reports URL changes, visible toast/alert messages, and any new `4xx/5xx` network or console errors after every `browser_act`.
7. **Background API Capture (`browser_network`):** Inspect XHR/fetch requests and read raw JSON API responses directly without DOM scraping.
8. **Human-in-the-Loop Pause (`wait_for_human`):** Renders an on-page banner (`Continue AI ▶`) so you can safely complete OTP/2FA/payment steps manually and let the AI resume.
9. **Live Macro Recorder (Toolbar Popup):** Record clicks and form fills directly in Chrome into `~/.fast-browser-mcp/macros/` (never records plaintext passwords) for `<1s` zero-token replay.
10. **Local File Upload (`upload`):** Attach local files directly into `<input type="file">` via CDP `DOM.setFileInputFiles`.

---

## Setup & Reload

1. **Chrome Extension (`chrome://extensions`):**
   - Path: `/mnt/Work/Projects/fast-browser-mcp/extension`
   - Click **Reload (`↻`)** after updates.
2. **Antigravity (`~/.gemini/config/mcp_config.json`):**
   - Refresh via **Additional Options (`...`) → MCP Servers → Refresh**.
3. **Background Bridge Service:**
   - Managed automatically via `systemctl --user status fast-browser-bridge.service`.
