import crypto from "node:crypto";
import http from "node:http";
import { URL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { BRIDGE_HOST, getBridgePort, getOrCreateToken, getProjectRoot } from "./config.js";
import { ActionStep, saveMacro } from "./macros.js";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export interface BridgeStatus {
  ok: boolean;
  port: number;
  extensionConnected: boolean;
  extensionInfo: Record<string, unknown> | null;
}

function isAllowedExtensionOrigin(origin: string | undefined): boolean {
  if (origin && origin.startsWith("chrome-extension://")) {
    return true;
  }
  if (process.env.FBM_ALLOW_TEST_ORIGIN === "1") {
    return !origin || origin.startsWith("http://127.0.0.1");
  }
  return false;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class BridgeServer {
  private httpServer: http.Server;
  private wss: WebSocketServer;
  private extensionWs: WebSocket | null = null;
  private extensionInfo: Record<string, unknown> | null = null;
  private pending = new Map<string, PendingRequest>();
  private readonly port: number;
  private readonly token: string;

  constructor(port = getBridgePort(), token = getOrCreateToken()) {
    this.port = port;
    this.token = token;

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.wss = new WebSocketServer({ noServer: true, maxPayload: 25 * 1024 * 1024 });

    this.httpServer.on("upgrade", (req, socket, head) => {
      try {
        const origin = req.headers.origin;
        if (!isAllowedExtensionOrigin(origin)) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        const parsedUrl = new URL(req.url || "/", `http://${BRIDGE_HOST}:${this.port}`);
        if (parsedUrl.pathname !== "/ws") {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        const providedToken = parsedUrl.searchParams.get("token") || "";
        if (!safeEqual(providedToken, this.token)) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }

        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.onExtensionConnected(ws);
        });
      } catch {
        socket.destroy();
      }
    });
  }

  private onExtensionConnected(ws: WebSocket): void {
    if (this.extensionWs && this.extensionWs.readyState === WebSocket.OPEN) {
      try {
        this.extensionWs.close(1000, "Replaced by newer connection");
      } catch {
        // ignore
      }
    }
    this.extensionWs = ws;

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === "hello") {
          this.extensionInfo = (msg.info as Record<string, unknown>) || {};
          ws.send(JSON.stringify({ type: "hello_ack", ts: Date.now() }));
          return;
        }
        if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
          return;
        }
        if (msg.type === "save_recorded_macro") {
          try {
            const payload = msg.macro as {
              name: string;
              description?: string;
              startUrl?: string;
              steps: ActionStep[];
            };
            const saved = saveMacro(payload);
            ws.send(
              JSON.stringify({
                type: "save_recorded_macro_ack",
                reqId: msg.reqId,
                ok: true,
                macro: saved,
              })
            );
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: "save_recorded_macro_ack",
                reqId: msg.reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              })
            );
          }
          return;
        }
        const id = typeof msg.id === "string" ? msg.id : "";
        if (!id) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);

        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(typeof msg.error === "string" ? msg.error : "Extension command failed"));
        }
      } catch {
        // ignore malformed message
      }
    });

    ws.on("close", () => {
      if (this.extensionWs === ws) {
        this.extensionWs = null;
        this.extensionInfo = null;
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error("Chrome extension disconnected during command execution."));
          this.pending.delete(id);
        }
      }
    });
  }

  public getStatus(): BridgeStatus {
    return {
      ok: true,
      port: this.port,
      extensionConnected: Boolean(this.extensionWs && this.extensionWs.readyState === WebSocket.OPEN),
      extensionInfo: this.extensionInfo,
    };
  }

  public async callExtension<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30000
  ): Promise<T> {
    if (!this.extensionWs || this.extensionWs.readyState !== WebSocket.OPEN) {
      throw new Error(
        `Chrome Extension is not connected to Fast Browser MCP. Make sure Google Chrome is open, the unpacked extension in '${getProjectRoot()}/extension' is loaded and enabled, and AI control is not paused.`
      );
    }

    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Browser command '${method}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.extensionWs!.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  private checkHttpAuth(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization || "";
    const prefix = "Bearer ";
    if (!auth.startsWith(prefix)) return false;
    return safeEqual(auth.slice(prefix.length).trim(), this.token);
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader("Content-Type", "application/json");
    if (isAllowedExtensionOrigin(req.headers.origin) && req.headers.origin) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    }
    if (req.method === "GET" && req.url === "/health") {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (!this.checkHttpAuth(req)) {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }

    if (req.method === "GET" && req.url === "/status") {
      res.statusCode = 200;
      res.end(JSON.stringify(this.getStatus()));
      return;
    }

    if (req.method === "POST" && req.url === "/rpc") {
      try {
        const MAX_BODY_BYTES = 10 * 1024 * 1024;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_BODY_BYTES) {
            res.statusCode = 413;
            res.end(JSON.stringify({ ok: false, error: "Request body too large" }));
            return;
          }
          chunks.push(buf);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          method: string;
          params?: Record<string, unknown>;
          timeoutMs?: number;
        };
        const result = await this.callExtension(body.method, body.params || {}, body.timeoutMs || 30000);
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  }

  public async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.off("error", onError);
        resolve();
      };
      this.httpServer.once("error", onError);
      this.httpServer.once("listening", onListening);
      this.httpServer.listen(this.port, BRIDGE_HOST);
    });
  }

  public async stop(): Promise<void> {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Bridge server shutting down"));
    }
    this.pending.clear();
    if (this.extensionWs) {
      try {
        this.extensionWs.close();
      } catch {
        // ignore
      }
      this.extensionWs = null;
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }
}

export class BridgeController {
  private hostedBridge: BridgeServer | null = null;
  private readonly port: number;
  private readonly token: string;

  constructor(port = getBridgePort(), token = getOrCreateToken()) {
    this.port = port;
    this.token = token;
  }

  public async ensureStarted(): Promise<"hosted" | "relayed"> {
    if (this.hostedBridge) return "hosted";

    const alive = await this.pingRemoteStatus();
    if (alive) {
      return "relayed";
    }

    const candidate = new BridgeServer(this.port, this.token);
    try {
      await candidate.start();
      this.hostedBridge = candidate;
      return "hosted";
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE") {
        return "relayed";
      }
      throw err;
    }
  }

  private async pingRemoteStatus(): Promise<BridgeStatus | null> {
    try {
      const resp = await fetch(`http://${BRIDGE_HOST}:${this.port}/status`, {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(1200),
      });
      if (!resp.ok) return null;
      return (await resp.json()) as BridgeStatus;
    } catch {
      return null;
    }
  }

  public async getStatus(): Promise<BridgeStatus> {
    await this.ensureStarted();
    if (this.hostedBridge) {
      return this.hostedBridge.getStatus();
    }
    const status = await this.pingRemoteStatus();
    if (!status) {
      throw new Error(`Could not reach Fast Browser MCP bridge on ${BRIDGE_HOST}:${this.port}`);
    }
    return status;
  }

  public async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30000
  ): Promise<T> {
    await this.ensureStarted();
    if (this.hostedBridge) {
      return this.hostedBridge.callExtension<T>(method, params, timeoutMs);
    }

    const resp = await fetch(`http://${BRIDGE_HOST}:${this.port}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ method, params, timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 2000),
    });

    if (!resp.ok) {
      throw new Error(`Bridge RPC HTTP ${resp.status}`);
    }
    const payload = (await resp.json()) as { ok: boolean; result?: T; error?: string };
    if (!payload.ok) {
      throw new Error(payload.error || "Unknown bridge RPC error");
    }
    return payload.result as T;
  }

  public async close(): Promise<void> {
    if (this.hostedBridge) {
      await this.hostedBridge.stop();
      this.hostedBridge = null;
    }
  }
}
