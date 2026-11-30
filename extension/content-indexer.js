(() => {
  if (window.__fbm && window.__fbm.version === "2.3.1") {
    return;
  }

  // Clean up any v1 state if upgrading live
  const OVERLAY_ID = "__fbm_som_overlay__";
  const HUMAN_BANNER_ID = "__fbm_human_banner__";
  const RECORDER_PILL_ID = "__fbm_recorder_pill__";
  const HUD_ID = "__fbm_live_hud__";

  let refMap = new Map();
  let prevSignatures = new Set();
  let recordingActive = false;
  let recorderListeners = null;

  function cleanText(str, maxLen = 90) {
    if (!str) return "";
    const normalized = String(str).replace(/\s+/g, " ").trim();
    if (normalized.length <= maxLen) return normalized;
    return normalized.slice(0, maxLen - 1) + "…";
  }

  function isInternalUi(el) {
    if (!el || !(el instanceof Element)) return false;
    return Boolean(
      el.closest(`#${OVERLAY_ID}, #${HUMAN_BANNER_ID}, #${RECORDER_PILL_ID}, #${HUD_ID}`)
    );
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element) || isInternalUi(el)) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity || "1") < 0.05
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 4 && rect.height >= 4;
  }

  // Returns the part of el's box that is actually visible, after clipping by every ancestor
  // with overflow != visible (scrolling lists inside modals, carousels) and by the frame's
  // viewport. Coordinates are relative to el's own document. Returns null when fully clipped.
  function getVisibleRect(el) {
    const r = el.getBoundingClientRect();
    let left = r.left;
    let top = r.top;
    let right = r.right;
    let bottom = r.bottom;
    const view = el.ownerDocument?.defaultView || window;
    const root = el.ownerDocument?.documentElement;

    let node = el.parentElement || el.getRootNode()?.host || null;
    while (node && node !== root && node !== el.ownerDocument?.body) {
      const style = view.getComputedStyle(node);
      if (style.position === "fixed") {
        // Fixed ancestors are not clipped by anything above them except the viewport
        const clipsX = style.overflowX !== "visible";
        const clipsY = style.overflowY !== "visible";
        if (clipsX || clipsY) {
          const cr = node.getBoundingClientRect();
          if (clipsX) {
            left = Math.max(left, cr.left);
            right = Math.min(right, cr.right);
          }
          if (clipsY) {
            top = Math.max(top, cr.top);
            bottom = Math.min(bottom, cr.bottom);
          }
        }
        break;
      }
      const clipsX = style.overflowX !== "visible";
      const clipsY = style.overflowY !== "visible";
      if (clipsX || clipsY) {
        const cr = node.getBoundingClientRect();
        if (clipsX) {
          left = Math.max(left, cr.left);
          right = Math.min(right, cr.right);
        }
        if (clipsY) {
          top = Math.max(top, cr.top);
          bottom = Math.min(bottom, cr.bottom);
        }
        if (right - left < 1 || bottom - top < 1) return null;
      }
      node = node.parentElement || node.getRootNode()?.host || null;
    }

    left = Math.max(left, 0);
    top = Math.max(top, 0);
    right = Math.min(right, view.innerWidth);
    bottom = Math.min(bottom, view.innerHeight);
    if (right - left < 1 || bottom - top < 1) return null;
    return { left, top, width: right - left, height: bottom - top };
  }

  function isInputLike(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      return !["hidden", "submit", "button", "reset", "checkbox", "radio", "file"].includes(t);
    }
    if (tag === "textarea") return true;
    if (el.isContentEditable) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    return ["textbox", "searchbox", "combobox"].includes(role);
  }

  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (["button", "select", "textarea", "summary"].includes(tag)) return true;
    if (tag === "a" && (el.hasAttribute("href") || el.getAttribute("role") === "button")) return true;
    if (tag === "input" && (el.getAttribute("type") || "text").toLowerCase() !== "hidden") return true;

    const role = (el.getAttribute("role") || "").toLowerCase();
    if (
      [
        "button",
        "link",
        "checkbox",
        "radio",
        "switch",
        "tab",
        "menuitem",
        "combobox",
        "option",
        "searchbox",
        "textbox",
      ].includes(role)
    ) {
      return true;
    }

    if (el.isContentEditable) return true;
    if (el.hasAttribute("onclick")) return true;
    const tabIndex = el.getAttribute("tabindex");
    if (tabIndex !== null && Number(tabIndex) >= 0 && tag !== "body" && tag !== "main") {
      const cursor = window.getComputedStyle(el).cursor;
      if (cursor === "pointer") return true;
    }
    return false;
  }

  function getLabel(el) {
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel) return cleanText(ariaLabel);

    const ariaLabelledBy = el.getAttribute("aria-labelledby");
    if (ariaLabelledBy) {
      const refEl = el.ownerDocument.getElementById(ariaLabelledBy.split(/\s+/)[0]);
      if (refEl) return cleanText(refEl.innerText || refEl.textContent);
    }

    if ("labels" in el && el.labels && el.labels.length > 0) {
      return cleanText(el.labels[0].innerText || el.labels[0].textContent);
    }

    const id = el.getAttribute("id");
    if (id) {
      try {
        const lbl = el.ownerDocument.querySelector(`label[for="${CSS.escape(id)}"]`);
        if (lbl) return cleanText(lbl.innerText || lbl.textContent);
      } catch {
        // ignore
      }
    }

    const placeholder = el.getAttribute("placeholder");
    if (placeholder) return cleanText(placeholder);

    const alt = el.getAttribute("alt");
    if (alt) return cleanText(alt);

    const title = el.getAttribute("title");
    const inner = cleanText(el.innerText || el.textContent || "");
    if (inner) return inner;
    if (title) return cleanText(title);

    return cleanText(el.getAttribute("name") || el.id || "");
  }

  // Traverse current frame + open Shadow DOM (subframes are handled via allFrames in background.js,
  // with same-origin fallback when includeSubframes=true)
  function collectInteractiveNodes(root, frameOffset = { x: 0, y: 0 }, out = [], includeSubframes = false) {
    if (!root) return out;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    while (node) {
      if (node instanceof Element && !isInternalUi(node)) {
        if (isInteractive(node) && isVisible(node)) {
          out.push({ el: node, frameOffset });
        }
        if (node.shadowRoot) {
          collectInteractiveNodes(node.shadowRoot, frameOffset, out, includeSubframes);
        }
        if (includeSubframes && node.tagName === "IFRAME") {
          try {
            const iframeDoc = node.contentDocument;
            if (iframeDoc && iframeDoc.body) {
              const r = node.getBoundingClientRect();
              collectInteractiveNodes(
                iframeDoc.body,
                { x: frameOffset.x + r.left, y: frameOffset.y + r.top },
                out,
                includeSubframes
              );
            }
          } catch {
            // Cross-origin iframe handled via chrome.scripting allFrames
          }
        }
      }
      node = walker.nextNode();
    }
    return out;
  }

  function clearOverlay() {
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) existing.remove();
  }

  function renderOverlay(items) {
    clearOverlay();
    const container = document.createElement("div");
    container.id = OVERLAY_ID;
    container.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;font-family:monospace;";

    for (const item of items) {
      if (!item.inViewport) continue;
      const box = document.createElement("div");
      box.style.cssText = `position:fixed;left:${Math.max(0, item.rect.x)}px;top:${Math.max(
        0,
        item.rect.y
      )}px;width:${item.rect.width}px;height:${item.rect.height}px;border:1.5px solid #ff3b30;box-sizing:border-box;pointer-events:none;`;

      const badge = document.createElement("span");
      badge.textContent = String(item.displayRef ?? item.ref);
      badge.style.cssText =
        "position:absolute;top:-15px;left:-1px;background:#ff3b30;color:#fff;font-size:11px;font-weight:700;line-height:14px;padding:0 4px;border-radius:3px;";
      box.appendChild(badge);
      container.appendChild(box);
    }
    document.documentElement.appendChild(container);
  }

  function findActiveModal() {
    const dialogs = Array.from(
      document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]')
    ).filter((d) => {
      if (!isVisible(d)) return false;
      const r = d.getBoundingClientRect();
      return r.width >= 260 && r.height >= 160;
    });
    if (dialogs.length === 0) return null;
    // Prefer the last/topmost visible dialog in DOM order
    return dialogs[dialogs.length - 1];
  }

  function findScrollableChild(root) {
    if (!root) return null;
    const isScrollable = (el) => {
      const style = window.getComputedStyle(el);
      const oy = style.overflowY;
      return (oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 24;
    };
    if (isScrollable(root)) return root;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    let best = null;
    let bestArea = 0;
    while (node) {
      if (node instanceof Element && isScrollable(node)) {
        const r = node.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea) {
          best = node;
          bestArea = area;
        }
      }
      node = walker.nextNode();
    }
    return best;
  }

  function getContextHint(el, ownLabel) {
    const ownLower = (ownLabel || "").toLowerCase();
    const container = el.closest(
      'article, [role="article"], li, tr, [role="listitem"], [role="row"]'
    );
    const scope = container || el.parentElement?.parentElement;
    if (!scope) return "";
    const candidates = scope.querySelectorAll("h1,h2,h3,h4,strong,b,a,[role='link']");
    for (const c of candidates) {
      if (c === el || c.contains(el)) continue;
      const t = cleanText(c.innerText || c.getAttribute("aria-label") || "", 40);
      if (t && t.length >= 2 && t.toLowerCase() !== ownLower) {
        return t;
      }
    }
    return "";
  }

  function collectFrameSnapshot(options = {}) {
    const maxElements = Number(options.maxElements || 140);
    const viewportOnly = Boolean(options.viewportOnly);
    const diffMode = Boolean(options.diff);
    const ignoreModal = Boolean(options.ignoreModal);

    clearOverlay();
    refMap = new Map();

    const activeModal = !ignoreModal ? findActiveModal() : null;
    const scanRoot = activeModal || document.body;
    const rawCandidates = scanRoot ? collectInteractiveNodes(scanRoot) : [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let scored = rawCandidates.map(({ el, frameOffset }) => {
      const r = el.getBoundingClientRect();
      const x = Math.round(r.left + frameOffset.x);
      const y = Math.round(r.top + frameOffset.y);
      const width = Math.round(r.width);
      const height = Math.round(r.height);
      // An element is only "in viewport" if some of it is actually visible, i.e. not
      // scrolled out of an overflow container such as a list inside a modal.
      const vis = getVisibleRect(el);
      let inViewport = false;
      if (vis) {
        const vx = vis.left + frameOffset.x;
        const vy = vis.top + frameOffset.y;
        inViewport = vx + vis.width > 0 && vy + vis.height > 0 && vx < vw && vy < vh;
      }
      return { el, x, y, width, height, inViewport };
    });

    if (viewportOnly) {
      scored = scored.filter((item) => item.inViewport);
    }

    scored.sort((a, b) => {
      if (a.inViewport !== b.inViewport) return a.inViewport ? -1 : 1;
      if (Math.abs(a.y - b.y) > 8) return a.y - b.y;
      return a.x - b.x;
    });

    const selected = scored.slice(0, maxElements);
    const nextSignatures = new Set();
    const elements = [];

    selected.forEach((entry, idx) => {
      const localRef = idx + 1;
      const el = entry.el;
      refMap.set(localRef, {
        el,
        frameOffset: {
          x: entry.x - el.getBoundingClientRect().left,
          y: entry.y - el.getBoundingClientRect().top,
        },
      });
      try {
        el.setAttribute("data-fbm-ref", String(localRef));
      } catch {
        // ignore
      }

      const tag = el.tagName.toLowerCase();
      const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
      const role = el.getAttribute("role") || inputType || tag;
      const label = getLabel(el);

      let value = "";
      if (tag === "input" || tag === "textarea" || tag === "select") {
        if (inputType === "password") {
          value = el.value ? "***" : "";
        } else {
          value = cleanText(el.value || "", 50);
        }
      } else if (el.isContentEditable) {
        value = cleanText(el.innerText || "", 50);
      }

      const checked =
        tag === "input" && (inputType === "checkbox" || inputType === "radio")
          ? Boolean(el.checked)
          : undefined;
      const ariaExpanded = el.getAttribute("aria-expanded");
      const expanded =
        ariaExpanded === "true" ? true : ariaExpanded === "false" ? false : undefined;
      const selected = el.getAttribute("aria-selected") === "true" ? true : undefined;
      const pressed = el.getAttribute("aria-pressed") === "true" ? true : undefined;
      let options = undefined;
      if (tag === "select" && el.options && el.options.length > 0) {
        options = Array.from(el.options)
          .slice(0, 6)
          .map((o) => cleanText(o.text || o.value, 30))
          .filter(Boolean);
        if (el.options.length > 6) {
          options.push(`+${el.options.length - 6} more`);
        }
      }
      const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
      const href = tag === "a" ? cleanText(el.getAttribute("href") || "", 80) : undefined;

      const sig = `${role}|${label}|${value}|${checked ?? ""}|${expanded ?? ""}|${selected ?? ""}|${disabled}`;
      nextSignatures.add(sig);
      const isChangedOrNew = !prevSignatures.has(sig);

      elements.push({
        localRef,
        tag,
        role,
        label,
        ...(value ? { value } : {}),
        ...(options && options.length > 0 ? { options } : {}),
        ...(checked !== undefined ? { checked } : {}),
        ...(expanded !== undefined ? { expanded } : {}),
        ...(selected !== undefined ? { selected } : {}),
        ...(pressed !== undefined ? { pressed } : {}),
        ...(disabled ? { disabled: true } : {}),
        ...(href ? { href } : {}),
        inViewport: entry.inViewport,
        changed: isChangedOrNew,
        rect: { x: entry.x, y: entry.y, width: entry.width, height: entry.height },
      });
    });

    // Disambiguate duplicate labels (e.g. multiple "Like" / "Reply" buttons) with nearby context
    const labelCounts = new Map();
    for (const item of elements) {
      if (item.label) {
        const key = item.label.toLowerCase();
        labelCounts.set(key, (labelCounts.get(key) || 0) + 1);
      }
    }
    for (const item of elements) {
      if (item.label && (labelCounts.get(item.label.toLowerCase()) || 0) > 1) {
        const entry = refMap.get(item.localRef);
        if (entry?.el) {
          const hint = getContextHint(entry.el, item.label);
          if (hint) item.near = hint;
        }
      }
    }

    const hadPrevious = prevSignatures.size > 0;
    prevSignatures = nextSignatures;

    return {
      isTopFrame: window === window.top,
      modalFocused: Boolean(activeModal),
      url: location.href,
      title: document.title,
      scrollY: Math.round(window.scrollY),
      viewport: { width: vw, height: vh },
      documentHeight: Math.round(document.documentElement.scrollHeight),
      totalFound: rawCandidates.length,
      diffAvailable: diffMode && hadPrevious,
      elements,
    };
  }

  // Standalone single-frame snapshot compatibility + overlay rendering
  function snapshot(options = {}) {
    const data = collectFrameSnapshot(options);
    const items = data.elements.map((e) => ({ ...e, ref: e.localRef }));
    if (options.annotate) {
      renderOverlay(items);
    }
    const lines = [];
    let omittedUnchanged = 0;
    for (const item of items) {
      if (options.diff && data.diffAvailable && !item.changed) {
        omittedUnchanged++;
        continue;
      }
      const parts = [`[${item.ref}] ${item.role}`];
      if (item.label) parts.push(`"${item.label}"`);
      if (item.value) parts.push(`val="${item.value}"`);
      if (item.checked !== undefined) parts.push(item.checked ? "[checked]" : "[unchecked]");
      if (item.disabled) parts.push("[disabled]");
      if (!item.inViewport) parts.push("(offscreen)");
      if (options.diff && data.diffAvailable && item.changed) parts.push("[NEW/CHANGED]");
      lines.push(parts.join(" "));
    }
    if (omittedUnchanged > 0) {
      lines.push(`(... ${omittedUnchanged} unchanged elements omitted in diff mode)`);
    }
    const header = [
      `URL: ${data.url}`,
      `Title: ${data.title || "(untitled)"}`,
      `Scroll: y=${data.scrollY} / doc=${data.documentHeight} (viewport ${data.viewport.width}x${data.viewport.height})`,
      `Interactive Elements (${items.length} of ${data.totalFound}):`,
    ].join("\n");

    return {
      ...data,
      elements: items,
      formatted: `${header}\n${lines.join("\n")}`,
    };
  }

  function applyGlobalOverlay(globalMappings) {
    const items = [];
    for (const m of globalMappings || []) {
      const entry = refMap.get(m.localRef);
      if (!entry || !entry.el || !entry.el.isConnected) continue;
      // Draw only the visible part of the element; skip it if it is scrolled/clipped out of view
      const vis = getVisibleRect(entry.el);
      if (!vis) continue;
      const offX = entry.frameOffset?.x || 0;
      const offY = entry.frameOffset?.y || 0;
      items.push({
        displayRef: m.globalRef,
        inViewport: true,
        rect: {
          x: Math.round(vis.left + offX),
          y: Math.round(vis.top + offY),
          width: Math.round(vis.width),
          height: Math.round(vis.height),
        },
      });
    }
    renderOverlay(items);
    return { rendered: items.length };
  }

  function findByRefDeep(root, refStr) {
    if (!root) return null;
    const direct = root.querySelector?.(`[data-fbm-ref="${refStr}"]`);
    if (direct) return direct;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode;
    while (n) {
      if (n.shadowRoot) {
        const found = findByRefDeep(n.shadowRoot, refStr);
        if (found) return found;
      }
      n = walker.nextNode();
    }
    return null;
  }

  function safeQuerySelector(sel) {
    if (!sel) return null;
    try {
      return document.querySelector(sel);
    } catch {
      return null;
    }
  }

  // Self-healing + intent element finder
  function findBySelfHealing(criteria = {}) {
    const candidates = document.body ? collectInteractiveNodes(document.body).map((c) => c.el) : [];
    const wantInput = criteria.intent === "fill_label";
    const pool = wantInput ? candidates.filter((el) => isInputLike(el) || el.tagName === "SELECT") : candidates;

    const targetRole = (criteria.role || "").toLowerCase();
    const targetName = (criteria.name || "").toLowerCase();
    const targetPlaceholder = (criteria.placeholder || "").toLowerCase();
    const queryText = cleanText(criteria.label || criteria.text || "", 120).toLowerCase();

    // 1. Exact name or placeholder match
    if (targetName) {
      const byName = pool.find((el) => (el.getAttribute("name") || "").toLowerCase() === targetName);
      if (byName) return { el: byName, healedBy: `name="${targetName}"` };
    }
    if (targetPlaceholder) {
      const byPh = pool.find(
        (el) => (el.getAttribute("placeholder") || "").toLowerCase() === targetPlaceholder
      );
      if (byPh) return { el: byPh, healedBy: `placeholder="${targetPlaceholder}"` };
    }

    if (queryText) {
      // 2. Exact role + label/text match
      if (targetRole) {
        const exactRoleLabel = pool.find((el) => {
          const r = (el.getAttribute("role") || el.tagName).toLowerCase();
          return r === targetRole && getLabel(el).toLowerCase() === queryText;
        });
        if (exactRoleLabel) return { el: exactRoleLabel, healedBy: `role+label("${queryText}")` };
      }

      // 3. Exact label/text match
      const exactLabel = pool.find((el) => getLabel(el).toLowerCase() === queryText);
      if (exactLabel) return { el: exactLabel, healedBy: `exact-label("${queryText}")` };

      // 4. Exact placeholder / aria-label / innerText
      const exactAttr = pool.find((el) => {
        const ph = (el.getAttribute("placeholder") || "").toLowerCase();
        const aria = (el.getAttribute("aria-label") || "").toLowerCase();
        const txt = cleanText(el.innerText || "", 120).toLowerCase();
        return ph === queryText || aria === queryText || txt === queryText;
      });
      if (exactAttr) return { el: exactAttr, healedBy: `exact-attr("${queryText}")` };

      // 5. Substring match (prefer shorter labels so we pick the button, not a giant wrapper)
      const partialMatches = pool
        .map((el) => ({ el, lbl: getLabel(el) }))
        .filter(({ lbl }) => lbl && lbl.toLowerCase().includes(queryText))
        .sort((a, b) => a.lbl.length - b.lbl.length);
      if (partialMatches.length > 0) {
        return {
          el: partialMatches[0].el,
          healedBy: `fuzzy-label("${partialMatches[0].lbl}")`,
        };
      }
    }

    return null;
  }

  function resolveElement(opts = {}) {
    const { ref, selector, label, text, target, intent, scrollIntoView = true } = opts;
    let el = null;
    let offset = { x: 0, y: 0 };
    let healedBy = undefined;

    if (typeof ref === "number") {
      const entry = refMap.get(ref);
      if (entry && entry.el && entry.el.isConnected) {
        el = entry.el;
        offset = entry.frameOffset || { x: 0, y: 0 };
      } else if (document.body) {
        el = findByRefDeep(document.body, String(ref));
      }
    }

    if (!el && selector) {
      const candidate = safeQuerySelector(selector);
      if (candidate && isVisible(candidate)) el = candidate;
    }

    if (!el && target?.selector) {
      const candidate = safeQuerySelector(target.selector);
      if (candidate && isVisible(candidate)) {
        el = candidate;
        healedBy = "target.selector";
      }
    }

    if (!el && (label || text || target)) {
      const healed = findBySelfHealing({
        intent,
        role: target?.role,
        label: label || target?.label,
        text: text || target?.text,
        placeholder: target?.placeholder,
        name: target?.name,
      });
      if (healed?.el) {
        el = healed.el;
        healedBy = healed.healedBy;
      }
    }

    if (!el) {
      const desc = ref
        ? `[${ref}]`
        : label || text || selector || target?.label || target?.selector || "target";
      return {
        found: false,
        error: `Element '${desc}' not found on current frame.`,
      };
    }

    // Only scroll into view if actually outside comfortable viewport bounds (preserves hover popups!)
    if (scrollIntoView) {
      const preRect = el.getBoundingClientRect();
      const comfortablyVisible =
        preRect.top >= 16 &&
        preRect.bottom <= window.innerHeight - 16 &&
        preRect.left >= 0 &&
        preRect.right <= window.innerWidth;
      if (!comfortablyVisible) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
    }

    const r = el.getBoundingClientRect();
    const cx = Math.round(r.left + offset.x + r.width / 2);
    const cy = Math.round(r.top + offset.y + r.height / 2);

    return {
      found: true,
      elRefFound: el,
      x: cx,
      y: cy,
      frameUrl: location.href,
      healedBy,
      matchedLabel: getLabel(el),
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute("type") || "").toLowerCase(),
      isContentEditable: Boolean(el.isContentEditable),
      checked: "checked" in el ? Boolean(el.checked) : undefined,
      disabled: Boolean(el.disabled),
    };
  }

  function resolveElementSerializable(opts = {}) {
    const res = resolveElement(opts);
    if (!res.found) return res;
    const { elRefFound: _omit, ...clean } = res;
    return clean;
  }

  function triggerElementClickFallback(opts = {}) {
    const res = resolveElement(opts);
    if (!res.found || !res.elRefFound) return { found: false, error: res.error };
    const el = res.elRefFound;
    el.focus?.();
    for (const evtType of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      el.dispatchEvent(new MouseEvent(evtType, { bubbles: true, cancelable: true, view: window }));
    }
    return {
      found: true,
      x: res.x,
      y: res.y,
      healedBy: res.healedBy,
      matchedLabel: res.matchedLabel,
      tag: res.tag,
    };
  }

  function setNativeValue(el, value) {
    const tag = el.tagName.toLowerCase();
    const proto =
      tag === "textarea"
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function domStep(step) {
    const { action } = step;

    if (action === "fill" || action === "fill_label") {
      const res = resolveElement({
        ref: step.ref,
        selector: step.selector,
        label: step.label,
        target: step.target,
        intent: action === "fill_label" ? "fill_label" : undefined,
        scrollIntoView: true,
      });
      if (!res.found || !res.elRefFound) throw new Error(res.error);
      const el = res.elRefFound;

      el.focus();
      const text = String(step.value ?? "");
      if (el.isContentEditable) {
        if (step.clear !== false) el.textContent = "";
        el.textContent = (el.textContent || "") + text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
      } else {
        const nextVal = step.clear === false ? (el.value || "") + text : text;
        setNativeValue(el, nextVal);
      }
      return {
        ok: true,
        x: res.x,
        y: res.y,
        matchedLabel: res.matchedLabel,
        ...(res.healedBy ? { healedBy: res.healedBy } : {}),
      };
    }

    if (action === "select") {
      const res = resolveElement({
        ref: step.ref,
        selector: step.selector,
        label: step.label,
        target: step.target,
        scrollIntoView: true,
      });
      if (!res.found || !res.elRefFound) throw new Error(res.error);
      const el = res.elRefFound;
      if (el.tagName.toLowerCase() !== "select") {
        throw new Error("Target element is not a <select> element");
      }
      const targetVal = String(step.value ?? "");
      const options = Array.from(el.options);
      const match =
        options.find((o) => o.value === targetVal) ||
        options.find((o) => cleanText(o.text).toLowerCase() === targetVal.toLowerCase()) ||
        options.find((o) => cleanText(o.text).toLowerCase().includes(targetVal.toLowerCase()));
      if (!match) {
        throw new Error(`Option '${targetVal}' not found in <select>`);
      }
      el.value = match.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, selected: match.value, ...(res.healedBy ? { healedBy: res.healedBy } : {}) };
    }

    if (action === "scroll") {
      const dir = step.direction || "down";
      const amt = Number(step.amount || 550);

      // Scroll a specific container if selector points to a scrollable element
      if (step.selector) {
        const container = safeQuerySelector(step.selector);
        const canScrollY = container && container.scrollHeight > container.clientHeight + 10;
        const canScrollX = container && container.scrollWidth > container.clientWidth + 10;
        if (container && (canScrollY || canScrollX)) {
          if (dir === "top") container.scrollTop = 0;
          else if (dir === "bottom") container.scrollTop = container.scrollHeight;
          else if (dir === "up") container.scrollTop -= amt;
          else if (dir === "left") container.scrollLeft -= amt;
          else if (dir === "right") container.scrollLeft += amt;
          else container.scrollTop += amt;
          return {
            ok: true,
            container: step.selector,
            scrollTop: Math.round(container.scrollTop),
            scrollLeft: Math.round(container.scrollLeft),
          };
        }
      }

      if (step.ref || step.selector || step.label || step.target) {
        const res = resolveElement({
          ref: step.ref,
          selector: step.selector,
          label: step.label,
          target: step.target,
          scrollIntoView: true,
        });
        if (!res.found) throw new Error(res.error);
        return { ok: true, scrollY: Math.round(window.scrollY) };
      }

      // Auto-scroll active modal's inner scrollable container if a dialog is open
      const activeModal = findActiveModal();
      const modalScroller = activeModal ? findScrollableChild(activeModal) : null;
      if (modalScroller) {
        if (dir === "top") modalScroller.scrollTop = 0;
        else if (dir === "bottom") modalScroller.scrollTop = modalScroller.scrollHeight;
        else if (dir === "up") modalScroller.scrollTop -= amt;
        else if (dir === "left") modalScroller.scrollLeft -= amt;
        else if (dir === "right") modalScroller.scrollLeft += amt;
        else modalScroller.scrollTop += amt;
        return { ok: true, scrolledModal: true, scrollTop: Math.round(modalScroller.scrollTop) };
      }

      if (dir === "top") window.scrollTo({ top: 0, behavior: "instant" });
      else if (dir === "bottom")
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
      else if (dir === "up") window.scrollBy({ top: -amt, behavior: "instant" });
      else if (dir === "left") window.scrollBy({ left: -amt, behavior: "instant" });
      else if (dir === "right") window.scrollBy({ left: amt, behavior: "instant" });
      else window.scrollBy({ top: amt, behavior: "instant" });
      return { ok: true, scrollY: Math.round(window.scrollY), scrollX: Math.round(window.scrollX) };
    }

    if (action === "wait_for") {
      const timeoutMs = Math.min(Math.max(Number(step.timeoutMs || 5000), 100), 25000);
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (step.selector) {
          const found = safeQuerySelector(step.selector);
          if (found && isVisible(found)) return { ok: true, matched: step.selector };
        } else if (step.value) {
          const bodyText = document.body?.innerText || "";
          if (bodyText.toLowerCase().includes(String(step.value).toLowerCase())) {
            return { ok: true, matched: step.value };
          }
        } else {
          await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 500)));
          return { ok: true };
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${
          step.selector ? `selector '${step.selector}'` : `text '${step.value}'`
        }`
      );
    }

    throw new Error(`Unsupported DOM step '${action}'`);
  }

  // Event-driven DOM mutation quiet detector
  function waitForDomQuiet(options = {}) {
    const quietMs = Number(options.quietMs || 120);
    const maxWaitMs = Number(options.maxWaitMs || 1600);

    return new Promise((resolve) => {
      if (!document.body) {
        resolve({ settled: true, elapsedMs: 0 });
        return;
      }
      const start = Date.now();
      let quietTimer = null;
      let maxTimer = null;

      const finish = (settled) => {
        if (quietTimer) clearTimeout(quietTimer);
        if (maxTimer) clearTimeout(maxTimer);
        observer.disconnect();
        resolve({ settled, elapsedMs: Date.now() - start });
      };

      const observer = new MutationObserver(() => {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finish(true), quietMs);
      });

      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
      });

      quietTimer = setTimeout(() => finish(true), quietMs);
      maxTimer = setTimeout(() => finish(false), maxWaitMs);
    });
  }

  function getAlerts() {
    if (!document.body) return [];
    const nodes = document.querySelectorAll(
      '[role="alert"], [role="status"], [aria-live="assertive"], [data-sonner-toast], .Toastify__toast'
    );
    const alerts = [];
    for (const n of nodes) {
      if (!isVisible(n)) continue;
      const txt = cleanText(n.innerText || n.textContent || "", 140);
      if (txt && !alerts.includes(txt)) {
        alerts.push(txt);
      }
      if (alerts.length >= 5) break;
    }
    return alerts;
  }

  // Find bounding rect of a child iframe by URL to translate cross-origin CDP click coords
  function getIframeOffset(frameUrl) {
    const iframes = Array.from(document.querySelectorAll("iframe"));
    for (const f of iframes) {
      if (f.src && (f.src === frameUrl || frameUrl.startsWith(f.src.split("?")[0]))) {
        const r = f.getBoundingClientRect();
        return { found: true, x: Math.round(r.left), y: Math.round(r.top) };
      }
    }
    return { found: false, x: 0, y: 0 };
  }

  let hudHideTimer = null;

  function showActionHud({ prev = "", current = "", next = "", autoHideMs = 0 } = {}) {
    if (window !== window.top) return { ok: true };
    if (hudHideTimer) {
      clearTimeout(hudHideTimer);
      hudHideTimer = null;
    }
    let hud = document.getElementById(HUD_ID);
    if (!hud) {
      hud = document.createElement("div");
      hud.id = HUD_ID;
      hud.style.cssText =
        "position:fixed;bottom:18px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(17,24,39,0.92);backdrop-filter:blur(8px);color:#f9fafb;border:1px solid rgba(52,211,153,0.45);border-radius:10px;padding:8px 14px;box-shadow:0 8px 24px rgba(0,0,0,0.4);font-family:system-ui,-apple-system,sans-serif;font-size:12px;line-height:1.45;pointer-events:none;max-width:520px;min-width:260px;";
      document.documentElement.appendChild(hud);
    }

    const lines = [];
    if (prev) {
      lines.push(`<div style="color:#9ca3af;">✓ ${prev.replace(/</g, "&lt;")}</div>`);
    }
    if (current) {
      lines.push(`<div style="color:#34d399;font-weight:700;">▶ ${current.replace(/</g, "&lt;")}</div>`);
    }
    if (next) {
      lines.push(`<div style="color:#d1d5db;">⏭ Next: ${next.replace(/</g, "&lt;")}</div>`);
    }
    hud.innerHTML = lines.join("");
    hud.style.display = "block";

    if (autoHideMs > 0) {
      hudHideTimer = setTimeout(() => {
        const el = document.getElementById(HUD_ID);
        if (el) el.remove();
      }, autoHideMs);
    }
    return { ok: true };
  }

  // Human-in-the-loop pause banner
  function waitForHuman(options = {}) {
    const message = String(
      options.message || "Complete the manual action (OTP / Login / Confirmation), then click Continue."
    );
    const timeoutMs = Math.min(Math.max(Number(options.timeoutMs || 180000), 5000), 600000);

    const existing = document.getElementById(HUMAN_BANNER_ID);
    if (existing) existing.remove();

    return new Promise((resolve, reject) => {
      const banner = document.createElement("div");
      banner.id = HUMAN_BANNER_ID;
      banner.style.cssText =
        "position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#111827;color:#f9fafb;border:2px solid #f59e0b;border-radius:10px;padding:12px 16px;box-shadow:0 12px 30px rgba(0,0,0,0.45);display:flex;align-items:center;gap:12px;font-family:system-ui,-apple-system,sans-serif;font-size:13px;max-width:90vw;";

      const textSpan = document.createElement("span");
      textSpan.textContent = `⏸ AI Paused: ${message}`;
      textSpan.style.fontWeight = "600";

      const continueBtn = document.createElement("button");
      continueBtn.textContent = "Continue AI ▶";
      continueBtn.style.cssText =
        "background:#10b981;color:#06281e;border:none;border-radius:6px;padding:6px 12px;font-weight:700;cursor:pointer;white-space:nowrap;";

      const cancelBtn = document.createElement("button");
      cancelBtn.textContent = "Cancel";
      cancelBtn.style.cssText =
        "background:#374151;color:#f3f4f6;border:none;border-radius:6px;padding:6px 10px;font-weight:600;cursor:pointer;white-space:nowrap;";

      banner.appendChild(textSpan);
      banner.appendChild(continueBtn);
      banner.appendChild(cancelBtn);
      document.documentElement.appendChild(banner);

      const timer = setTimeout(() => {
        banner.remove();
        reject(new Error(`Human handoff timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);

      continueBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        clearTimeout(timer);
        banner.remove();
        resolve({ ok: true, resumedByUser: true });
      });

      cancelBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        clearTimeout(timer);
        banner.remove();
        reject(new Error("User canceled AI execution from the human-handoff banner."));
      });
    });
  }

  // Build resilient CSS selector + self-healing target metadata for Live Macro Recorder
  function buildRecordedTarget(el) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || (tag === "input" ? el.getAttribute("type") || "text" : tag);
    const label = getLabel(el);
    const text = cleanText(el.innerText || "", 60);
    const placeholder = el.getAttribute("placeholder") || undefined;
    const name = el.getAttribute("name") || undefined;

    let selector = "";
    if (el.id && !/^\d/.test(el.id) && !el.id.includes(":")) {
      selector = `#${CSS.escape(el.id)}`;
    } else if (el.getAttribute("data-testid")) {
      selector = `[data-testid="${CSS.escape(el.getAttribute("data-testid"))}"]`;
    } else if (name) {
      selector = `${tag}[name="${CSS.escape(name)}"]`;
    } else if (el.getAttribute("aria-label")) {
      selector = `${tag}[aria-label="${CSS.escape(el.getAttribute("aria-label"))}"]`;
    } else {
      // Short structural path
      const parts = [];
      let cur = el;
      while (cur && cur !== document.body && parts.length < 3) {
        const t = cur.tagName.toLowerCase();
        const parent = cur.parentElement;
        if (!parent) break;
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          parts.unshift(`${t}:nth-of-type(${siblings.indexOf(cur) + 1})`);
        } else {
          parts.unshift(t);
        }
        cur = parent;
      }
      selector = parts.join(" > ");
    }

    return {
      selector,
      target: {
        role,
        ...(label ? { label } : {}),
        ...(text ? { text } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(name ? { name } : {}),
        ...(selector ? { selector } : {}),
      },
    };
  }

  function startRecorder() {
    if (recordingActive) return { ok: true, alreadyRecording: true };
    recordingActive = true;

    if (window === window.top) {
      let pill = document.getElementById(RECORDER_PILL_ID);
      if (!pill) {
        pill = document.createElement("div");
        pill.id = RECORDER_PILL_ID;
        pill.textContent = "● Recording Macro";
        pill.style.cssText =
          "position:fixed;bottom:14px;right:14px;z-index:2147483647;background:#dc2626;color:#fff;padding:5px 10px;border-radius:999px;font-family:system-ui,sans-serif;font-size:12px;font-weight:700;pointer-events:none;box-shadow:0 4px 12px rgba(220,38,38,0.45);";
        document.documentElement.appendChild(pill);
      }
    }

    const onClick = (e) => {
      if (!recordingActive) return;
      const rawTarget = e.target;
      if (!(rawTarget instanceof Element) || isInternalUi(rawTarget)) return;
      const interactive = rawTarget.closest(
        'button, a, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [contenteditable="true"]'
      ) || rawTarget;
      const tag = interactive.tagName.toLowerCase();
      if (["input", "textarea", "select"].includes(tag)) {
        const t = (interactive.getAttribute("type") || "text").toLowerCase();
        if (!["submit", "button", "checkbox", "radio"].includes(t)) {
          return; // Value will be captured on change
        }
      }
      const { selector, target } = buildRecordedTarget(interactive);
      chrome.runtime.sendMessage({
        type: "recorder_step",
        step: { action: "click", selector, target },
      });
    };

    const onChange = (e) => {
      if (!recordingActive) return;
      const el = e.target;
      if (!(el instanceof Element) || isInternalUi(el)) return;
      const tag = el.tagName.toLowerCase();
      const inputType = (el.getAttribute("type") || "text").toLowerCase();
      if (inputType === "password") return; // Never record plaintext passwords!

      const { selector, target } = buildRecordedTarget(el);
      if (tag === "select") {
        chrome.runtime.sendMessage({
          type: "recorder_step",
          step: { action: "select", selector, target, value: el.value },
        });
      } else if (inputType === "checkbox" || inputType === "radio") {
        chrome.runtime.sendMessage({
          type: "recorder_step",
          step: { action: "check", selector, target, checked: Boolean(el.checked) },
        });
      } else if (tag === "input" || tag === "textarea") {
        chrome.runtime.sendMessage({
          type: "recorder_step",
          step: { action: "fill", selector, target, value: el.value },
        });
      }
    };

    window.addEventListener("click", onClick, true);
    window.addEventListener("change", onChange, true);
    recorderListeners = { onClick, onChange };
    return { ok: true };
  }

  function stopRecorder() {
    recordingActive = false;
    if (recorderListeners) {
      window.removeEventListener("click", recorderListeners.onClick, true);
      window.removeEventListener("change", recorderListeners.onChange, true);
      recorderListeners = null;
    }
    const pill = document.getElementById(RECORDER_PILL_ID);
    if (pill) pill.remove();
    return { ok: true };
  }

  function domToMarkdown(root) {
    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "TEMPLATE", "IFRAME"]);

    function walk(node) {
      if (!node) return "";
      if (node.nodeType === Node.TEXT_NODE) {
        return (node.nodeValue || "").replace(/\s+/g, " ");
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const el = node;
      if (SKIP_TAGS.has(el.tagName) || isInternalUi(el)) return "";
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return "";

      const tag = el.tagName.toLowerCase();
      if (tag === "br") return "\n";
      if (tag === "hr") return "\n---\n";

      if (tag === "pre") {
        const code = (el.innerText || el.textContent || "").trimEnd();
        return code ? `\n\`\`\`\n${code}\n\`\`\`\n` : "";
      }

      const inner = Array.from(el.childNodes).map(walk).join("");
      const trimmed = inner.trim();
      if (!trimmed) return "";

      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        return `\n${"#".repeat(level)} ${trimmed}\n`;
      }
      if (tag === "a") {
        const href = el.getAttribute("href");
        if (href && !href.startsWith("javascript:")) {
          try {
            const abs = new URL(href, location.href).href;
            return `[${trimmed}](${abs})`;
          } catch {
            return `[${trimmed}](${href})`;
          }
        }
        return trimmed;
      }
      if (tag === "code") return `\`${trimmed}\``;
      if (tag === "strong" || tag === "b") return `**${trimmed}**`;
      if (tag === "em" || tag === "i") return `*${trimmed}*`;
      if (tag === "blockquote") {
        return `\n${trimmed.split("\n").map((l) => `> ${l}`).join("\n")}\n`;
      }
      if (tag === "li") return `\n- ${trimmed}`;
      if (["p", "div", "section", "article", "header", "footer", "main", "ul", "ol"].includes(tag)) {
        return `\n${trimmed}\n`;
      }
      return inner;
    }

    return walk(root)
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function extract(options = {}) {
    const mode = options.mode || "text";
    const maxChars = Number(options.maxChars || 12000);
    const root = options.selector ? safeQuerySelector(options.selector) : document.body;
    if (!root) {
      throw new Error(
        options.selector ? `Selector '${options.selector}' not found` : "Document body not ready"
      );
    }

    if (mode === "markdown") {
      const md = domToMarkdown(root);
      return {
        url: location.href,
        title: document.title,
        truncated: md.length > maxChars,
        text: md.slice(0, maxChars),
      };
    }

    if (mode === "links") {
      const anchors = Array.from(root.querySelectorAll("a[href]"));
      const links = anchors
        .filter((a) => isVisible(a))
        .slice(0, 200)
        .map((a) => ({
          text: cleanText(a.innerText || a.getAttribute("aria-label") || "", 80),
          href: a.href,
        }));
      return { url: location.href, title: document.title, count: links.length, links };
    }

    if (mode === "tables") {
      const tables = Array.from(root.querySelectorAll("table")).slice(0, 10);
      const parsed = tables.map((table) => {
        const rows = Array.from(table.querySelectorAll("tr")).slice(0, 100);
        return rows.map((tr) =>
          Array.from(tr.querySelectorAll("th,td")).map((cell) => cleanText(cell.innerText, 120))
        );
      });
      return {
        url: location.href,
        title: document.title,
        tableCount: parsed.length,
        tables: parsed,
      };
    }

    const text = (root.innerText || root.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
    return {
      url: location.href,
      title: document.title,
      truncated: text.length > maxChars,
      text: text.slice(0, maxChars),
    };
  }

  function checkWaitCondition(options = {}) {
    if (options.selector) {
      const found = safeQuerySelector(options.selector);
      if (found && isVisible(found)) return { matched: options.selector };
    } else if (options.value) {
      const bodyText = document.body?.innerText || "";
      if (bodyText.toLowerCase().includes(String(options.value).toLowerCase())) {
        return { matched: options.value };
      }
    }
    return { matched: null };
  }

  function extractSafe(options = {}) {
    try {
      return { ok: true, ...extract(options) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  window.__fbm = {
    version: "2.3.1",
    snapshot,
    collectFrameSnapshot,
    applyGlobalOverlay,
    clearOverlay,
    resolveElement: resolveElementSerializable,
    triggerElementClickFallback,
    domStep,
    checkWaitCondition,
    waitForDomQuiet,
    getAlerts,
    getIframeOffset,
    waitForHuman,
    showActionHud,
    startRecorder,
    stopRecorder,
    extract,
    extractSafe,
  };
})();
