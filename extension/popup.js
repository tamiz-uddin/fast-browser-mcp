const statusBadge = document.getElementById("statusBadge");
const togglePauseBtn = document.getElementById("togglePauseBtn");
const macroNameInput = document.getElementById("macroNameInput");
const recordBtn = document.getElementById("recordBtn");
const recorderStatus = document.getElementById("recorderStatus");
const blockedDomainsEl = document.getElementById("blockedDomains");
const portInput = document.getElementById("portInput");
const tokenInput = document.getElementById("tokenInput");
const saveBtn = document.getElementById("saveBtn");
const errorText = document.getElementById("errorText");

let currentState = null;

function render(state) {
  currentState = state;
  if (state.paused) {
    statusBadge.textContent = "Paused";
    statusBadge.className = "badge paused";
    togglePauseBtn.textContent = "Resume AI Control";
  } else if (state.connected) {
    statusBadge.textContent = "Connected";
    statusBadge.className = "badge on";
    togglePauseBtn.textContent = "Pause AI Control";
  } else {
    statusBadge.textContent = "Waiting for MCP";
    statusBadge.className = "badge off";
    togglePauseBtn.textContent = "Pause AI Control";
  }

  if (state.recording?.active) {
    macroNameInput.value = state.recording.name || "";
    macroNameInput.disabled = true;
    recordBtn.textContent = `⏹ Stop & Save (${state.recording.stepCount || 0} steps)`;
    recordBtn.className = "recording";
    recorderStatus.textContent = `Recording on tab #${state.recording.tabId}...`;
    recorderStatus.className = "ok";
  } else {
    macroNameInput.disabled = false;
    recordBtn.textContent = "● Start Recording";
    recordBtn.className = "";
  }

  blockedDomainsEl.value = (state.blockedDomains || []).join("\n");
  portInput.value = state.port || 19222;
  tokenInput.value = state.token || "";
  errorText.textContent = state.connected ? "" : state.lastError || "";
}

chrome.runtime.sendMessage({ type: "get_popup_state" }, (resp) => {
  if (resp) render(resp);
});

togglePauseBtn.addEventListener("click", () => {
  if (!currentState) return;
  chrome.runtime.sendMessage(
    { type: "update_settings", paused: !currentState.paused, reconnect: false },
    (resp) => {
      if (resp?.state) render(resp.state);
    }
  );
});

recordBtn.addEventListener("click", () => {
  if (!currentState) return;
  if (currentState.recording?.active) {
    recorderStatus.textContent = "Saving macro...";
    chrome.runtime.sendMessage({ type: "stop_macro_recording" }, (resp) => {
      if (resp?.ok) {
        recorderStatus.textContent = `Saved macro '${resp.name}' (${resp.steps} steps)!`;
        recorderStatus.className = "ok";
      } else {
        recorderStatus.textContent = resp?.error || "Failed to save macro";
        recorderStatus.className = "error";
      }
      if (resp?.state) render(resp.state);
    });
  } else {
    const name = macroNameInput.value.trim() || `macro_${Date.now().toString().slice(-5)}`;
    chrome.runtime.sendMessage({ type: "start_macro_recording", name }, (resp) => {
      if (!resp?.ok) {
        recorderStatus.textContent = resp?.error || "Could not start recorder";
        recorderStatus.className = "error";
      } else if (resp?.state) {
        render(resp.state);
      }
    });
  }
});

saveBtn.addEventListener("click", () => {
  const domains = blockedDomainsEl.value
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  chrome.runtime.sendMessage(
    {
      type: "update_settings",
      blockedDomains: domains,
      customOverride: true,
      port: Number(portInput.value || 19222),
      token: tokenInput.value.trim(),
      reconnect: true,
    },
    (resp) => {
      if (resp?.state) render(resp.state);
    }
  );
});
