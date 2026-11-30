const DEFAULT_PORT = 19222;
const KEEPALIVE_ALARM = "fbm-keepalive";
const MAX_DEBUG_LOGS = 60;
const MAX_API_CAPTURES = 80;

let ws = null;
let connecting = false;
let state = {
  paused: false,
  blockedDomains: [],
  port: DEFAULT_PORT,
  token: "",
  connected: false,
  lastError: "",
};

let recording = {
  active: false,
  name: "",
  tabId: null,
  startUrl: "",
  steps: [],
};

const pendingMacroSaves = new Map(); // reqId -> { resolve, reject }

// Per-tab state
const attachedTabs = new Set();
const tabLogs = new Map(); // tabId -> { consoleErrors: [], networkErrors: [] }
const tabApiCaptures = new Map(); // tabId -> Map<requestId, ApiEntry>
const tabInflight = new Map(); // tabId -> Map<requestId, { ts, url, type }>
const tabFrameRefs = new Map(); // tabId -> Map<globalRef, { frameId, localRef, frameUrl }>
const tabDialogPolicy = new Map(); // tabId -> { action: "accept" | "dismiss", promptText: string }
const tabDialogs = new Map(); // tabId -> Array<{ type, message, handledAs, ts }>
const recentDownloads = new Map(); // downloadId -> { id, filename, url, state, fileSize, startedAt, completedAt }

if (chrome.downloads) {
  chrome.downloads.onCreated.addListener((item) => {
    recentDownloads.set(item.id, {
      id: item.id,
      filename: item.filename || "",
      url: item.url || "",
      state: item.state || "in_progress",
      fileSize: item.fileSize || 0,
      startedAt: Date.now(),
      completedAt: null,
    });
  });

  chrome.downloads.onChanged.addListener((delta) => {
    const entry = recentDownloads.get(delta.id) || {
      id: delta.id,
      filename: "",
      url: "",
      state: "in_progress",
      fileSize: 0,
      startedAt: Date.now(),
      completedAt: null,
    };
    if (delta.filename?.current) entry.filename = delta.filename.current;
    if (delta.state?.current) {
      entry.state = delta.state.current;
      if (entry.state === "complete") {
        entry.completedAt = Date.now();
        chrome.downloads.search({ id: delta.id }, (items) => {
          if (items?.[0]) {
            entry.filename = items[0].filename || entry.filename;
            entry.fileSize = items[0].fileSize || entry.fileSize;
          }
        });
      }
    }
    recentDownloads.set(delta.id, entry);
    if (recentDownloads.size > 30) {
      const oldest = recentDownloads.keys().next().value;
      if (oldest !== undefined) recentDownloads.delete(oldest);
    }
  });
}

function getTabLogBucket(tabId) {
  if (!tabLogs.has(tabId)) {
    tabLogs.set(tabId, { consoleErrors: [], networkErrors: [] });
  }
  return tabLogs.get(tabId);
}

function getTabApiMap(tabId) {
  if (!tabApiCaptures.has(tabId)) {
    tabApiCaptures.set(tabId, new Map());
  }
  return tabApiCaptures.get(tabId);
}

function getTabInflightMap(tabId) {
  if (!tabInflight.has(tabId)) {
    tabInflight.set(tabId, new Map());
  }
  return tabInflight.get(tabId);
}

function getTabDialogs(tabId) {
  if (!tabDialogs.has(tabId)) {
    tabDialogs.set(tabId, []);
  }
  return tabDialogs.get(tabId);
}

function pushBounded(arr, item, max = MAX_DEBUG_LOGS) {
  arr.push(item);
  if (arr.length > max) arr.shift();
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!tabId) return;
  const bucket = getTabLogBucket(tabId);
  const inflight = getTabInflightMap(tabId);
  const apiMap = getTabApiMap(tabId);

  if (method === "Runtime.consoleAPICalled" && params.type === "error") {
    const text = (params.args || [])
      .map((a) => a.value ?? a.description ?? "")
      .join(" ")
      .slice(0, 300);
    if (!text.includes("chrome-extension://")) {
      pushBounded(bucket.consoleErrors, {
        ts: new Date().toISOString(),
        type: params.type,
        text,
      });
    }
  } else if (method === "Runtime.exceptionThrown") {
    const text =
      params.exceptionDetails?.text ||
      params.exceptionDetails?.exception?.description ||
      "Uncaught exception";
    if (!String(text).includes("chrome-extension://")) {
      pushBounded(bucket.consoleErrors, {
        ts: new Date().toISOString(),
        type: "exception",
        text: String(text).slice(0, 300),
      });
    }
  } else if (method === "Network.requestWillBeSent") {
    const rType = params.type || "";
    const reqUrl = String(params.request?.url || "");
    if (["XHR", "Fetch", "Document"].includes(rType) && !reqUrl.startsWith("data:")) {
      inflight.set(params.requestId, {
        ts: Date.now(),
        url: reqUrl,
        type: rType,
      });
    }
    if (["XHR", "Fetch"].includes(rType)) {
      if (apiMap.size >= MAX_API_CAPTURES) {
        const oldestKey = apiMap.keys().next().value;
        if (oldestKey) apiMap.delete(oldestKey);
      }
      apiMap.set(params.requestId, {
        requestId: params.requestId,
        method: params.request?.method || "GET",
        url: reqUrl.slice(0, 400),
        resourceType: rType,
        status: null,
        mimeType: "",
        ts: new Date().toISOString(),
      });
    }
  } else if (method === "Network.responseReceived") {
    const status = params.response?.status || 0;
    const mimeType = params.response?.mimeType || "";
    if (apiMap.has(params.requestId)) {
      const entry = apiMap.get(params.requestId);
      entry.status = status;
      entry.mimeType = mimeType;
    }
    if (status >= 400) {
      pushBounded(bucket.networkErrors, {
        ts: new Date().toISOString(),
        status,
        url: String(params.response?.url || "").slice(0, 220),
        mimeType,
      });
    }
  } else if (method === "Network.loadingFinished") {
    inflight.delete(params.requestId);
  } else if (method === "Network.loadingFailed") {
    inflight.delete(params.requestId);
    const failedUrl = apiMap.get(params.requestId)?.url || "";
    if (!failedUrl.startsWith("chrome-extension://") && params.type !== "Stylesheet") {
      pushBounded(bucket.networkErrors, {
        ts: new Date().toISOString(),
        status: 0,
        errorText: params.errorText || "Loading failed",
        type: params.type,
      });
    }
  } else if (method === "Page.javascriptDialogOpening") {
    const policy = tabDialogPolicy.get(tabId) || { action: "accept", promptText: "" };
    const accept = policy.action !== "dismiss";
    void chrome.debugger
      .sendCommand({ tabId }, "Page.handleJavaScriptDialog", {
        accept,
        ...(policy.promptText ? { promptText: policy.promptText } : {}),
      })
      .catch(() => {});
    pushBounded(
      getTabDialogs(tabId),
      {
        type: params.type || "alert",
        message: String(params.message || "").slice(0, 300),
        handledAs: accept ? "accept" : "dismiss",
        ts: new Date().toISOString(),
      },
      20
    );
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) {
    attachedTabs.delete(source.tabId);
    tabInflight.delete(source.tabId);
    tabDialogPolicy.delete(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  tabLogs.delete(tabId);
  tabApiCaptures.delete(tabId);
  tabInflight.delete(tabId);
  tabFrameRefs.delete(tabId);
  tabDialogPolicy.delete(tabId);
  tabDialogs.delete(tabId);
  if (recording.active && recording.tabId === tabId) {
    recording = { active: false, name: "", tabId: null, startUrl: "", steps: [] };
    updateBadge();
  }
});

// Re-inject live macro recorder if the recorded tab navigates to a new page
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (recording.active && recording.tabId === tabId && changeInfo.status === "complete") {
    void runInAllFrames(tabId, "startRecorder", {}).catch(() => {});
  }
});

async function loadConfig() {
  let fileCfg = {};
  try {
    const resp = await fetch(chrome.runtime.getURL("bridge-config.json"));
    if (resp.ok) {
      fileCfg = await resp.json();
    }
  } catch {
    // bridge-config.json may not exist yet
  }

  const stored = await chrome.storage.local.get([
    "paused",
    "blockedDomains",
    "customOverride",
    "port",
    "token",
  ]);
  state.paused = Boolean(stored.paused);
  state.blockedDomains = Array.isArray(stored.blockedDomains) ? stored.blockedDomains : [];
  if (stored.customOverride && stored.port && stored.token) {
    state.port = Number(stored.port);
    state.token = String(stored.token).trim();
  } else {
    state.port = Number(fileCfg.port || DEFAULT_PORT);
    state.token = String(fileCfg.token || stored.token || "").trim();
  }
}

function updateBadge() {
  if (recording.active) {
    chrome.action.setBadgeText({ text: "REC" });
    chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  } else if (state.paused) {
    chrome.action.setBadgeText({ text: "PAUS" });
    chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  } else if (state.connected) {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
  } else {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#6b7280" });
  }
}

async function connectBridge() {
  if (
    connecting ||
    (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))
  ) {
    return;
  }
  await loadConfig();
  if (!state.token) {
    state.lastError = "Missing token (run build/sync-token or set in popup)";
    state.connected = false;
    updateBadge();
    return;
  }

  connecting = true;
  try {
    const probe = await fetch(`http://127.0.0.1:${state.port}/health`).catch(() => null);
    if (!probe) {
      connecting = false;
      state.connected = false;
      state.lastError = `Waiting for bridge on 127.0.0.1:${state.port}`;
      updateBadge();
      return;
    }

    const url = `ws://127.0.0.1:${state.port}/ws?token=${encodeURIComponent(state.token)}`;
    const socket = new WebSocket(url);
    ws = socket;

    socket.onopen = () => {
      connecting = false;
      state.connected = true;
      state.lastError = "";
      updateBadge();
      socket.send(
        JSON.stringify({
          type: "hello",
          info: {
            extensionVersion: "2.1.0",
            paused: state.paused,
            userAgent: navigator.userAgent,
          },
        })
      );
    };

    socket.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === "save_recorded_macro_ack" && msg.reqId) {
        const pending = pendingMacroSaves.get(msg.reqId);
        if (pending) {
          pendingMacroSaves.delete(msg.reqId);
          if (msg.ok) pending.resolve(msg.macro);
          else pending.reject(new Error(msg.error || "Failed to save recorded macro"));
        }
        return;
      }

      if (!msg.id || !msg.method) return;

      try {
        const result = await dispatchCommand(msg.method, msg.params || {});
        socket.send(JSON.stringify({ id: msg.id, ok: true, result }));
      } catch (err) {
        socket.send(
          JSON.stringify({
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    };

    socket.onerror = () => {
      state.lastError = `Cannot reach bridge on 127.0.0.1:${state.port}`;
    };

    socket.onclose = () => {
      connecting = false;
      if (ws === socket) {
        ws = null;
        state.connected = false;
        updateBadge();
      }
      setTimeout(() => void connectBridge(), 2500);
    };
  } catch (err) {
    connecting = false;
    state.connected = false;
    state.lastError = err instanceof Error ? err.message : String(err);
    updateBadge();
  }
}

function assertAllowedUrl(urlStr) {
  if (!urlStr) return;
  if (
    urlStr.startsWith("chrome://") ||
    urlStr.startsWith("chrome-extension://") ||
    urlStr.startsWith("devtools://") ||
    urlStr.startsWith("https://chromewebstore.google.com")
  ) {
    throw new Error(`Cannot automate restricted browser page: ${urlStr}`);
  }
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    for (const pattern of state.blockedDomains) {
      const clean = String(pattern).trim().toLowerCase();
      if (!clean) continue;
      if (host === clean || host.endsWith(`.${clean}`)) {
        throw new Error(`Domain '${host}' is blocked in Fast Browser MCP extension settings.`);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("blocked in Fast Browser MCP")) {
      throw err;
    }
  }
}

async function resolveTargetTab(tabId) {
  if (typeof tabId === "number") {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} not found.`);
    assertAllowedUrl(tab.url || "");
    return tab;
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active && active.id) {
    assertAllowedUrl(active.url || "");
    return active;
  }
  const [anyTab] = await chrome.tabs.query({ currentWindow: true });
  if (anyTab && anyTab.id) {
    assertAllowedUrl(anyTab.url || "");
    return anyTab;
  }
  throw new Error("No open Chrome tab found.");
}

async function waitForTabComplete(tabId, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") return tab;
    await new Promise((r) => setTimeout(r, 60));
  }
  return chrome.tabs.get(tabId);
}

// Event-driven network + DOM mutation settle (replaces blind fixed sleeps)
async function waitForSmartSettle(tabId, { quietMs = 100, maxWaitMs = 1800 } = {}) {
  await waitForTabComplete(tabId, maxWaitMs);
  const start = Date.now();

  if (attachedTabs.has(tabId)) {
    const inflight = getTabInflightMap(tabId);
    let quietSince = inflight.size === 0 ? Date.now() : 0;

    while (Date.now() - start < maxWaitMs) {
      const now = Date.now();
      // Prune long-polling/streaming requests older than 5s
      for (const [reqId, info] of inflight.entries()) {
        if (now - info.ts > 5000) inflight.delete(reqId);
      }
      if (inflight.size === 0) {
        if (!quietSince) quietSince = now;
        if (now - quietSince >= quietMs) break;
      } else {
        quietSince = 0;
      }
      await new Promise((r) => setTimeout(r, 35));
    }
  }

  const remaining = Math.max(120, maxWaitMs - (Date.now() - start));
  await runInFrame(tabId, 0, "waitForDomQuiet", {
    quietMs: Math.min(quietMs, 90),
    maxWaitMs: Math.min(remaining, 700),
  }).catch(() => {});
}

async function ensureIndexer(tabId, allFrames = false, frameId = undefined) {
  const target =
    typeof frameId === "number"
      ? { tabId, frameIds: [frameId] }
      : { tabId, allFrames: Boolean(allFrames) };
  await chrome.scripting.executeScript({
    target,
    files: ["content-indexer.js"],
  });
}

async function runInFrame(tabId, frameId, fnName, arg) {
  await ensureIndexer(tabId, false, frameId);
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: (method, payload) => {
      if (!window.__fbm || typeof window.__fbm[method] !== "function") {
        throw new Error("Fast Browser MCP content indexer failed to initialize on frame.");
      }
      return window.__fbm[method](payload);
    },
    args: [fnName, arg ?? {}],
  });
  return results?.[0]?.result;
}

async function runInAllFrames(tabId, fnName, arg) {
  await ensureIndexer(tabId, true);
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (method, payload) => {
      if (!window.__fbm || typeof window.__fbm[method] !== "function") {
        return null;
      }
      return window.__fbm[method](payload);
    },
    args: [fnName, arg ?? {}],
  });
  return (results || []).filter((r) => r && r.result);
}

// Multi-frame (including cross-origin iframe) snapshot aggregator + diff/viewport support
async function takeMultiFrameSnapshot(tabId, options = {}) {
  const maxElements = Number(options.maxElements || 140);
  const viewportOnly = Boolean(options.viewportOnly);
  const diff = Boolean(options.diff);
  const ignoreModal = Boolean(options.ignoreModal);
  const annotate = Boolean(options.annotate);

  const frameResults = await runInAllFrames(tabId, "collectFrameSnapshot", {
    maxElements,
    viewportOnly,
    diff,
    ignoreModal,
  });

  if (frameResults.length === 0) {
    throw new Error("Could not collect snapshot from tab.");
  }

  // Sort main frame (frameId 0) first
  frameResults.sort((a, b) => (a.frameId === 0 ? -1 : b.frameId === 0 ? 1 : a.frameId - b.frameId));
  const topData = frameResults[0].result;

  const refLookup = new Map();
  const perFrameOverlay = new Map(); // frameId -> [{ localRef, globalRef }]
  const mergedElements = [];
  const lines = [];
  let globalRef = 1;
  let totalFound = 0;
  let omittedUnchanged = 0;

  for (const frameEntry of frameResults) {
    const fId = frameEntry.frameId;
    const fData = frameEntry.result;
    if (!fData || !Array.isArray(fData.elements)) continue;
    totalFound += Number(fData.totalFound || 0);

    for (const item of fData.elements) {
      if (mergedElements.length >= maxElements) break;
      const ref = globalRef++;
      refLookup.set(ref, {
        frameId: fId,
        localRef: item.localRef,
        frameUrl: fData.url,
      });

      if (annotate) {
        if (!perFrameOverlay.has(fId)) perFrameOverlay.set(fId, []);
        perFrameOverlay.get(fId).push({ localRef: item.localRef, globalRef: ref });
      }

      const enriched = { ...item, ref, frameId: fId };
      mergedElements.push(enriched);

      if (diff && fData.diffAvailable && !item.changed) {
        omittedUnchanged++;
        continue;
      }

      const parts = [`[${ref}] ${item.role}`];
      if (item.label) parts.push(`"${item.label}"`);
      if (item.near) parts.push(`(near: "${item.near}")`);
      if (item.value) parts.push(`val="${item.value}"`);
      if (Array.isArray(item.options) && item.options.length > 0) {
        parts.push(`opts=[${item.options.map((o) => `"${o}"`).join(", ")}]`);
      }
      if (item.checked !== undefined) parts.push(item.checked ? "[checked]" : "[unchecked]");
      if (item.expanded !== undefined) parts.push(item.expanded ? "[expanded]" : "[collapsed]");
      if (item.selected === true) parts.push("[selected]");
      if (item.pressed === true) parts.push("[pressed]");
      if (item.disabled) parts.push("[disabled]");
      if (fId !== 0) parts.push("[iframe]");
      if (!item.inViewport) parts.push("(offscreen)");
      if (diff && fData.diffAvailable && item.changed) parts.push("[NEW/CHANGED]");
      lines.push(parts.join(" "));
    }
  }

  tabFrameRefs.set(tabId, refLookup);

  if (annotate) {
    for (const [fId, mappings] of perFrameOverlay.entries()) {
      await runInFrame(tabId, fId, "applyGlobalOverlay", mappings).catch(() => {});
    }
  }

  if (omittedUnchanged > 0) {
    lines.push(`(... ${omittedUnchanged} unchanged elements omitted in diff mode)`);
  }

  const header = [
    `URL: ${topData.url}`,
    `Title: ${topData.title || "(untitled)"}`,
    `Scroll: y=${topData.scrollY} / doc=${topData.documentHeight} (viewport ${topData.viewport.width}x${topData.viewport.height})`,
    `Interactive Elements (${mergedElements.length} of ${totalFound}${
      topData.modalFocused ? ", Modal Auto-Focused" : ""
    }${
      frameResults.length > 1 ? ` across ${frameResults.length} frames` : ""
    }):`,
  ].join("\n");

  return {
    url: topData.url,
    title: topData.title,
    scrollY: topData.scrollY,
    viewport: topData.viewport,
    documentHeight: topData.documentHeight,
    totalFound,
    frameCount: frameResults.length,
    elements: mergedElements,
    formatted: `${header}\n${lines.join("\n")}`,
  };
}

async function clearAllFrameOverlays(tabId) {
  await runInAllFrames(tabId, "clearOverlay", {}).catch(() => {});
}

// Resolve target across main frame or mapped/searched cross-origin subframes
async function resolveAcrossFrames(tabId, step, intent = undefined) {
  const refMap = tabFrameRefs.get(tabId);
  if (typeof step.ref === "number" && refMap?.has(step.ref)) {
    const mapped = refMap.get(step.ref);
    const res = await runInFrame(tabId, mapped.frameId, "resolveElement", {
      ref: mapped.localRef,
      selector: step.selector,
      label: step.label,
      text: step.value,
      target: step.target,
      intent,
      scrollIntoView: true,
    });
    if (res?.found) {
      return { ...res, frameId: mapped.frameId, localRef: mapped.localRef, frameUrl: mapped.frameUrl };
    }
  }

  // Try main frame (0) first for speed
  const mainRes = await runInFrame(tabId, 0, "resolveElement", {
    ref: step.ref,
    selector: step.selector,
    label: step.label,
    text: intent === "click_text" ? step.value || step.label : undefined,
    target: step.target,
    intent,
    scrollIntoView: true,
  }).catch(() => null);

  if (mainRes?.found) {
    return { ...mainRes, frameId: 0, localRef: step.ref };
  }

  // Search subframes if not found in main frame
  const allRes = await runInAllFrames(tabId, "resolveElement", {
    selector: step.selector,
    label: step.label,
    text: intent === "click_text" ? step.value || step.label : undefined,
    target: step.target,
    intent,
    scrollIntoView: true,
  });

  const subMatch = allRes.find((entry) => entry.frameId !== 0 && entry.result?.found);
  if (subMatch) {
    return {
      ...subMatch.result,
      frameId: subMatch.frameId,
      frameUrl: subMatch.result.frameUrl || "",
    };
  }

  return mainRes || { found: false, error: "Target element not found in page or iframes." };
}

async function ensureDebugger(tabId) {
  if (attachedTabs.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, "1.3");
  attachedTabs.add(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
    await chrome.debugger.sendCommand({ tabId }, "Network.enable");
    await chrome.debugger.sendCommand({ tabId }, "Page.enable");
  } catch {
    // Non-fatal
  }
}

async function resolveViewportCoords(tabId, resolved) {
  if (resolved.frameId === 0) {
    return { found: true, x: resolved.x, y: resolved.y };
  }
  if (resolved.frameUrl) {
    const offset = await runInFrame(tabId, 0, "getIframeOffset", resolved.frameUrl).catch(() => null);
    if (offset?.found) {
      return { found: true, x: offset.x + resolved.x, y: offset.y + resolved.y };
    }
  }
  return { found: false, x: resolved.x, y: resolved.y };
}

async function cdpClick(tabId, x, y, { button = "left", clickCount = 1 } = {}) {
  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
  });
  for (let count = 1; count <= clickCount; count++) {
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      clickCount: count,
    });
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      clickCount: count,
    });
  }
}

async function performClickOnResolved(tabId, resolved, step, intent = undefined, clickOpts = {}) {
  const coords = await resolveViewportCoords(tabId, resolved);
  if (coords.found) {
    await cdpClick(tabId, coords.x, coords.y, clickOpts);
    return;
  }
  await runInFrame(tabId, resolved.frameId, "triggerElementClickFallback", {
    ref: resolved.localRef,
    selector: step.selector,
    label: step.label,
    text: intent === "click_text" ? step.value || step.label : undefined,
    target: step.target,
    intent,
  });
}

async function cdpHover(tabId, x, y) {
  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
  });
}

async function cdpDrag(tabId, fromX, fromY, toX, toY, steps = 10) {
  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: fromX,
    y: fromY,
    button: "none",
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: fromX,
    y: fromY,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(fromX + ((toX - fromX) * i) / steps);
    const y = Math.round(fromY + ((toY - fromY) * i) / steps);
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "left",
      buttons: 1,
    });
    await new Promise((r) => setTimeout(r, 15));
  }
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: toX,
    y: toY,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

const KEY_DEFINITIONS = {
  enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  del: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  insert: { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  pageup: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  end: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
  f1: { key: "F1", code: "F1", windowsVirtualKeyCode: 112 },
  f2: { key: "F2", code: "F2", windowsVirtualKeyCode: 113 },
  f3: { key: "F3", code: "F3", windowsVirtualKeyCode: 114 },
  f4: { key: "F4", code: "F4", windowsVirtualKeyCode: 115 },
  f5: { key: "F5", code: "F5", windowsVirtualKeyCode: 116 },
  f6: { key: "F6", code: "F6", windowsVirtualKeyCode: 117 },
  f7: { key: "F7", code: "F7", windowsVirtualKeyCode: 118 },
  f8: { key: "F8", code: "F8", windowsVirtualKeyCode: 119 },
  f9: { key: "F9", code: "F9", windowsVirtualKeyCode: 120 },
  f10: { key: "F10", code: "F10", windowsVirtualKeyCode: 121 },
  f11: { key: "F11", code: "F11", windowsVirtualKeyCode: 122 },
  f12: { key: "F12", code: "F12", windowsVirtualKeyCode: 123 },
};

async function cdpPressKey(tabId, keySpec) {
  await ensureDebugger(tabId);
  const parts = String(keySpec || "Enter").split("+");
  const mainKey = parts[parts.length - 1];
  let modifiers = 0;
  for (const mod of parts.slice(0, -1)) {
    const m = mod.trim().toLowerCase();
    if (m === "alt") modifiers |= 1;
    if (m === "control" || m === "ctrl") modifiers |= 2;
    if (m === "meta" || m === "cmd" || m === "command") modifiers |= 4;
    if (m === "shift") modifiers |= 8;
  }

  const def = KEY_DEFINITIONS[mainKey.trim().toLowerCase()] || {
    key: mainKey,
    code: mainKey.length === 1 ? `Key${mainKey.toUpperCase()}` : mainKey,
    windowsVirtualKeyCode: mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0,
  };

  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyDown",
    modifiers,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    text:
      def.key === "Enter" ? "\r" : def.key.length === 1 && modifiers === 0 ? def.key : undefined,
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    modifiers,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
  });
}

async function cdpTypeText(tabId, text) {
  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.insertText", {
    text: String(text ?? ""),
  });
}

async function captureJpegBase64(tab) {
  try {
    if (tab.active && tab.windowId !== undefined) {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: "jpeg",
        quality: 68,
      });
      return dataUrl.replace(/^data:image\/jpeg;base64,/, "");
    }
  } catch {
    // Fall back to CDP Page.captureScreenshot
  }
  await ensureDebugger(tab.id);
  const shot = await chrome.debugger.sendCommand({ tabId: tab.id }, "Page.captureScreenshot", {
    format: "jpeg",
    quality: 65,
  });
  return shot.data;
}

async function executeSingleStep(tabId, step) {
  const action = step.action;

  if (action === "navigate") {
    if (!step.value) throw new Error("navigate step requires 'value' (URL).");
    assertAllowedUrl(step.value);
    await chrome.tabs.update(tabId, { url: step.value });
    await waitForSmartSettle(tabId, { maxWaitMs: step.timeoutMs || 12000 });
    return { action, url: step.value };
  }

  if (action === "back" || action === "forward") {
    if (action === "back") {
      await chrome.tabs.goBack(tabId);
    } else {
      await chrome.tabs.goForward(tabId);
    }
    await waitForSmartSettle(tabId, { maxWaitMs: step.timeoutMs || 10000 });
    const updated = await chrome.tabs.get(tabId);
    return { action, url: updated.url || "" };
  }

  if (action === "wait_for_human") {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    const res = await runInFrame(tabId, 0, "waitForHuman", {
      message: step.value || step.label,
      timeoutMs: step.timeoutMs || 180000,
    });
    return { action, ...res };
  }

  if (action === "wait_for_download") {
    const timeoutMs = Math.min(Math.max(Number(step.timeoutMs || 15000), 1000), 60000);
    const cutoff = Date.now() - 10000;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const done = Array.from(recentDownloads.values())
        .filter((d) => d.state === "complete" && (d.completedAt || 0) >= cutoff && d.filename)
        .sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0));
      if (done.length > 0) {
        return { action, filename: done[0].filename, fileSize: done[0].fileSize };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for a Chrome download to complete.`);
  }

  if (
    action === "click" ||
    action === "click_text" ||
    action === "double_click" ||
    action === "right_click"
  ) {
    const intent = action === "click_text" ? "click_text" : undefined;
    const resolved = await resolveAcrossFrames(tabId, step, intent);
    if (!resolved?.found) throw new Error(resolved?.error || "Target element not found");
    const clickOpts =
      action === "double_click"
        ? { button: "left", clickCount: 2 }
        : action === "right_click"
        ? { button: "right", clickCount: 1 }
        : { button: "left", clickCount: 1 };
    await performClickOnResolved(tabId, resolved, step, intent, clickOpts);
    await waitForSmartSettle(tabId, { quietMs: 90, maxWaitMs: 1800 });
    return {
      action,
      x: resolved.x,
      y: resolved.y,
      tag: resolved.tag,
      matchedLabel: resolved.matchedLabel,
      ...(resolved.healedBy ? { healedBy: resolved.healedBy } : {}),
    };
  }

  if (action === "hover") {
    const resolved = await resolveAcrossFrames(tabId, step);
    if (!resolved?.found) throw new Error(resolved?.error || "Target element not found");
    const coords = await resolveViewportCoords(tabId, resolved);
    await cdpHover(tabId, coords.x, coords.y);
    return { action, x: coords.x, y: coords.y };
  }

  if (action === "drag") {
    const src = await resolveAcrossFrames(tabId, step);
    if (!src?.found) throw new Error(src?.error || "Drag source element not found");
    const dst = await resolveAcrossFrames(tabId, {
      ref: step.targetRef,
      selector: step.targetSelector,
      label: step.targetLabel,
    });
    if (!dst?.found) throw new Error(dst?.error || "Drag destination element not found");
    const fromCoords = await resolveViewportCoords(tabId, src);
    const toCoords = await resolveViewportCoords(tabId, dst);
    await cdpDrag(tabId, fromCoords.x, fromCoords.y, toCoords.x, toCoords.y);
    await waitForSmartSettle(tabId, { quietMs: 90, maxWaitMs: 1500 });
    return { action, from: { x: fromCoords.x, y: fromCoords.y }, to: { x: toCoords.x, y: toCoords.y } };
  }

  if (action === "check") {
    const desired = step.checked !== false;
    const resolved = await resolveAcrossFrames(tabId, step);
    if (!resolved?.found) throw new Error(resolved?.error || "Target checkbox not found");
    if (resolved.checked !== desired) {
      await performClickOnResolved(tabId, resolved, step);
      await waitForSmartSettle(tabId, { quietMs: 70, maxWaitMs: 900 });
    }
    return { action, checked: desired };
  }

  if (action === "fill" || action === "fill_label") {
    const resolved = await resolveAcrossFrames(
      tabId,
      step,
      action === "fill_label" ? "fill_label" : undefined
    );
    if (!resolved?.found) throw new Error(resolved?.error || "Target input not found");

    // Rich-text contenteditable editors (Gmail, Slack, Notion, X) need real CDP input events
    if (resolved.isContentEditable) {
      await performClickOnResolved(tabId, resolved, step);
      if (step.clear !== false) {
        await cdpPressKey(tabId, "Control+a");
        await cdpPressKey(tabId, "Backspace");
      }
      await cdpTypeText(tabId, step.value || "");
      if (step.submit) {
        await cdpPressKey(tabId, "Enter");
        await waitForSmartSettle(tabId, { quietMs: 110, maxWaitMs: 2500 });
      }
      return {
        action,
        ok: true,
        x: resolved.x,
        y: resolved.y,
        matchedLabel: resolved.matchedLabel,
        ...(resolved.healedBy ? { healedBy: resolved.healedBy } : {}),
      };
    }

    const targetFrame = resolved.frameId ?? 0;
    const frameStep =
      typeof step.ref === "number" && resolved.localRef
        ? { ...step, ref: resolved.localRef }
        : step;
    const res = await runInFrame(tabId, targetFrame, "domStep", frameStep);
    if (step.submit) {
      await cdpPressKey(tabId, "Enter");
      await waitForSmartSettle(tabId, { quietMs: 110, maxWaitMs: 2500 });
    }
    return { action, ...res };
  }

  if (action === "type") {
    if (step.ref || step.selector || step.label || step.target) {
      const resolved = await resolveAcrossFrames(tabId, step);
      if (!resolved?.found) throw new Error(resolved?.error || "Target input not found");
      await performClickOnResolved(tabId, resolved, step);
    }
    if (step.clear) {
      await cdpPressKey(tabId, "Control+a");
      await cdpPressKey(tabId, "Backspace");
    }
    await cdpTypeText(tabId, step.value || "");
    if (step.submit) {
      await cdpPressKey(tabId, "Enter");
      await waitForSmartSettle(tabId, { quietMs: 110, maxWaitMs: 2500 });
    }
    return { action, typedLength: String(step.value || "").length };
  }

  if (action === "press") {
    await cdpPressKey(tabId, step.value || "Enter");
    await waitForSmartSettle(tabId, { quietMs: 80, maxWaitMs: 1500 });
    return { action, key: step.value || "Enter" };
  }

  if (action === "select") {
    const resolved = await resolveAcrossFrames(tabId, step);
    if (!resolved?.found) throw new Error(resolved?.error || "Target <select> not found");
    const targetFrame = resolved.frameId ?? 0;
    const frameStep =
      typeof step.ref === "number" && resolved.localRef
        ? { ...step, ref: resolved.localRef }
        : step;
    const res = await runInFrame(tabId, targetFrame, "domStep", frameStep);
    return { action, ...res };
  }

  if (action === "scroll") {
    let targetFrame = 0;
    let frameStep = step;
    if (typeof step.ref === "number" && tabFrameRefs.get(tabId)?.has(step.ref)) {
      const mapped = tabFrameRefs.get(tabId).get(step.ref);
      targetFrame = mapped.frameId;
      frameStep = { ...step, ref: mapped.localRef };
    }
    const res = await runInFrame(tabId, targetFrame, "domStep", frameStep);
    return { action, ...res };
  }

  if (action === "wait") {
    // Fixed pause, e.g. while an upload or animation finishes. Duration from timeoutMs (default 1000ms).
    const waitMs = Math.min(Math.max(Number(step.timeoutMs || 1000), 50), 30000);
    await new Promise((r) => setTimeout(r, waitMs));
    return { action, ok: true, waitedMs: waitMs };
  }

  if (action === "wait_for") {
    const timeoutMs = Math.min(Math.max(Number(step.timeoutMs || 5000), 100), 25000);
    if (!step.selector && !step.value) {
      await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 500)));
      return { action, ok: true };
    }
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const checks = await runInAllFrames(tabId, "checkWaitCondition", {
        selector: step.selector,
        value: step.value,
      }).catch(() => []);
      const hit = checks.find((c) => c.result?.matched);
      if (hit) {
        return { action, ok: true, matched: hit.result.matched, frameId: hit.frameId };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for ${
        step.selector ? `selector '${step.selector}'` : `text '${step.value}'`
      } across page and iframes`
    );
  }

  if (action === "upload") {
    const files =
      Array.isArray(step.filePaths) && step.filePaths.length > 0
        ? step.filePaths
        : step.filePath || step.value
        ? [step.filePath || step.value]
        : [];
    if (files.length === 0) {
      throw new Error("upload step requires 'filePath' or 'filePaths' (absolute local path(s)).");
    }
    await ensureDebugger(tabId);
    await chrome.debugger.sendCommand({ tabId }, "DOM.enable").catch(() => {});
    let localRef = step.ref;
    if (typeof step.ref === "number" && tabFrameRefs.get(tabId)?.has(step.ref)) {
      localRef = tabFrameRefs.get(tabId).get(step.ref).localRef;
    }
    const targetSelector = localRef
      ? `[data-fbm-ref="${localRef}"]`
      : step.selector || 'input[type="file"]';

    let nodeId = 0;
    // Try piercing open Shadow DOM and hidden inputs via Runtime.evaluate -> DOM.requestNode
    try {
      const evalRes = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
        expression: `(() => {
          const sel = ${JSON.stringify(targetSelector)};
          const search = (root) => {
            if (!root) return null;
            try {
              const direct = root.querySelector(sel);
              if (direct) return direct;
            } catch {}
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
            let n = walker.currentNode;
            while (n) {
              if (n.shadowRoot) {
                const found = search(n.shadowRoot);
                if (found) return found;
              }
              n = walker.nextNode();
            }
            return null;
          };
          return search(document);
        })()`,
      });
      if (evalRes?.result?.objectId) {
        const reqNode = await chrome.debugger.sendCommand({ tabId }, "DOM.requestNode", {
          objectId: evalRes.result.objectId,
        });
        nodeId = reqNode?.nodeId || 0;
      }
    } catch {
      // Fall back to standard DOM.querySelector
    }

    if (!nodeId) {
      const doc = await chrome.debugger.sendCommand({ tabId }, "DOM.getDocument", {
        depth: -1,
        pierce: true,
      });
      const q = await chrome.debugger.sendCommand({ tabId }, "DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector: targetSelector,
      });
      nodeId = q?.nodeId || 0;
    }

    if (!nodeId) {
      throw new Error(`File input '${targetSelector}' not found on page.`);
    }
    await chrome.debugger.sendCommand({ tabId }, "DOM.setFileInputFiles", {
      nodeId,
      files,
    });
    await waitForSmartSettle(tabId, { quietMs: 100, maxWaitMs: 1500 });
    return { action, files, selector: targetSelector };
  }

  throw new Error(`Unknown step action '${action}'`);
}

async function dispatchCommand(method, params) {
  if (state.paused) {
    throw new Error(
      "Fast Browser MCP is currently PAUSED by the user in the Chrome extension popup."
    );
  }

  if (method === "tabs_manage") {
    const op = params.op || "list";
    if (op === "list") {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => ({
        tabId: t.id,
        windowId: t.windowId,
        active: t.active,
        title: t.title || "",
        url: t.url || "",
      }));
    }
    if (op === "open") {
      const url = String(params.url || "about:blank");
      assertAllowedUrl(url);
      const created = await chrome.tabs.create({
        url,
        active: params.active !== false,
      });
      if (created.id) {
        await waitForSmartSettle(created.id, { maxWaitMs: 12000 });
      }
      const updated = created.id ? await chrome.tabs.get(created.id) : created;
      return {
        tabId: updated.id,
        title: updated.title || "",
        url: updated.url || url,
      };
    }
    if (op === "switch") {
      const tabId = Number(params.tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab.windowId) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return { tabId: tab.id, title: tab.title, url: tab.url };
    }
    if (op === "close") {
      const tabId = Number(params.tabId);
      await chrome.tabs.remove(tabId);
      return { closedTabId: tabId };
    }
    if (op === "reload") {
      const tab = await resolveTargetTab(params.tabId);
      await chrome.tabs.reload(tab.id);
      await waitForSmartSettle(tab.id, { maxWaitMs: 10000 });
      return { tabId: tab.id, reloaded: true };
    }
    if (op === "back" || op === "forward") {
      const tab = await resolveTargetTab(params.tabId);
      if (op === "back") await chrome.tabs.goBack(tab.id);
      else await chrome.tabs.goForward(tab.id);
      await waitForSmartSettle(tab.id, { maxWaitMs: 10000 });
      const updated = await chrome.tabs.get(tab.id);
      return { tabId: updated.id, title: updated.title || "", url: updated.url || "" };
    }
    throw new Error(`Unsupported tabs_manage operation '${op}'`);
  }

  if (method === "snapshot") {
    const tab = await resolveTargetTab(params.tabId);
    await waitForTabComplete(tab.id, 6000);
    const wantScreenshot = Boolean(params.screenshot);
    const snap = await takeMultiFrameSnapshot(tab.id, {
      maxElements: params.maxElements || 140,
      viewportOnly: Boolean(params.viewportOnly),
      diff: Boolean(params.diff),
      ignoreModal: Boolean(params.ignoreModal),
      annotate: wantScreenshot,
    });

    let screenshotBase64 = undefined;
    if (wantScreenshot) {
      await new Promise((r) => setTimeout(r, 40));
      screenshotBase64 = await captureJpegBase64(tab);
      await clearAllFrameOverlays(tab.id);
    }

    return {
      tabId: tab.id,
      ...snap,
      ...(screenshotBase64 ? { screenshotBase64 } : {}),
    };
  }

  if (method === "act") {
    const tab = await resolveTargetTab(params.tabId);
    const steps = Array.isArray(params.steps) ? params.steps : [];
    if (steps.length === 0) throw new Error("'steps' must be a non-empty array.");

    const logBucket = getTabLogBucket(tab.id);
    const dialogBucket = getTabDialogs(tab.id);
    const batchStartTs = Date.now();
    const beforeState = {
      url: tab.url || "",
      title: tab.title || "",
      consoleCount: logBucket.consoleErrors.length,
      networkCount: logBucket.networkErrors.length,
      dialogCount: dialogBucket.length,
    };

    if (params.dialogAction || params.dialogPromptText) {
      tabDialogPolicy.set(tab.id, {
        action: params.dialogAction === "dismiss" ? "dismiss" : "accept",
        promptText: String(params.dialogPromptText || ""),
      });
    }

    const createdTabIds = [];
    const onTabCreated = (newTab) => {
      if (newTab?.id && newTab.id !== tab.id) {
        createdTabIds.push(newTab.id);
      }
    };
    chrome.tabs.onCreated.addListener(onTabCreated);

    const completed = [];
    const describeStep = (s) => {
      if (!s) return "";
      const target = s.label || s.value || s.selector || (s.ref ? `[${s.ref}]` : "");
      return `${s.action}${target ? ` "${String(target).slice(0, 40)}"` : ""}`;
    };

    try {
      for (let i = 0; i < steps.length; i++) {
        const prevText = i > 0 ? `Done: ${describeStep(steps[i - 1])}` : "";
        const currText = `Step ${i + 1}/${steps.length}: ${describeStep(steps[i])}`;
        const nextText = i + 1 < steps.length ? describeStep(steps[i + 1]) : "Finish & snapshot";
        await runInFrame(tab.id, 0, "showActionHud", {
          prev: prevText,
          current: currText,
          next: nextText,
        }).catch(() => {});

        try {
          const res = await executeSingleStep(tab.id, steps[i]);
          completed.push({ stepIndex: i, ok: true, ...res });
        } catch (err) {
          await runInFrame(tab.id, 0, "showActionHud", {
            prev: prevText,
            current: `Failed: ${describeStep(steps[i])}`,
            autoHideMs: 3500,
          }).catch(() => {});
          const snap = await takeMultiFrameSnapshot(tab.id, {
            maxElements: 90,
            viewportOnly: true,
            annotate: false,
          }).catch(() => null);
          throw new Error(
            `Step ${i} (${steps[i].action}) failed: ${
              err instanceof Error ? err.message : String(err)
            }${snap ? `\n\nCurrent Page Snapshot:\n${snap.formatted}` : ""}`
          );
        }
      }
    } finally {
      chrome.tabs.onCreated.removeListener(onTabCreated);
      tabDialogPolicy.delete(tab.id);
    }

    await runInFrame(tab.id, 0, "showActionHud", {
      prev: `Done: ${describeStep(steps[steps.length - 1])}`,
      current: `Completed ${completed.length} step(s)`,
      autoHideMs: 2500,
    }).catch(() => {});

    const openedTabs = [];
    for (const newId of createdTabIds) {
      const nt = await chrome.tabs.get(newId).catch(() => null);
      if (nt && nt.id) {
        openedTabs.push({
          tabId: nt.id,
          url: nt.url || nt.pendingUrl || "",
          title: nt.title || "",
        });
      }
    }

    let snapshotTabId = tab.id;
    let refreshedTab = await chrome.tabs.get(tab.id);
    if (params.switchToNewTab && openedTabs.length > 0) {
      const targetNew = openedTabs[openedTabs.length - 1];
      try {
        const switched = await chrome.tabs.update(targetNew.tabId, { active: true });
        if (switched.windowId) {
          await chrome.windows.update(switched.windowId, { focused: true }).catch(() => {});
        }
        await waitForSmartSettle(targetNew.tabId, { maxWaitMs: 6000 });
        refreshedTab = await chrome.tabs.get(targetNew.tabId);
        snapshotTabId = targetNew.tabId;
      } catch {
        // Keep original tab if new tab closed
      }
    }

    assertAllowedUrl(refreshedTab.url || "");
    const alerts = await runInFrame(snapshotTabId, 0, "getAlerts", {}).catch(() => []);
    const newNetworkErrors = logBucket.networkErrors.slice(beforeState.networkCount);
    const newConsoleErrors = logBucket.consoleErrors.slice(beforeState.consoleCount);
    const handledDialogs = dialogBucket.slice(beforeState.dialogCount);
    const healedSteps = completed.filter((c) => c.healedBy).map((c) => ({
      stepIndex: c.stepIndex,
      healedBy: c.healedBy,
    }));

    const completedDownloads = Array.from(recentDownloads.values())
      .filter((d) => d.state === "complete" && (d.completedAt || 0) >= batchStartTs && d.filename)
      .map((d) => ({ filename: d.filename, fileSize: d.fileSize }));

    const verification = {
      urlChanged:
        beforeState.url !== (refreshedTab.url || "")
          ? { from: beforeState.url, to: refreshedTab.url || "" }
          : false,
      alerts: Array.isArray(alerts) ? alerts : [],
      ...(openedTabs.length > 0 ? { openedTabs } : {}),
      ...(handledDialogs.length > 0 ? { dialogs: handledDialogs } : {}),
      newNetworkErrors,
      newConsoleErrors,
      ...(completedDownloads.length > 0 ? { downloads: completedDownloads } : {}),
      ...(healedSteps.length > 0 ? { selfHealed: healedSteps } : {}),
    };

    let postSnapshot = null;
    if (params.returnSnapshot !== false) {
      const wantScreenshot = Boolean(params.screenshot);
      postSnapshot = await takeMultiFrameSnapshot(snapshotTabId, {
        maxElements: params.maxElements || 120,
        viewportOnly: Boolean(params.viewportOnly),
        diff: Boolean(params.diff),
        annotate: wantScreenshot,
      });
      if (wantScreenshot) {
        await new Promise((r) => setTimeout(r, 40));
        const screenshotBase64 = await captureJpegBase64(refreshedTab);
        await clearAllFrameOverlays(snapshotTabId);
        postSnapshot = { ...postSnapshot, screenshotBase64 };
      }
    }

    return {
      tabId: snapshotTabId,
      stepsCompleted: completed.length,
      results: completed,
      verification,
      snapshot: postSnapshot,
    };
  }

  if (method === "extract") {
    const tab = await resolveTargetTab(params.tabId);
    const mode = params.mode || "text";
    const maxChars = params.maxChars || 12000;
    const selector = params.selector;

    if (selector) {
      // Try main frame first, then subframes if selector not found
      try {
        const data = await runInFrame(tab.id, 0, "extract", { mode, selector, maxChars });
        return { tabId: tab.id, ...data };
      } catch (mainErr) {
        const all = await runInAllFrames(tab.id, "extractSafe", { mode, selector, maxChars });
        const hit = all.find((r) => r.frameId !== 0 && r.result?.ok);
        if (hit) {
          const { ok: _ok, ...rest } = hit.result;
          return { tabId: tab.id, frameId: hit.frameId, ...rest };
        }
        throw mainErr;
      }
    }

    const frameResults = await runInAllFrames(tab.id, "extractSafe", { mode, maxChars });
    frameResults.sort((a, b) => (a.frameId === 0 ? -1 : b.frameId === 0 ? 1 : a.frameId - b.frameId));
    const okFrames = frameResults.filter((r) => r.result?.ok);
    if (okFrames.length === 0) {
      throw new Error("Could not extract content from tab.");
    }
    const primary = okFrames[0].result;
    if (okFrames.length === 1) {
      const { ok: _ok, ...rest } = primary;
      return { tabId: tab.id, ...rest };
    }

    if (mode === "links") {
      const links = [];
      for (const f of okFrames) {
        if (Array.isArray(f.result.links)) {
          for (const l of f.result.links) {
            if (links.length >= 250) break;
            links.push(f.frameId === 0 ? l : { ...l, iframe: true });
          }
        }
      }
      return { tabId: tab.id, url: primary.url, title: primary.title, count: links.length, links };
    }

    if (mode === "tables") {
      const tables = [];
      for (const f of okFrames) {
        if (Array.isArray(f.result.tables)) {
          for (const t of f.result.tables) {
            if (tables.length >= 15) break;
            tables.push(t);
          }
        }
      }
      return {
        tabId: tab.id,
        url: primary.url,
        title: primary.title,
        tableCount: tables.length,
        tables,
      };
    }

    const sections = [];
    for (const f of okFrames) {
      const txt = (f.result.text || "").trim();
      if (!txt) continue;
      sections.push(f.frameId === 0 ? txt : `[iframe: ${f.result.url}]\n${txt}`);
    }
    const combined = sections.join("\n\n");
    return {
      tabId: tab.id,
      url: primary.url,
      title: primary.title,
      truncated: combined.length > maxChars,
      text: combined.slice(0, maxChars),
    };
  }

  if (method === "network") {
    const tab = await resolveTargetTab(params.tabId);
    const op = params.op || "list";
    const wasAttached = attachedTabs.has(tab.id);
    await ensureDebugger(tab.id);
    const apiMap = getTabApiMap(tab.id);

    if (op === "enable") {
      return {
        tabId: tab.id,
        capturing: true,
        newlyAttached: !wasAttached,
        bufferedRequests: apiMap.size,
      };
    }

    if (op === "clear") {
      apiMap.clear();
      return { tabId: tab.id, cleared: true };
    }

    if (op === "get_body") {
      const requestId = String(params.requestId || "");
      if (!requestId) throw new Error("'requestId' is required when op='get_body'.");
      const maxChars = Number(params.maxChars || 20000);
      const bodyRes = await chrome.debugger.sendCommand(
        { tabId: tab.id },
        "Network.getResponseBody",
        { requestId }
      );
      let decoded = bodyRes.body || "";
      if (bodyRes.base64Encoded) {
        const bin = atob(decoded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      }
      const meta = apiMap.get(requestId) || { requestId };
      return {
        tabId: tab.id,
        ...meta,
        truncated: decoded.length > maxChars,
        body: decoded.slice(0, maxChars),
      };
    }

    // op === "list"
    const pattern = String(params.urlPattern || "").toLowerCase();
    const methodFilter = String(params.httpMethod || "").toUpperCase();
    const limit = Math.min(Number(params.limit || 40), MAX_API_CAPTURES);

    let items = Array.from(apiMap.values());
    if (pattern) {
      items = items.filter((item) => item.url.toLowerCase().includes(pattern));
    }
    if (methodFilter) {
      items = items.filter((item) => item.method.toUpperCase() === methodFilter);
    }
    return {
      tabId: tab.id,
      count: items.length,
      ...(wasAttached
        ? {}
        : {
            newlyAttached: true,
            note: "Debugger was just attached to this tab; reload or trigger the action to capture new XHR/fetch requests.",
          }),
      requests: items.slice(-limit).reverse(),
    };
  }

  if (method === "debug") {
    const tab = await resolveTargetTab(params.tabId);
    if (params.enableMonitoring !== false) {
      await ensureDebugger(tab.id);
    }
    const logs = getTabLogBucket(tab.id);
    const consoleErrors = [...logs.consoleErrors];
    const networkErrors = [...logs.networkErrors];
    if (params.clear) {
      logs.consoleErrors = [];
      logs.networkErrors = [];
    }
    return {
      tabId: tab.id,
      url: tab.url,
      debuggerAttached: attachedTabs.has(tab.id),
      consoleErrors,
      networkErrors,
    };
  }

  throw new Error(`Unknown extension method '${method}'`);
}

function getPopupPayload() {
  return {
    ...state,
    attachedTabCount: attachedTabs.size,
    recording: {
      active: recording.active,
      name: recording.name,
      tabId: recording.tabId,
      stepCount: recording.steps.length,
    },
  };
}

// Popup & Recorder communication
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === "get_popup_state") {
        await loadConfig();
        sendResponse(getPopupPayload());
        return;
      }

      if (msg?.type === "recorder_step") {
        if (recording.active && msg.step) {
          recording.steps.push(msg.step);
          updateBadge();
        }
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "start_macro_recording") {
        const tab = await resolveTargetTab();
        recording = {
          active: true,
          name: String(msg.name || "recorded_macro").replace(/[^a-zA-Z0-9_-]/g, "_"),
          tabId: tab.id,
          startUrl: tab.url || "",
          steps: [],
        };
        await runInAllFrames(tab.id, "startRecorder", {});
        updateBadge();
        sendResponse({ ok: true, state: getPopupPayload() });
        return;
      }

      if (msg?.type === "stop_macro_recording") {
        if (!recording.active) {
          sendResponse({ ok: false, error: "Recorder is not active", state: getPopupPayload() });
          return;
        }
        const finished = { ...recording };
        recording = { active: false, name: "", tabId: null, startUrl: "", steps: [] };
        updateBadge();

        if (finished.tabId) {
          await runInAllFrames(finished.tabId, "stopRecorder", {}).catch(() => {});
        }

        if (finished.steps.length === 0) {
          sendResponse({
            ok: false,
            error: "No steps were recorded.",
            state: getPopupPayload(),
          });
          return;
        }

        if (!ws || ws.readyState !== WebSocket.OPEN) {
          sendResponse({
            ok: false,
            error: "Bridge is not connected to save macro.",
            state: getPopupPayload(),
          });
          return;
        }

        const reqId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const saved = await new Promise((resolve, reject) => {
          const t = setTimeout(() => {
            pendingMacroSaves.delete(reqId);
            reject(new Error("Timed out saving macro to bridge."));
          }, 5000);
          pendingMacroSaves.set(reqId, {
            resolve: (v) => {
              clearTimeout(t);
              resolve(v);
            },
            reject: (e) => {
              clearTimeout(t);
              reject(e);
            },
          });
          ws.send(
            JSON.stringify({
              type: "save_recorded_macro",
              reqId,
              macro: {
                name: finished.name,
                description: `Recorded from Chrome popup on ${new Date().toISOString()}`,
                startUrl: finished.startUrl,
                steps: finished.steps,
              },
            })
          );
        });

        sendResponse({
          ok: true,
          name: saved.name,
          steps: finished.steps.length,
          state: getPopupPayload(),
        });
        return;
      }

      if (msg?.type === "update_settings") {
        const updates = {};
        if (typeof msg.paused === "boolean") updates.paused = msg.paused;
        if (Array.isArray(msg.blockedDomains)) updates.blockedDomains = msg.blockedDomains;
        if (typeof msg.customOverride === "boolean") updates.customOverride = msg.customOverride;
        if (msg.port) updates.port = Number(msg.port);
        if (typeof msg.token === "string" && msg.token.trim()) updates.token = msg.token.trim();

        await chrome.storage.local.set(updates);
        await loadConfig();
        updateBadge();

        if (msg.reconnect) {
          if (ws) {
            try {
              ws.close();
            } catch {
              // ignore
            }
            ws = null;
          }
          await connectBridge();
        }
        sendResponse({ ok: true, state: getPopupPayload() });
        return;
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        state: getPopupPayload(),
      });
    }
  })();
  return true;
});

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ping" }));
    } else {
      void connectBridge();
    }
  }
});

setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "ping" }));
  } else {
    void connectBridge();
  }
}, 15000);

chrome.runtime.onInstalled.addListener(() => {
  void connectBridge();
});

chrome.runtime.onStartup.addListener(() => {
  void connectBridge();
});

void connectBridge();
