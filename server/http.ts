// Generated from expo-hermes; edit the private source, not this mirror.
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

import { Pool } from "pg";

import { startNodeSseSession } from "@/lib/relay-sse";
import { getSharedRelaySubscriber } from "@/lib/relay-subscriber";

config({ override: true });

// Last-resort backstop: log and keep running instead of a hard crash. Every
// known error source above (Redis, pg, this HTTP server) already has its own
// handler — this only catches something none of them anticipated, so this
// process doesn't crash-loop and drop every open SSE connection over it.
process.on("uncaughtException", (err) => console.error("[relay-http] uncaught exception:", err));
process.on("unhandledRejection", (err) => console.error("[relay-http] unhandled rejection:", err));

// expo-server's ESM build has extensionless internal imports Node.js ESM rejects.
// Force CJS load to use the require() condition which resolves them correctly.
const require = createRequire(import.meta.url);
const { createRequestHandler } = require("expo-server/adapter/http");

const __dirname = dirname(fileURLToPath(import.meta.url));
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
const REDIS_URL = requiredEnv("REDIS_URL");
const pool = new Pool({ connectionString: requiredEnv("DATABASE_URL") });
// See lib/db.ts — an unhandled pg.Pool "error" event is fatal to the process.
pool.on("error", (err) => console.error("[relay-http] pg pool error:", err));

const handler = createRequestHandler({
  build: join(__dirname, "../dist/server"),
});

async function authorizeApiKey(req: IncomingMessage, profile_id: string): Promise<boolean> {
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("Bearer hb_")) return false;
  const key = auth.slice("Bearer ".length);
  const { rows } = await pool.query("SELECT 1 FROM api_keys WHERE key = $1 AND profile_id = $2", [
    key,
    profile_id,
  ]);
  return rows.length > 0;
}

// expo-server/adapter/http buffers the full response body before sending headers,
// so SSE streams (which never close) produce zero bytes through nginx.
// Handle SSE paths directly in Node.js to stream immediately.
async function handleSSE(req: IncomingMessage, res: ServerResponse) {
  const m = req.url?.match(/^\/api\/relay\/stream\/([^/?]+)/);
  if (!m) {
    res.writeHead(400);
    res.end();
    return;
  }
  const profile_id = m[1];

  const authed = await authorizeApiKey(req, profile_id);
  if (!authed) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  // Disable Nagle's algorithm so small SSE chunks flush immediately over the network.
  req.socket?.setNoDelay(true);

  const subscriber = getSharedRelaySubscriber(REDIS_URL);
  const session = await startNodeSseSession({
    res,
    subscriber,
    channel: `hermes:${profile_id}:out`,
    isAborted: () => Boolean(req.destroyed || req.aborted),
  });
  const onClose = () => {
    void session.close();
  };
  req.once("close", onClose);
  req.once("aborted", onClose);
  if (req.destroyed || req.aborted) void session.close();
}

const port = Number(process.env.PORT ?? 3000);

const httpServer = createServer((req, res) => {
  if (req.url?.startsWith("/api/relay/stream/")) {
    handleSSE(req, res).catch((err) => {
      console.error("[relay-http] SSE error:", err);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
    });
    return;
  }
  handler(req, res, () => {});
});
httpServer.on("error", (err) => console.error("[relay-http] server error:", err));
httpServer.listen(port, () => {
  console.log(`[relay-http] listening on port ${port}`);
});
