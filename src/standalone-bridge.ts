import { BRIDGE_HOST, getBridgePort, getOrCreateToken } from "./config.js";
import { BridgeServer } from "./bridge.js";

const port = getBridgePort();
const token = getOrCreateToken();
const server = new BridgeServer(port, token);

await server.start();
console.error(`[fast-browser-mcp] Bridge listening on ws://${BRIDGE_HOST}:${port}/ws`);
console.error(`[fast-browser-mcp] Token synced to extension/bridge-config.json`);

process.on("SIGINT", async () => {
  await server.stop();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await server.stop();
  process.exit(0);
});
