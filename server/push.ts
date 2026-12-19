// Generated from expo-hermes; edit the private source, not this mirror.
/**
 * Push notification delivery server.
 *
 * Subscribes to hermes:*:notify pattern on Redis.
 * Each message is JSON { profile_id, title, body, data }.
 * A profile can have several paired phones (expo_push_tokens), but only the
 * most recently paired one is sent a push — one profile, one notified device.
 * Permanently dead tokens (`DeviceNotRegistered`, APNs `BadDeviceToken`) are
 * pruned from the array; other error types (rate limits, bad credentials,
 * oversized payload) are transient/config issues and are left alone.
 *
 * Run alongside relay-http: `node server/push.mjs`
 * (compiled by esbuild in the same Docker build step as http/ws)
 */

import { config } from "dotenv";
import Redis from "ioredis";
import { Pool } from "pg";

import { PushWorker } from "@/lib/push-worker";

config({ override: true });

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

// Last-resort backstop — see server/http.ts for the reasoning.
process.on("uncaughtException", (err) => console.error("[push] uncaught exception:", err));
process.on("unhandledRejection", (err) => console.error("[push] unhandled rejection:", err));

const pool = new Pool({ connectionString: requiredEnv("DATABASE_URL") });
// See lib/db.ts — an unhandled pg.Pool "error" event is fatal to the process.
pool.on("error", (err) => console.error("[push] pg pool error:", err));
const sub = new Redis(requiredEnv("REDIS_URL"));
sub.on("error", (err) => console.error("[push] redis error:", err));

const worker = new PushWorker({ db: pool });

try {
  await worker.initialize();
} catch (err) {
  console.error("[push] pending receipt load error:", err);
}
worker.start();

sub.psubscribe("hermes:*:notify", (err) => {
  if (err) {
    console.error("[push] psubscribe error:", err);
    process.exit(1);
  }
  console.log("[push] subscribed to hermes:*:notify");
});

sub.on("pmessage", (_pattern, channel, message) => {
  // channel = "hermes:<profile_id>:notify"
  const profileId = channel.split(":")[1] ?? "";
  worker
    .handleNotify(profileId, message)
    .catch((err) => console.error("[push] handleNotify error:", err));
});
