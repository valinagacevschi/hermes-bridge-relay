// Generated from expo-hermes; edit the private source, not this mirror.
import type { Pool } from "pg";

import {
  type ExpoReceipt,
  type PendingTicket,
  RECEIPT_SWEEP_INTERVAL_MS,
  interpretReceipts,
  isDeadTokenError,
  planReceiptSweep,
} from "@/lib/push-receipts";
import { pickNotifyToken } from "@/lib/push-targeting";
import {
  PRUNE_BATCH_SIZE,
  type PruneResult,
  pruneExpiredBlobs,
  pruneExpiredInboundMessages,
  pruneExpiredMessages,
} from "@/lib/relay-maintenance";

export type PushDb = Pick<Pool, "query">;

export type PushLogger = Pick<Console, "log" | "warn" | "error">;

export type NotifyPayload = {
  profile_id: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
};

export type SendOutcome = { dead: boolean; ticketId?: string };

export type DeadToken = { profileId: string; token: string };

export type PushWorkerOptions = {
  db: PushDb;
  log?: PushLogger;
  fetch?: typeof fetch;
  fetchTimeoutMs?: number;
  tokenPruneChunkSize?: number;
  pruneBatchSize?: number;
  receiptSweepIntervalMs?: number;
  pruneIntervalMs?: number;
  now?: () => number;
};

export const PUSH_FETCH_TIMEOUT_MS = 10_000;
export const TOKEN_PRUNE_CHUNK_SIZE = 500;
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
export const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";

export class PushWorker {
  private readonly db: PushDb;
  private readonly log: PushLogger;
  private readonly fetchFn: typeof fetch;
  private readonly fetchTimeoutMs: number;
  private readonly tokenPruneChunkSize: number;
  private readonly pruneBatchSize: number;
  private readonly receiptSweepIntervalMs: number;
  private readonly pruneIntervalMs: number;
  private readonly nowFn: () => number;
  private readonly pendingReceipts = new Map<string, PendingTicket>();
  private readonly inFlight = new Set<string>();
  private timers: Array<ReturnType<typeof setInterval>> = [];

  constructor(options: PushWorkerOptions) {
    this.db = options.db;
    this.log = options.log ?? console;
    this.fetchFn = options.fetch ?? fetch;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? PUSH_FETCH_TIMEOUT_MS;
    this.tokenPruneChunkSize = options.tokenPruneChunkSize ?? TOKEN_PRUNE_CHUNK_SIZE;
    this.pruneBatchSize = options.pruneBatchSize ?? PRUNE_BATCH_SIZE;
    this.receiptSweepIntervalMs = options.receiptSweepIntervalMs ?? RECEIPT_SWEEP_INTERVAL_MS;
    this.pruneIntervalMs = options.pruneIntervalMs ?? PRUNE_INTERVAL_MS;
    this.nowFn = options.now ?? Date.now;
  }

  /**
   * Start interval maintenance with in-flight guards, plus one initial prune.
   */
  start(): void {
    this.stop();
    this.timers.push(
      setInterval(() => {
        void this.reconcileReceipts();
      }, this.receiptSweepIntervalMs)
    );
    this.timers.push(
      setInterval(() => {
        void this.prunePendingMessages();
      }, this.pruneIntervalMs)
    );
    this.timers.push(
      setInterval(() => {
        void this.pruneInboundMessages();
      }, this.pruneIntervalMs)
    );
    this.timers.push(
      setInterval(() => {
        void this.pruneStaleBlobs();
      }, this.pruneIntervalMs)
    );
    void this.prunePendingMessages();
    void this.pruneInboundMessages();
    void this.pruneStaleBlobs();
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  getPendingReceipts(): ReadonlyMap<string, PendingTicket> {
    return this.pendingReceipts;
  }

  /**
   * Load persisted pending receipts so a restart keeps cleanup work intact.
   */
  async initialize(): Promise<void> {
    const { rows } = await this.db.query<{
      ticket_id: string;
      profile_id: string;
      token: string;
      sent_at: string;
    }>("SELECT ticket_id, profile_id, token, sent_at FROM pending_push_receipts");
    this.pendingReceipts.clear();
    for (const row of rows) {
      this.pendingReceipts.set(row.ticket_id, {
        profileId: row.profile_id,
        token: row.token,
        sentAt: Number(row.sent_at),
      });
    }
  }

  /**
   * Send one Expo push with an explicit abort timeout.
   */
  async sendPush(token: string, payload: NotifyPayload): Promise<SendOutcome> {
    const message = {
      to: token,
      title: payload.title ?? "Hermes",
      body: payload.body ?? "",
      data: payload.data ?? {},
      sound: "default",
      priority: "high",
    };

    const resp = await this.fetchFn(EXPO_PUSH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Expo Push API ${resp.status}: ${text}`);
    }

    const body = (await resp.json()) as {
      data?: { status?: string; id?: string; message?: string; details?: { error?: string } };
    };
    const status = body?.data?.status;
    if (status === "error") {
      const errType = body.data?.details?.error;
      this.log.warn(`[push] error for ${payload.profile_id}: ${body.data?.message}`);
      return {
        dead: isDeadTokenError(errType, body.data?.details, body.data?.message),
      };
    }
    return { dead: false, ticketId: body?.data?.id };
  }

  /**
   * Handle a `hermes:*:notify` Redis payload.
   */
  async handleNotify(profileId: string, raw: string): Promise<void> {
    let payload: NotifyPayload;
    try {
      payload = JSON.parse(raw) as NotifyPayload;
    } catch {
      this.log.warn("[push] invalid notify message — not JSON");
      return;
    }

    if (!payload.profile_id) payload.profile_id = profileId;

    const { rows } = await this.db.query<{ expo_push_tokens: string[] }>(
      "SELECT expo_push_tokens FROM profiles WHERE id = $1",
      [payload.profile_id]
    );

    const tokens = rows[0]?.expo_push_tokens ?? [];
    if (tokens.length === 0) return;

    const token = pickNotifyToken(tokens);
    if (!token) return;
    try {
      const outcome = await this.sendPush(token, payload);
      if (outcome.dead) {
        await this.pruneToken(payload.profile_id, token);
      } else {
        if (outcome.ticketId) {
          const ticket: PendingTicket = {
            profileId: payload.profile_id,
            token,
            sentAt: this.nowFn(),
          };
          this.pendingReceipts.set(outcome.ticketId, ticket);
          try {
            await this.db.query(
              `INSERT INTO pending_push_receipts (ticket_id, profile_id, token, sent_at)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (ticket_id) DO NOTHING`,
              [outcome.ticketId, ticket.profileId, ticket.token, ticket.sentAt]
            );
          } catch (err) {
            this.log.error("[push] failed to persist pending receipt:", err);
          }
        }
        this.log.log(`[push] accepted for ${payload.profile_id}: "${payload.title}"`);
      }
    } catch (err) {
      this.log.error("[push] send error:", err);
    }
  }

  private async pruneToken(profileId: string, token: string): Promise<void> {
    await this.pruneDeadTokens([{ profileId, token }]);
    this.log.log(`[push] pruned dead token for ${profileId}`);
  }

  /**
   * Reconcile pending receipt tickets, guarded against overlapping runs.
   * Returns false when a previous sweep is still in flight.
   */
  async reconcileReceipts(): Promise<boolean> {
    if (this.inFlight.has("receipts")) {
      this.log.warn("[push] receipt sweep already running — skipping");
      return false;
    }
    this.inFlight.add("receipts");
    try {
      await this.runReceiptSweep();
      return true;
    } catch (err) {
      this.log.error("[push] receipt reconciliation error:", err);
      return true;
    } finally {
      this.inFlight.delete("receipts");
    }
  }

  private async forgetPendingReceipts(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    for (const id of ids) this.pendingReceipts.delete(id);
    try {
      await this.db.query("DELETE FROM pending_push_receipts WHERE ticket_id = ANY($1::text[])", [
        ids,
      ]);
    } catch (err) {
      this.log.error("[push] failed to remove pending receipts:", err);
    }
  }

  private async runReceiptSweep(): Promise<void> {
    const { query, abandon } = planReceiptSweep(this.pendingReceipts, this.nowFn());
    await this.forgetPendingReceipts(abandon);
    if (abandon.length > 0) {
      this.log.warn(`[push] gave up waiting for ${abandon.length} receipt(s)`);
    }
    if (query.length === 0) return;

    const resp = await this.fetchFn(EXPO_RECEIPTS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ids: query }),
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    });
    if (!resp.ok) {
      this.log.warn(`[push] getReceipts ${resp.status} — retrying next sweep`);
      return;
    }
    const body = (await resp.json()) as { data?: Record<string, ExpoReceipt> };
    const verdicts = interpretReceipts(body?.data, query, this.pendingReceipts);

    for (const failed of verdicts.failed) {
      this.log.warn(
        `[push] receipt error for ${failed.profileId}: ${failed.error} ${failed.message ?? ""}`
      );
    }
    await this.forgetPendingReceipts([
      ...verdicts.delivered,
      ...verdicts.failed.map((failed) => failed.ticketId),
    ]);
    if (verdicts.dead.length > 0) {
      for (const dead of verdicts.dead) {
        this.log.warn(`[push] ${dead.error} for ${dead.profileId} — pruning token`);
      }
      await this.pruneDeadTokens(
        verdicts.dead.map((dead) => ({ profileId: dead.profileId, token: dead.token }))
      );
      await this.forgetPendingReceipts(verdicts.dead.map((dead) => dead.ticketId));
    }
    if (verdicts.delivered.length > 0) {
      this.log.log(`[push] ${verdicts.delivered.length} receipt(s) confirmed delivered`);
    }
  }

  private async guardedPrune(
    key: string,
    run: () => Promise<PruneResult>
  ): Promise<PruneResult | null> {
    if (this.inFlight.has(key)) {
      this.log.warn(`[push] ${key} already running — skipping`);
      return null;
    }
    this.inFlight.add(key);
    try {
      return await run();
    } catch (err) {
      this.log.error(`[push] ${key} error:`, err);
      return null;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * Prune expired durable messages in bounded batches, guarded against overlap.
   */
  async prunePendingMessages(): Promise<PruneResult | null> {
    return this.guardedPrune("prune-messages", async () => {
      const result = await pruneExpiredMessages(this.db, this.pruneBatchSize);
      if (result.deleted > 0) {
        this.log.log(`[push] pruned ${result.deleted} stale pending message(s)`);
      }
      return result;
    });
  }

  /**
   * Prune expired inbound durable messages in bounded batches, guarded against overlap.
   */
  async pruneInboundMessages(): Promise<PruneResult | null> {
    return this.guardedPrune("prune-inbound", async () => {
      const result = await pruneExpiredInboundMessages(this.db, this.pruneBatchSize);
      if (result.deleted > 0) {
        this.log.log(`[push] pruned ${result.deleted} stale inbound message(s)`);
      }
      return result;
    });
  }

  /**
   * Prune expired sealed blobs in bounded batches, guarded against overlap.
   */
  async pruneStaleBlobs(): Promise<PruneResult | null> {
    return this.guardedPrune("prune-blobs", async () => {
      const result = await pruneExpiredBlobs(this.db, this.pruneBatchSize);
      if (result.deleted > 0) {
        this.log.log(`[push] pruned ${result.deleted} stale blob(s)`);
      }
      return result;
    });
  }

  /**
   * Remove permanently dead Expo push tokens in chunked batched SQL updates.
   */
  async pruneDeadTokens(entries: readonly DeadToken[]): Promise<number> {
    if (entries.length === 0) return 0;
    const deduped = new Map<string, DeadToken>();
    for (const entry of entries) {
      deduped.set(`${entry.profileId}\u0000${entry.token}`, entry);
    }
    const unique = [...deduped.values()];
    let removed = 0;
    for (let offset = 0; offset < unique.length; offset += this.tokenPruneChunkSize) {
      const chunk = unique.slice(offset, offset + this.tokenPruneChunkSize);
      const { rows } = await this.db.query<{ removed: number }>(
        `WITH dead AS (
           SELECT profile_id, token
           FROM unnest($1::text[], $2::text[]) AS d(profile_id, token)
         ),
         removed AS (
           SELECT count(*)::int AS removed
           FROM profiles p
           JOIN dead d ON d.profile_id = p.id
           WHERE d.token = ANY(p.expo_push_tokens)
         ),
         updated AS (
           UPDATE profiles p
           SET expo_push_tokens = ARRAY(
             SELECT t.token
             FROM unnest(p.expo_push_tokens) AS t(token)
             WHERE NOT EXISTS (
               SELECT 1 FROM dead d
               WHERE d.profile_id = p.id AND d.token = t.token
             )
           )
           WHERE p.id IN (SELECT DISTINCT profile_id FROM dead)
         )
         SELECT r.removed FROM removed AS r`,
        [chunk.map((entry) => entry.profileId), chunk.map((entry) => entry.token)]
      );
      removed += Number(rows[0]?.removed ?? 0);
    }
    return removed;
  }
}
