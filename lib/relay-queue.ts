// Generated from expo-hermes; edit the private source, not this mirror.
/** Durable relay message queues (#41). */
// ADR-0008: durable relay queues — one owner for allocation, eviction, floor and gap detection

import type { PoolClient } from "pg";

/**
 * Count-cap on the durable gateway->phone buffer — bounds worst-case growth for
 * a profile whose phone never comes back, independent of the age-based prune in
 * server/push.ts (a burst inside the 7-day window would otherwise grow
 * unbounded). Generous: normal chat volume never approaches this.
 */
export const QUEUE_CAP_PER_PROFILE = 1000;

/**
 * Count-cap on the durable phone->gateway buffer. Matches the gateway->phone
 * cap so a disconnected Laptop cannot accumulate inbound rows indefinitely
 * between the hourly age prunes.
 */
export const INBOUND_QUEUE_CAP_PER_PROFILE = 1000;

/** Bound on a single catch-up/replay page — callers re-request with the advanced cursor. */
export const PAGE_LIMIT = 500;

/** The two durable queues, with their per-table advisory-lock namespaces. */
// ADR-0008: lock keys are stable across rolling deploys; the INSERT fails if replicas disagree.
export type QueueName = "messages" | "inbound_messages";

const LOCK_KEY: Record<QueueName, (profileId: string) => string> = {
  messages: (profileId) => profileId,
  inbound_messages: (profileId) => `${profileId}:in`,
};

export type AllocateResult = {
  seq: number;
  /** False when this msg_id was already queued — a retried, idempotent call. */
  isNew: boolean;
};

/**
 * Allocate the next per-profile `seq` and insert the sealed frame, or return
 * the existing row's seq if this `msg_id` is already queued.
 *
 * Must run inside a transaction on `client`: the advisory lock is
 * transaction-scoped, and it is what serializes allocation across relay-http's
 * replicas without a separate counter table. Callers own BEGIN/COMMIT so the
 * insert and any follow-up (eviction, floor) commit together.
 */
export async function allocateAndInsert(
  client: PoolClient,
  opts: { queue: QueueName; profileId: string; msgId: string; sealedFrame: string }
): Promise<AllocateResult> {
  const { queue, profileId, msgId, sealedFrame } = opts;

  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [LOCK_KEY[queue](profileId)]);

  const { rows: existing } = await client.query<{ seq: string }>(
    `SELECT seq FROM ${queue} WHERE profile_id = $1 AND msg_id = $2`,
    [profileId, msgId]
  );
  if (existing[0]) {
    return { seq: Number(existing[0].seq), isNew: false };
  }

  const { rows: next } = await client.query<{ next: string }>(
    queue === "messages"
      ? `SELECT GREATEST(COALESCE(MAX(seq), 0),
          COALESCE((SELECT messages_floor_seq FROM profiles WHERE id = $1), 0)) + 1 AS next
         FROM messages WHERE profile_id = $1`
      : `SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM ${queue} WHERE profile_id = $1`,
    [profileId]
  );
  const seq = Number(next[0]?.next);
  await client.query(
    `INSERT INTO ${queue} (profile_id, seq, msg_id, sealed_frame) VALUES ($1, $2, $3, $4)`,
    [profileId, seq, msgId, sealedFrame]
  );
  return { seq, isNew: true };
}

/**
 * Raise a profile's eviction floor. `messages_floor_seq` is the highest
 * `messages.seq` ever dropped for the profile, so a caller whose cursor has
 * fallen behind it can be told it missed rows that no longer exist. GREATEST
 * keeps it monotonic against a concurrent writer.
 *
 * Gateway->phone only: the phone is the only side with a chat UI to render a
 * gap notice in. `inbound_messages` surfaces its discontinuities as a gateway
 * log warning instead (see adapter.py's `_read_frame`).
 */
export async function raiseFloor(
  client: Pick<PoolClient, "query">,
  profileId: string,
  seq: number
): Promise<void> {
  await client.query(
    "UPDATE profiles SET messages_floor_seq = GREATEST(messages_floor_seq, $1) WHERE id = $2",
    [seq, profileId]
  );
}

export type FloorUpdate = { profileId: string; seq: number };

/**
 * Raise many profiles' eviction floors in one batched SQL statement. Duplicate
 * profile ids are collapsed to the highest seq before updating.
 */
export async function raiseFloors(
  client: Pick<PoolClient, "query">,
  updates: readonly FloorUpdate[]
): Promise<void> {
  if (updates.length === 0) return;
  const floorByProfile = new Map<string, number>();
  for (const update of updates) {
    const current = floorByProfile.get(update.profileId) ?? 0;
    floorByProfile.set(update.profileId, Math.max(current, update.seq));
  }
  const profileIds = [...floorByProfile.keys()];
  const seqs = [...floorByProfile.values()];
  await client.query(
    `UPDATE profiles AS p
     SET messages_floor_seq = GREATEST(p.messages_floor_seq, u.seq)
     FROM unnest($1::text[], $2::bigint[]) AS u(profile_id, seq)
     WHERE p.id = u.profile_id`,
    [profileIds, seqs]
  );
}

/**
 * Drop the oldest gateway->phone rows beyond `cap` and raise the floor to the
 * highest seq evicted. Same transaction as the insert that triggered it, so
 * there is no window where a concurrent /pending read sees rows gone with a
 * stale floor.
 */
export async function evictBeyondCap(
  client: PoolClient,
  profileId: string,
  cap: number = QUEUE_CAP_PER_PROFILE
): Promise<void> {
  const { rows: evicted } = await client.query<{ seq: string }>(
    `DELETE FROM messages
     WHERE profile_id = $1 AND seq <= (
       SELECT seq FROM messages WHERE profile_id = $1
       ORDER BY seq DESC OFFSET $2 LIMIT 1
     )
     RETURNING seq`,
    [profileId, cap]
  );
  if (evicted.length === 0) return;
  await raiseFloor(client, profileId, Math.max(...evicted.map((r) => Number(r.seq))));
}

/**
 * Drop the oldest phone->gateway rows beyond `cap`. The inbound direction has
 * no client-rendered gap notice, so this only bounds retained rows and returns
 * the number deleted. Runs in the same transaction as the insert that
 * triggered it.
 */
export async function evictInboundBeyondCap(
  client: Pick<PoolClient, "query">,
  profileId: string,
  cap: number = INBOUND_QUEUE_CAP_PER_PROFILE
): Promise<number> {
  const result = await client.query(
    `DELETE FROM inbound_messages
     WHERE profile_id = $1 AND seq <= (
       SELECT seq FROM inbound_messages WHERE profile_id = $1
       ORDER BY seq DESC LIMIT 1 OFFSET $2
     )`,
    [profileId, cap]
  );
  return result.rowCount ?? 0;
}

/**
 * Whether a caller's `since` cursor has fallen behind the eviction floor, i.e.
 * it is missing rows that no longer exist. Lets the client render a "some
 * messages weren't delivered" notice instead of silently skipping the gap.
 *
 * `since === 0` means "first sync ever" (a freshly-paired device, or a fresh
 * install) — it must never report a gap just because some OTHER, already
 * caught-up device caused an eviction in the past. Only a device that had
 * genuinely progressed past the floor and is now behind it has really missed
 * something. adapter.py's inbound gap check mirrors this guard.
 */
export function computeGap(since: number, floor: number): boolean {
  return since > 0 && since < floor;
}
