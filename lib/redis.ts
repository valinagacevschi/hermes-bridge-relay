// Generated from expo-hermes; edit the private source, not this mirror.
import { config } from "dotenv";
import Redis from "ioredis";

config({ override: true });

if (!process.env.REDIS_URL) {
  throw new Error("REDIS_URL not set");
}

const redis = new Redis(process.env.REDIS_URL);
// ADR-0008: Durable relay queues and receive transport
redis.on("error", (err) => console.error("[redis] error:", err));

export default redis;
