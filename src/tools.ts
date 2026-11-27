import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeController } from "./bridge.js";
import { ActionStep, deleteMacro, getMacro, listMacros, saveMacro } from "./macros.js";

export const selfHealingTargetSchema = z
  .object({
    role: z.string().optional().describe("ARIA role or HTML tag (e.g. 'button', 'textbox')"),
    label: z.string().optional().describe("Accessible label, aria-label, or associated <label>"),
    text: z.string().optional().describe("Visible button/link text"),
    placeholder: z.string().optional().describe("Input placeholder text"),
    name: z.string().optional().describe("HTML name attribute"),
    selector: z.string().optional().describe("Backup CSS selector"),
  })
  .optional()
  .describe("Optional self-healing fallback attributes used when primary ref/selector changes");

export const stepSchema = z.object({
  action: z
    .enum([
      "click",
      "click_text",
      "fill",
      "fill_label",
      "type",
      "press",
      "select",
      "check",
      "hover",
      "scroll",
      "wait_for",
      "wait_for_human",
      "wait_for_download",
      "navigate",
      "upload",
    ])
    .describe(
      "Action type ('click_text' & 'fill_label' work in 1 shot without taking a snapshot first; 'wait_for_human' pauses with an on-screen Continue banner for OTP/2FA/payment)"
    ),
  ref: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Numeric element reference [1], [2], ... from browser_snapshot"),
  selector: z
    .string()
    .optional()
    .describe("CSS selector when ref is not used (useful for saved macros or wait_for)"),
  label: z
    .string()
    .optional()
    .describe("Target input label/placeholder for action='fill_label' or fallback matching"),
  target: selfHealingTargetSchema,
  value: z
    .string()
    .optional()
    .describe(
      "Text to fill/type, button text for 'click_text', option for 'select', key combo for 'press', URL for 'navigate', text for 'wait_for', or prompt message for 'wait_for_human'"
    ),
  filePath: z
    .string()
    .optional()
    .describe("Absolute local file path for action='upload'"),
  clear: z
    .boolean()
    .optional()
    .describe("Clear existing input value before filling/typing (default true for fill)"),
  submit: z.boolean().optional().describe("Press Enter immediately after fill/fill_label/type"),
  checked: z
    .boolean()
    .optional()
    .describe("Desired checkbox state for 'check' action (default true)"),
  direction: z.enum(["up", "down", "top", "bottom"]).optional().describe("Scroll direction"),
  amount: z.number().int().positive().optional().describe("Scroll pixel distance (default 550)"),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Timeout in ms for wait_for, wait_for_human, or navigate"),
});

interface SnapshotResult {
  tabId: number;
  url: string;
  title: string;
  formatted: string;
  screenshotBase64?: string;
}

interface ActionVerification {
  urlChanged?: { from: string; to: string } | false;
  alerts?: string[];
  newNetworkErrors?: Array<Record<string, unknown>>;
  newConsoleErrors?: Array<Record<string, unknown>>;
  selfHealed?: Array<{ stepIndex: number; healedBy: string }>;
  downloads?: Array<{ filename: string; fileSize?: number }>;
}

function formatVerification(v?: ActionVerification): string {
  if (!v) return "";
  const lines: string[] = [];
  if (v.urlChanged) {
    lines.push(`- URL changed: ${v.urlChanged.from} -> ${v.urlChanged.to}`);
  }
  if (v.downloads && v.downloads.length > 0) {
    lines.push(
      `- Downloads completed: ${v.downloads.map((d) => d.filename).join(", ")}`
    );
  }
  if (v.alerts && v.alerts.length > 0) {
    lines.push(`- Page alerts/toasts: ${v.alerts.map((a) => `"${a}"`).join("; ")}`);
  }
  if (v.newNetworkErrors && v.newNetworkErrors.length > 0) {
    lines.push(`- New HTTP/network errors (${v.newNetworkErrors.length}): ${JSON.stringify(v.newNetworkErrors)}`);
  }
  if (v.newConsoleErrors && v.newConsoleErrors.length > 0) {
    lines.push(`- New console errors (${v.newConsoleErrors.length}): ${JSON.stringify(v.newConsoleErrors)}`);
  }
  if (v.selfHealed && v.selfHealed.length > 0) {
    lines.push(
      `- Self-healed selectors: ${v.selfHealed
        .map((h) => `step ${h.stepIndex} via ${h.healedBy}`)
        .join(", ")}`
    );
  }
  return lines.length > 0 ? `\nVerification:\n${lines.join("\n")}` : "";
}

function errorResponse(err: unknown) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ],
  };
}

export function registerBrowserTools(server: McpServer, bridge: BridgeController): void {
  server.tool(
    "browser_open",
    "Manage live logged-in Chrome tabs (open URL, list tabs, switch active tab, reload, or close tab). Automatically returns an interactive element snapshot (across main page + iframes) when opening or switching tabs.",
    {
      op: z
        .enum(["open", "list", "switch", "close", "reload"])
        .default("open")
        .describe("Tab operation"),
      url: z.string().optional().describe("URL to open when op='open'"),
      tabId: z.number().int().optional().describe("Target Chrome tabId for switch/close/reload"),
      active: z.boolean().optional().default(true).describe("Focus the newly opened tab"),
      returnSnapshot: z
        .boolean()
        .optional()
        .default(true)
        .describe("Automatically include a text snapshot after open/switch/reload"),
      viewportOnly: z
        .boolean()
        .optional()
        .default(false)
        .describe("Exclude offscreen elements for smaller, faster snapshots"),
    },
    async ({ op, url, tabId, active, returnSnapshot, viewportOnly }) => {
      try {
        if (op === "open" && !url) {
          throw new Error("'url' is required when op='open'.");
        }
        if ((op === "switch" || op === "close") && typeof tabId !== "number") {
          throw new Error(`'tabId' is required when op='${op}'.`);
        }

        const tabRes = await bridge.call<Record<string, unknown>>("tabs_manage", {
          op,
          url,
          tabId,
          active,
        });

        if (
          returnSnapshot &&
          (op === "open" || op === "switch" || op === "reload") &&
          typeof tabRes?.tabId === "number"
        ) {
          try {
            const snap = await bridge.call<SnapshotResult>("snapshot", {
              tabId: tabRes.tabId,
              screenshot: false,
              viewportOnly,
            });
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Tab ${snap.tabId} ready.\n\n${snap.formatted}`,
                },
              ],
            };
          } catch {
            // Restricted or non-scriptable page; return raw tab info
          }
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(tabRes, null, 2) }],
        };
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  server.tool(
    "browser_snapshot",
    "Get a fast, compact list of interactive elements ([1], [2], ...) across the page, open Shadow DOM, and iframes. Supports viewportOnly=true and diff=true to cut token usage by 50%+, and screenshot=true for Set-of-Mark JPEG.",
    {
      tabId: z.number().int().optional().describe("Optional tabId (defaults to active Chrome tab)"),
      viewportOnly: z
        .boolean()
        .optional()
        .default(false)
        .describe("Only list elements currently inside the visible viewport"),
      diff: z
        .boolean()
        .optional()
        .default(false)
        .describe("Only return newly added or modified elements compared to the previous snapshot"),
      ignoreModal: z
        .boolean()
        .optional()
        .default(false)
        .describe("By default, if a modal dialog is open, only its elements are indexed; set true to index the background page too"),
      screenshot: z
        .boolean()
        .optional()
        .default(false)
        .describe("Capture annotated Set-of-Mark JPEG screenshot"),
      maxElements: z
        .number()
        .int()
        .min(10)
        .max(300)
        .optional()
        .default(140)
        .describe("Maximum interactive elements to index"),
    },
    async ({ tabId, viewportOnly, diff, ignoreModal, screenshot, maxElements }) => {
      try {
        const snap = await bridge.call<SnapshotResult>("snapshot", {
          tabId,
          viewportOnly,
          diff,
          ignoreModal,
          screenshot,
          maxElements,
        });

        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [
          {
            type: "text",
            text: `Tab ID: ${snap.tabId}\n${snap.formatted}`,
          },
        ];

        if (snap.screenshotBase64) {
          content.push({
            type: "image",
            data: snap.screenshotBase64,
            mimeType: "image/jpeg",
          });
        }

        return { content };
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  server.tool(
    "browser_act",
    "Execute one or MULTIPLE browser actions in a single batch (including 1-shot 'click_text' & 'fill_label', 'upload', 'wait_for_human', and [ref] actions), verify network/toast outcome, and return an updated snapshot.",
    {
      tabId: z.number().int().optional().describe("Optional tabId (defaults to active Chrome tab)"),
      steps: z
        .array(stepSchema)
        .min(1)
        .describe("Ordered list of actions to execute sequentially without extra LLM round-trips"),
      returnSnapshot: z
        .boolean()
        .optional()
        .default(true)
        .describe("Return fresh interactive element snapshot after steps complete"),
      viewportOnly: z
        .boolean()
        .optional()
        .default(false)
        .describe("Limit post-action snapshot to viewport elements"),
      diff: z
        .boolean()
        .optional()
        .default(false)
        .describe("Return only changed elements in the post-action snapshot"),
    },
    async ({ tabId, steps, returnSnapshot, viewportOnly, diff }) => {
      try {
        const hasHumanWait = steps.some((s) => s.action === "wait_for_human");
        const timeout = hasHumanWait
          ? 240000
          : Math.max(30000, steps.length * 10000);

        const res = await bridge.call<{
          tabId: number;
          stepsCompleted: number;
          results: unknown[];
          verification?: ActionVerification;
          snapshot?: SnapshotResult | null;
        }>("act", { tabId, steps, returnSnapshot, viewportOnly, diff }, timeout);

        const summary = `Completed ${res.stepsCompleted} step(s) on tab ${res.tabId}.${formatVerification(
          res.verification
        )}`;
        const text = res.snapshot ? `${summary}\n\n${res.snapshot.formatted}` : summary;
        return {
          content: [{ type: "text" as const, text }],
        };
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  server.tool(
    "browser_extract",
    "Extract clean readable text, visible links, or parsed HTML tables from the current Chrome tab without raw DOM bloat.",
    {
      tabId: z.number().int().optional().describe("Optional tabId (defaults to active Chrome tab)"),
      mode: z.enum(["text", "links", "tables"]).default("text").describe("Extraction format"),
      selector: z.string().optional().describe("Optional CSS selector to scope extraction"),
      maxChars: z
        .number()
        .int()
        .min(200)
        .max(50000)
        .optional()
        .default(12000)
        .describe("Max characters when mode='text'"),
    },
    async ({ tabId, mode, selector, maxChars }) => {
      try {
        const data = await bridge.call<Record<string, unknown>>("extract", {
          tabId,
          mode,
          selector,
          maxChars,
        });
        const output =
          mode === "text" && typeof data.text === "string"
            ? `URL: ${data.url}\nTitle: ${data.title}\n\n${data.text}`
            : JSON.stringify(data, null, 2);
        return {
          content: [{ type: "text" as const, text: output }],
        };
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  server.tool(
    "browser_network",
    "Capture and inspect background XHR / fetch JSON API calls made by the page—often 10x faster and cleaner than scraping DOM.",
    {
      op: z
        .enum(["enable", "list", "get_body", "clear"])
        .default("list")
        .describe(
          "'enable' starts XHR/fetch capture on tab; 'list' lists recent API requests; 'get_body' reads the JSON/text response body; 'clear' resets buffer"
        ),
      tabId: z.number().int().optional().describe("Optional tabId (defaults to active Chrome tab)"),
      urlPattern: z
        .string()
        .optional()
        .describe("Substring filter when op='list' (e.g. '/api/' or 'graphql')"),
      httpMethod: z.string().optional().describe("Optional HTTP method filter (e.g. 'GET', 'POST')"),
      requestId: z
        .string()
        .optional()
        .describe("Target requestId from op='list' when calling op='get_body'"),
      limit: z.number().int().min(1).max(80).optional().default(30),
      maxChars: z.number().int().min(200).max(100000).optional().default(20000),
    },
    async ({ op, tabId, urlPattern, httpMethod, requestId, limit, maxChars }) => {
      try {
        const res = await bridge.call<Record<string, unknown>>("network", {
          op,
          tabId,
          urlPattern,
          httpMethod,
          requestId,
          limit,
          maxChars,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  server.tool(
    "browser_macro",
    "Save, list, run, or delete deterministic self-healing browser macros (including macros recorded live from the Chrome Extension popup) for <1s zero-token replay.",
    {
      op: z.enum(["list", "save", "run", "delete"]).describe("Macro operation"),
      name: z.string().optional().describe("Macro identifier (letters, numbers, '-', '_')"),
      description: z.string().optional().describe("Description when saving a macro"),
      startUrl: z.string().optional().describe("Optional starting URL navigated before running steps"),
      steps: z
        .array(stepSchema)
        .optional()
        .describe("Steps to save (include 'target' metadata for automatic self-healing)"),
      tabId: z.number().int().optional().describe("Optional tabId when op='run'"),
    },
    async ({ op, name, description, startUrl, steps, tabId }) => {
      try {
        if (op === "list") {
          return {
            content: [{ type: "text" as const, text: JSON.stringify(listMacros(), null, 2) }],
          };
        }
        if (!name) {
          throw new Error(`'name' is required for macro op='${op}'.`);
        }
        if (op === "delete") {
          const deleted = deleteMacro(name);
          return {
            content: [
              {
                type: "text" as const,
                text: deleted ? `Deleted macro '${name}'.` : `Macro '${name}' did not exist.`,
              },
            ],
          };
        }
        if (op === "save") {
          if (!steps || steps.length === 0) {
            throw new Error("'steps' is required when saving a macro.");
          }
          const saved = saveMacro({
            name,
            description,
            startUrl,
            steps: steps as ActionStep[],
          });
          return {
            content: [
              {
                type: "text" as const,
                text: `Saved macro '${saved.name}' with ${saved.steps.length} step(s).`,
              },
            ],
          };
        }

        const macro = getMacro(name);
        const runSteps: ActionStep[] = macro.startUrl
          ? [{ action: "navigate", value: macro.startUrl }, ...macro.steps]
          : macro.steps;

        const res = await bridge.call<{
          tabId: number;
          stepsCompleted: number;
          verification?: ActionVerification;
          snapshot?: SnapshotResult | null;
        }>("act", { tabId, steps: runSteps, returnSnapshot: true }, 60000);

        return {
          content: [
            {
              type: "text" as const,
              text: `Ran macro '${macro.name}' (${res.stepsCompleted} steps) on tab ${
                res.tabId
              }.${formatVerification(res.verification)}${
                res.snapshot ? `\n\n${res.snapshot.formatted}` : ""
              }`,
            },
          ],
        };
      } catch (err) {
        return errorResponse(err);
      }
    }
  );

  server.tool(
    "browser_debug",
    "Check Chrome Extension bridge connection status or inspect recent console errors and failed HTTP network requests on a tab.",
    {
      op: z
        .enum(["status", "logs"])
        .default("logs")
        .describe("'status' checks extension bridge; 'logs' fetches console/network errors"),
      tabId: z.number().int().optional().describe("Optional tabId for logs"),
      clear: z.boolean().optional().default(false).describe("Clear captured logs after reading"),
    },
    async ({ op, tabId, clear }) => {
      try {
        if (op === "status") {
          const status = await bridge.getStatus();
          return {
            content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
          };
        }
        const logs = await bridge.call<Record<string, unknown>>("debug", { tabId, clear });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(logs, null, 2) }],
        };
      } catch (err) {
        return errorResponse(err);
      }
    }
  );
}
