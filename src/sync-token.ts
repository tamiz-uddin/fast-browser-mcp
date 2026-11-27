import { getBridgePort, getOrCreateToken, syncExtensionBridgeConfig } from "./config.js";

const token = getOrCreateToken();
const port = getBridgePort();
syncExtensionBridgeConfig(token, port);
console.log(`Synced bridge token to extension/bridge-config.json (port ${port})`);
