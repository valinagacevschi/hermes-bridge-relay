// Generated from expo-hermes; edit the private source, not this mirror.
import type { SharedRedisSubscriber } from "./relay-subscriber";

export const WS_MAX_BUFFERED_AMOUNT = 1_048_576;
export const WS_MAX_LIVE_BUFFER = 500;

export type LiveSocket = {
  readonly readyState?: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
};

export type RelaySocketFanoutOptions = {
  ws: LiveSocket;
  startDraining?: boolean;
  maxBufferedAmount?: number;
  maxLiveBuffer?: number;
};

/**
 * Per-socket live delivery with replay buffering and backpressure. Live frames
 * are buffered while durable backlog is loading, then flushed in order after
 * the backlog. Sends over the bufferedAmount threshold or past the bounded
 * live buffer are dropped and counted; durable catch-up recovers them.
 */
export class RelaySocketFanout {
  private readonly ws: LiveSocket;
  private readonly maxBufferedAmount: number;
  private readonly maxLiveBuffer: number;
  private draining: boolean;
  private closed = false;
  private liveBuffer: string[] = [];
  private release: (() => Promise<void>) | null = null;
  private dropped = 0;

  constructor(options: RelaySocketFanoutOptions) {
    this.ws = options.ws;
    this.draining = options.startDraining ?? false;
    this.maxBufferedAmount = options.maxBufferedAmount ?? WS_MAX_BUFFERED_AMOUNT;
    this.maxLiveBuffer = options.maxLiveBuffer ?? WS_MAX_LIVE_BUFFER;
  }

  get bufferedCount(): number {
    return this.liveBuffer.length;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  async subscribe(subscriber: SharedRedisSubscriber, channel: string): Promise<void> {
    if (this.closed) return;
    const release = await subscriber.subscribe(channel, (_channel, message) => {
      this.receive(message);
    });
    if (this.closed) {
      await release();
      return;
    }
    this.release = release;
  }

  receive(message: string): void {
    if (this.closed) return;
    if (this.draining) {
      if (this.liveBuffer.length >= this.maxLiveBuffer) {
        this.dropped += 1;
        return;
      }
      this.liveBuffer.push(message);
      return;
    }
    this.send(message);
  }

  send(message: string): boolean {
    if (this.closed) return false;
    if (this.ws.readyState !== undefined && this.ws.readyState !== 1) return false;
    if ((this.ws.bufferedAmount ?? 0) > this.maxBufferedAmount) {
      this.dropped += 1;
      return false;
    }
    try {
      this.ws.send(message);
      return true;
    } catch {
      return false;
    }
  }

  finishDrain(filter?: (message: string) => boolean): void {
    if (this.closed) return;
    this.draining = false;
    const buffered = this.liveBuffer.splice(0);
    for (const message of buffered) {
      if (filter && !filter(message)) {
        this.dropped += 1;
        continue;
      }
      this.send(message);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.liveBuffer.length = 0;
    const release = this.release;
    this.release = null;
    if (release) await release();
  }
}

export type GatewayBacklogRow = {
  seq: number;
  frame: string;
};

export type GatewayReplayOptions = {
  subscriber: SharedRedisSubscriber;
  channel: string;
  fanout: RelaySocketFanout;
  onSubscribed?: () => void;
  loadBacklog: () => Promise<GatewayBacklogRow[]>;
  format: (row: GatewayBacklogRow) => string;
  backlogDoneMessage: string;
  onBacklogError?: (error: unknown) => void;
};

/**
 * Gateway reconnect replay: awaits subscription activation, buffers live
 * messages while the durable backlog loads, sends backlog in order, flushes
 * live messages deduplicated against the backlog seq, then sends the marker.
 */
export async function replayGatewayBacklog(options: GatewayReplayOptions): Promise<void> {
  const {
    subscriber,
    channel,
    fanout,
    onSubscribed,
    loadBacklog,
    format,
    backlogDoneMessage,
    onBacklogError,
  } = options;
  await fanout.subscribe(subscriber, channel);
  onSubscribed?.();

  let rows: GatewayBacklogRow[] = [];
  try {
    rows = await loadBacklog();
  } catch (error) {
    onBacklogError?.(error);
  }

  let lastSeq = 0;
  for (const row of rows) {
    if (row.seq > lastSeq) lastSeq = row.seq;
    fanout.send(format(row));
  }
  fanout.finishDrain(backlogDeduper(lastSeq));
  fanout.send(backlogDoneMessage);
}

/**
 * Drops live gateway frames whose seq is already present in the replay
 * backlog, so a message visible to both paths is delivered once.
 */
export function backlogDeduper(lastBacklogSeq: number): (message: string) => boolean {
  if (lastBacklogSeq <= 0) return () => true;
  return (message: string) => {
    try {
      const parsed = JSON.parse(message) as { seq?: unknown };
      if (typeof parsed.seq === "number" && parsed.seq <= lastBacklogSeq) return false;
    } catch {
      return true;
    }
    return true;
  };
}
