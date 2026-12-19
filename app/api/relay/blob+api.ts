// Generated from expo-hermes; edit the private source, not this mirror.
import { randomUUID } from "node:crypto";

import { config } from "dotenv";
import type { PoolClient } from "pg";

import { requireApiKey } from "@/lib/auth";
import db from "@/lib/db";
import { BLOB_QUOTA_BYTES_PER_PROFILE, MAX_BLOB_BYTES, readBoundedBody } from "@/lib/relay-ingress";

config({ override: true });

/**
 * Serialize quota accounting per laptop so concurrent uploads cannot both
 * pass the check and overshoot the quota.
 */
async function lockBlobQuota(client: PoolClient, profileId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${profileId}:blob`]);
}

/**
 * Sealed-blob store (PRD_Features.md §2.3). Attachments (images/files/audio)
 * are stored here separately from the `messages` table so large binary
 * content never bloats the Redis-pubsub-backed durable-message row. The body
 * is the caller's already-sealed blob (lib/crypto.ts sealBlob / crypto.py
 * seal_blob) — the relay only ever stores/returns opaque ciphertext.
 *
 * Request: POST ?profile_id=<id>&mime=<mime>, Authorization: Bearer hb_...,
 * body = raw sealed bytes (application/octet-stream).
 * Response: { blob_id }
 */
export async function POST(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const profile_id = url.searchParams.get("profile_id");
  const mime = url.searchParams.get("mime");
  if (!profile_id || !mime) {
    return Response.json({ error: "profile_id and mime required" }, { status: 400 });
  }

  const authErr = await requireApiKey(request, profile_id);
  if (authErr) return authErr;

  const bounded = await readBoundedBody(request, MAX_BLOB_BYTES);
  if (!bounded.ok) {
    return Response.json({ error: "blob_too_large", max_bytes: MAX_BLOB_BYTES }, { status: 413 });
  }
  const buf = Buffer.from(bounded.bytes);
  if (buf.length === 0) {
    return Response.json({ error: "empty_body" }, { status: 400 });
  }

  const blob_id = `blob_${randomUUID().replace(/-/g, "")}`;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await lockBlobQuota(client, profile_id);
    const { rows } = await client.query<{ used: string }>(
      "SELECT COALESCE(SUM(bytes), 0) AS used FROM blobs WHERE profile_id = $1",
      [profile_id]
    );
    const used = Number(rows[0]?.used ?? 0);
    if (used + buf.length > BLOB_QUOTA_BYTES_PER_PROFILE) {
      await client.query("ROLLBACK");
      return Response.json(
        {
          error: "blob_quota_exceeded",
          quota_bytes: BLOB_QUOTA_BYTES_PER_PROFILE,
          used_bytes: used,
        },
        { status: 413 }
      );
    }
    await client.query(
      "INSERT INTO blobs (blob_id, profile_id, mime, sealed_blob, bytes) VALUES ($1, $2, $3, $4, $5)",
      [blob_id, profile_id, mime, buf, buf.length]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return Response.json({ blob_id });
}
