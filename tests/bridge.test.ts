import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebSocket } from "ws";
import { BridgeController } from "../src/bridge.js";
import { getOrCreateToken } from "../src/config.js";
import { registerBrowserTools } from "../src/tools.js";

test("Fast Browser MCP v2: security, relay, intents, verification, network capture, and live recorder", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fbm-v2-test-"));
  const testPort = 29456;
  process.env.FBM_DATA_DIR = tmpDir;
  process.env.FBM_PORT = String(testPort);
  delete process.env.FBM_ALLOW_TEST_ORIGIN;

  const token = getOrCreateToken();
  assert.equal(token.length, 48);

  const primaryBridge = new BridgeController(testPort, token);
  const secondaryBridge = new BridgeController(testPort, token);

  assert.equal(await primaryBridge.ensureStarted(), "hosted");
  assert.equal(await secondaryBridge.ensureStarted(), "relayed");

  // Unauthenticated /health probe should succeed with 200 and NOT expose wildcard CORS
  const healthResp = await fetch(`http://127.0.0.1:${testPort}/health`);
  assert.equal(healthResp.status, 200);
  assert.equal(healthResp.headers.get("access-control-allow-origin"), null);

  // Reject non-extension origin
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${testPort}/ws?token=${token}`, {
          headers: { Origin: "https://evil.example.com" },
        });
        badWs.on("open", () => {
          badWs.close();
          resolve();
        });
        badWs.on("error", reject);
      })
  );

  // Connect simulated v2 Chrome Extension
  const recordedBatches: unknown[][] = [];
  const extWs = await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${testPort}/ws?token=${token}`, {
      headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" },
    });
    socket.on("open", () => resolve(socket));
    socket.on("error", reject);
  });

  extWs.send(JSON.stringify({ type: "hello", info: { extensionVersion: "2.0.0" } }));

  const fakeJpegBase64 = Buffer.from("fake-jpeg-bytes").toString("base64");
  let macroAckPromiseResolve: ((msg: Record<string, unknown>) => void) | null = null;

  extWs.on("message", (raw) => {
    const msg = JSON.parse(String(raw)) as Record<string, unknown>;
    if (msg.type === "save_recorded_macro_ack" && macroAckPromiseResolve) {
      macroAckPromiseResolve(msg);
      return;
    }

    const id = msg.id as string | undefined;
    const method = msg.method as string | undefined;
    const params = (msg.params as Record<string, unknown>) || {};
    if (!id || !method) return;

    if (method === "tabs_manage") {
      extWs.send(
        JSON.stringify({
          id,
          ok: true,
          result: { tabId: 42, title: "Dashboard", url: params.url || "https://app.example.com" },
        })
      );
      return;
    }

    if (method === "snapshot") {
      extWs.send(
        JSON.stringify({
          id,
          ok: true,
          result: {
            tabId: 42,
            url: "https://app.example.com/login",
            title: "Login",
            formatted: params.diff
              ? 'URL: https://app.example.com/login\nTitle: Login\nInteractive Elements (3 of 3 across 2 frames):\n[2] button "Verify OTP" [iframe] [NEW/CHANGED]\n(... 2 unchanged elements omitted in diff mode)'
              : 'URL: https://app.example.com/login\nTitle: Login\nInteractive Elements (3 of 3 across 2 frames):\n[1] email "Email"\n[2] password "Password"\n[3] button "Sign In" [iframe]',
            ...(params.screenshot ? { screenshotBase64: fakeJpegBase64 } : {}),
          },
        })
      );
      return;
    }

    if (method === "act") {
      const steps = (params.steps as unknown[]) || [];
      recordedBatches.push(steps);
      extWs.send(
        JSON.stringify({
          id,
          ok: true,
          result: {
            tabId: 42,
            stepsCompleted: steps.length,
            results: steps.map((_, idx) => ({ stepIndex: idx, ok: true })),
            verification: {
              urlChanged: { from: "https://app.example.com/login", to: "https://app.example.com/home" },
              alerts: ["Signed in successfully!"],
              dialogs: [{ type: "confirm", message: "Proceed?", handledAs: "accept" }],
              openedTabs: [{ tabId: 99, url: "https://app.example.com/oauth", title: "OAuth" }],
              newNetworkErrors: [],
              newConsoleErrors: [],
              selfHealed: [{ stepIndex: 1, healedBy: 'role+label("sign in")' }],
            },
            snapshot: {
              tabId: 42,
              url: "https://app.example.com/home",
              title: "Home",
              formatted: 'URL: https://app.example.com/home\nTitle: Home\nInteractive Elements (1 of 1):\n[1] button "Export CSV"',
              ...(params.screenshot ? { screenshotBase64: fakeJpegBase64 } : {}),
            },
          },
        })
      );
      return;
    }

    if (method === "extract") {
      extWs.send(
        JSON.stringify({
          id,
          ok: true,
          result: {
            tabId: 42,
            url: "https://app.example.com/docs",
            title: "Docs",
            truncated: false,
            text: params.mode === "markdown" ? "# Heading\n\n- Item 1" : "Heading Item 1",
          },
        })
      );
      return;
    }

    if (method === "network") {
      if (params.op === "get_body") {
        extWs.send(
          JSON.stringify({
            id,
            ok: true,
            result: {
              tabId: 42,
              requestId: params.requestId,
              status: 200,
              body: JSON.stringify({ user: "Tamiz", plan: "pro" }),
            },
          })
        );
      } else {
        extWs.send(
          JSON.stringify({
            id,
            ok: true,
            result: {
              tabId: 42,
              count: 1,
              requests: [{ requestId: "req-99", method: "GET", url: "https://app.example.com/api/me", status: 200 }],
            },
          })
        );
      }
      return;
    }
  });

  const mcpServer = new McpServer({ name: "fast-browser-mcp", version: "2.0.0" });
  registerBrowserTools(mcpServer, secondaryBridge);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client-v2", version: "2.0.0" });
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

  // 1. Test diff + cross-frame snapshot
  const diffSnap = await client.callTool({
    name: "browser_snapshot",
    arguments: { diff: true, viewportOnly: true },
  });
  const diffText = (diffSnap.content as Array<{ type: string; text: string }>)[0].text;
  assert.match(diffText, /\[iframe\] \[NEW\/CHANGED\]/);
  assert.match(diffText, /unchanged elements omitted/);

  // 2. Test 1-shot intents (fill_label + click_text + multi-file upload + double_click + horizontal scroll + screenshot) and post-action verification
  const actRes = await client.callTool({
    name: "browser_act",
    arguments: {
      screenshot: true,
      steps: [
        { action: "fill_label", label: "Email", value: "tamiz@example.com" },
        { action: "click_text", value: "Sign In" },
        { action: "double_click", ref: 1 },
        { action: "right_click", ref: 1 },
        { action: "drag", ref: 1, targetRef: 2 },
        { action: "scroll", direction: "right", amount: 300 },
        { action: "upload", filePaths: ["/tmp/example1.png", "/tmp/example2.png"] },
        { action: "back" },
        { action: "forward" },
      ],
      dialogAction: "accept",
      switchToNewTab: true,
    },
  });
  const actContent = actRes.content as Array<{ type: string; text?: string; data?: string }>;
  const actText = actContent[0].text || "";
  assert.match(actText, /URL changed:/);
  assert.match(actText, /Signed in successfully!/);
  assert.match(actText, /Native JS dialogs handled: \[confirm\] "Proceed\?" -> accept/);
  assert.match(actText, /New tab\(s\) opened: tab 99/);
  assert.match(actText, /Self-healed selectors:/);
  assert.equal(actContent.length, 2);
  assert.equal(actContent[1].type, "image");
  assert.equal(actContent[1].data, fakeJpegBase64);

  // 2b. Test browser_open history navigation (back / forward) and markdown extraction
  const backRes = await client.callTool({
    name: "browser_open",
    arguments: { op: "back", tabId: 42 },
  });
  assert.match((backRes.content as Array<{ type: string; text: string }>)[0].text, /Tab 42 ready/);

  const mdRes = await client.callTool({
    name: "browser_extract",
    arguments: { mode: "markdown" },
  });
  assert.match((mdRes.content as Array<{ type: string; text: string }>)[0].text, /# Heading\n\n- Item 1/);

  // 3. Test browser_network API capture & JSON body retrieval
  const netList = await client.callTool({
    name: "browser_network",
    arguments: { op: "list", urlPattern: "/api/" },
  });
  assert.match((netList.content as Array<{ type: string; text: string }>)[0].text, /req-99/);

  const netBody = await client.callTool({
    name: "browser_network",
    arguments: { op: "get_body", requestId: "req-99" },
  });
  assert.match((netBody.content as Array<{ type: string; text: string }>)[0].text, /"plan\\":\\"pro\\"/);

  // 4. Test Live Macro Recorder WebSocket save -> MCP replay
  const ackPromise = new Promise<Record<string, unknown>>((resolve) => {
    macroAckPromiseResolve = resolve;
  });
  extWs.send(
    JSON.stringify({
      type: "save_recorded_macro",
      reqId: "rec-1",
      macro: {
        name: "live_recorded_flow",
        startUrl: "https://app.example.com/login",
        steps: [
          {
            action: "click",
            selector: "#old-broken-id",
            target: { role: "button", label: "Sign In", text: "Sign In" },
          },
        ],
      },
    })
  );
  const ack = await ackPromise;
  assert.equal(ack.ok, true);

  const replayRes = await client.callTool({
    name: "browser_macro",
    arguments: { op: "run", name: "live_recorded_flow" },
  });
  assert.match((replayRes.content as Array<{ type: string; text: string }>)[0].text, /Ran macro 'live_recorded_flow'/);

  // 5. Test parameterized macros ({{var}}) + op='get' + missing-var validation
  const saveParamRes = await client.callTool({
    name: "browser_macro",
    arguments: {
      op: "save",
      name: "search_template",
      startUrl: "https://app.example.com/{{section}}",
      steps: [{ action: "fill_label", label: "Search", value: "{{query}}", submit: true }],
    },
  });
  assert.match(
    (saveParamRes.content as Array<{ type: string; text: string }>)[0].text,
    /variables: query, section/
  );

  const getParamRes = await client.callTool({
    name: "browser_macro",
    arguments: { op: "get", name: "search_template" },
  });
  assert.match(
    (getParamRes.content as Array<{ type: string; text: string }>)[0].text,
    /"variables": \[\s*"query",\s*"section"\s*\]/
  );

  const missingVarRes = await client.callTool({
    name: "browser_macro",
    arguments: { op: "run", name: "search_template", vars: { query: "invoice" } },
  });
  assert.equal(missingVarRes.isError, true);
  assert.match(
    (missingVarRes.content as Array<{ type: string; text: string }>)[0].text,
    /requires variable\(s\): section/
  );

  const runParamRes = await client.callTool({
    name: "browser_macro",
    arguments: {
      op: "run",
      name: "search_template",
      vars: { section: "billing", query: "invoice-42" },
    },
  });
  assert.match(
    (runParamRes.content as Array<{ type: string; text: string }>)[0].text,
    /Ran macro 'search_template'/
  );
  const lastBatch = recordedBatches[recordedBatches.length - 1] as Array<{ value?: string }>;
  assert.equal(lastBatch[0].value, "https://app.example.com/billing");
  assert.equal(lastBatch[1].value, "invoice-42");

  // Cleanup
  extWs.close();
  await client.close();
  await mcpServer.close();
  await secondaryBridge.close();
  await primaryBridge.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
