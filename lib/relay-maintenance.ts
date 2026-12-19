// Generated from expo-hermes; edit the private source, not this mirror.
import type { Pool } from "pg";

import { raiseFloors } from "@/lib/relay-queue";

export type MaintenanceDb = Pick<Pool, "query">;

export type PruneResult = { deleted: number; batches: number };

export const PRUNE_BATCH_SIZE = 5000;

async function pruneInBatches(
  batchSize: number,
  deleteBatch: (limit: number) => Promise<number>
): Promise<PruneResult> {
  let deleted = 0;
  let batches = 0;
  while (true) {
    const count = await deleteBatch(batchSize);
    if (count === 0) break;
    deleted += count;
    batches += 1;
    if (count < batchSize) break;
  }
  return { deleted, batches };
}

/**
 * Delete expired gateway->phone messages in bounded batches and raise each
 * affected profile's eviction floor with batched SQL.
 */
export async function pruneExpiredMessages(
  db: MaintenanceDb,
  batchSize: number = PRUNE_BATCH_SIZE
): Promise<PruneResult> {
  return pruneInBatches(batchSize, async (limit) => {
    const { rows } = await db.query<{ profile_id: string; seq: string }>(
      `DELETE FROM messages
       WHERE (profile_id, seq) IN (
         SELECT profile_id, seq FROM messages
         WHERE created_at < now() - interval '7 days'
         ORDER BY created_at
         LIMIT $1
       )
       RETURNING profile_id, seq`,
      [limit]
    );
    if (rows.length > 0) {
      await raiseFloors(
        db,
        rows.map((row) => ({ profileId: row.profile_id, seq: Number(row.seq) }))
      );
    }
    return rows.length;
  });
}

/**
 * Delete expired phone->gateway inbound messages in bounded batches.
 */
export async function pruneExpiredInboundMessages(
  db: MaintenanceDb,
  batchSize: number = PRUNE_BATCH_SIZE
): Promise<PruneResult> {
  return pruneInBatches(batchSize, async (limit) => {
    const { rowCount } = await db.query(
      `DELETE FROM inbound_messages
       WHERE (profile_id, seq) IN (
         SELECT profile_id, seq FROM inbound_messages
         WHERE created_at < now() - interval '7 days'
         ORDER BY created_at
         LIMIT $1
       )`,
      [limit]
    );
    return rowCount ?? 0;
  });
}

/**
 * Delete expired sealed attachments in bounded batches.
 */
export async function pruneExpiredBlobs(
  db: MaintenanceDb,
  batchSize: number = PRUNE_BATCH_SIZE
): Promise<PruneResult> {
  return pruneInBatches(batchSize, async (limit) => {
    const { rowCount } = await db.query(
      `DELETE FROM blobs
       WHERE blob_id IN (
         SELECT blob_id FROM blobs
         WHERE created_at < now() - interval '7 days'
         ORDER BY created_at
         LIMIT $1
       )`,
      [limit]
    );
    return rowCount ?? 0;
  });
}
