#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeController } from "./bridge.js";
import { getOrCreateToken } from "./config.js";
import { registerBrowserTools } from "./tools.js";

async function main(): Promise<void> {
  getOrCreateToken();
  const bridge = new BridgeController();
  await bridge.ensureStarted();

  const server = new McpServer({
    name: "fast-browser-mcp",
    version: "1.0.0",
  });

  registerBrowserTools(server, bridge);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    await bridge.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("[fast-browser-mcp] Fatal startup error:", err);
  process.exit(1);
});
