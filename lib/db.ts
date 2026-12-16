// Generated from expo-hermes; edit the private source, not this mirror.
import { config } from "dotenv";
import { Pool } from "pg";

config({ override: true });

const db = new Pool({ connectionString: process.env.DATABASE_URL });
// ADR-0008: Durable relay queues and receive transport
db.on("error", (err) => console.error("[db] pool error:", err));

export default db;
