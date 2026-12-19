// Generated from expo-hermes; edit the private source, not this mirror.
import type { SharedRedisSubscriber } from "./relay-subscriber";

export const SSE_HEARTBEAT_INTERVAL_MS = 15_000;
export const SSE_MAX_BUFFERED_BYTES = 1_048_576;
export const SSE_MAX_QUEUED_FRAMES = 500;

type RelaySubscriberLike = Pick<SharedRedisSubscriber, "subscribe">;

export type NodeSseResponse = {
  writeHead(status: number, headers: Record<string, string>): unknown;
  flushHeaders?(): void;
  write(chunk: string): boolean;
  once(event: "close" | "drain", listener: () => void): unknown;
  removeListener(event: "close" | "drain", listener: () => void): unknown;
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
};

export type NodeSseSessionOptions = {
  res: NodeSseResponse;
  subscriber: RelaySubscriberLike;
  channel: string;
  heartbeatMs?: number;
  maxBufferedBytes?: number;
  maxQueuedFrames?: number;
  isAborted?: () => boolean;
};

export type NodeSseSession = {
  close(): Promise<void>;
  readonly queuedFrames: number;
  readonly droppedFrames: number;
};

/**
 * Node SSE session: awaits Redis subscription activation before headers, then
 * streams frames with a bounded queue while `write` reports backpressure.
 */
export async function startNodeSseSession(options: NodeSseSessionOptions): Promise<NodeSseSession> {
  const {
    res,
    subscriber,
    channel,
    heartbeatMs = SSE_HEARTBEAT_INTERVAL_MS,
    maxBufferedBytes = SSE_MAX_BUFFERED_BYTES,
    maxQueuedFrames = SSE_MAX_QUEUED_FRAMES,
  } = options;
  const queue: string[] = [];
  let queuedBytes = 0;
  let dropped = 0;
  let blocked = false;
  let started = false;
  let closed = false;
  let release: (() => Promise<void>) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let closing: Promise<void> | null = null;

  const isAborted = (): boolean =>
    closed ||
    Boolean(options.isAborted?.()) ||
    Boolean(res.destroyed) ||
    Boolean(res.writableEnded);

  const close = (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    res.removeListener("drain", onDrain);
    res.removeListener("close", onResClose);
    queue.length = 0;
    queuedBytes = 0;
    closing = (async () => {
      const current = release;
      release = null;
      if (!current) return;
      try {
        await current();
      } catch {
        return;
      }
    })();
    return closing;
  };

  function onResClose(): void {
    void close();
  }

  function onDrain(): void {
    if (closed) return;
    blocked = false;
    pump();
  }

  function writeDirect(frame: string): void {
    if (closed) return;
    try {
      const ok = res.write(frame);
      if (!ok) {
        blocked = true;
        res.once("drain", onDrain);
      }
    } catch {
      void close();
    }
  }

  function pump(): void {
    while (!closed && !blocked && queue.length > 0) {
      const frame = queue.shift();
      if (frame === undefined) break;
      queuedBytes -= Buffer.byteLength(frame);
      writeDirect(frame);
    }
  }

  function enqueueFrame(frame: string): void {
    if (closed) return;
    if (!started || blocked || queue.length > 0) {
      const bytes = Buffer.byteLength(frame);
      if (queue.length >= maxQueuedFrames || queuedBytes + bytes > maxBufferedBytes) {
        dropped += 1;
        return;
      }
      queue.push(frame);
      queuedBytes += bytes;
      return;
    }
    writeDirect(frame);
  }

  const session: NodeSseSession = {
    close,
    get queuedFrames() {
      return queue.length;
    },
    get droppedFrames() {
      return dropped;
    },
  };

  res.once("close", onResClose);
  const subscribed = await subscriber.subscribe(channel, (_channel, message) => {
    enqueueFrame(`data: ${message}\n\n`);
  });
  if (isAborted()) {
    closed = true;
    res.removeListener("drain", onDrain);
    res.removeListener("close", onResClose);
    try {
      await subscribed();
    } catch {
      return session;
    }
    return session;
  }

  release = subscribed;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  started = true;
  pump();
  if (heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      enqueueFrame(": ping\n\n");
    }, heartbeatMs);
  }

  return session;
}

export type RouteSseResponseOptions = {
  request: { signal: AbortSignal };
  subscriber: RelaySubscriberLike;
  channel: string;
  heartbeatMs?: number;
  maxQueuedFrames?: number;
};

/**
 * Expo route SSE response: subscribes before returning, streams frames through
 * a bounded queue, and releases the channel on abort or consumer cancel.
 */
export async function startRouteSseResponse(options: RouteSseResponseOptions): Promise<Response> {
  const {
    request,
    subscriber,
    channel,
    heartbeatMs = SSE_HEARTBEAT_INTERVAL_MS,
    maxQueuedFrames = SSE_MAX_QUEUED_FRAMES,
  } = options;
  const encoder = new TextEncoder();
  const queue: Uint8Array[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let release: (() => Promise<void>) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let aborted = false;
  let cleaned = false;
  let cleanupPromise: Promise<void> | null = null;

  const releaseSubscription = async (): Promise<void> => {
    const current = release;
    release = null;
    if (!current) return;
    try {
      await current();
    } catch {
      return;
    }
  };

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleaned = true;
    aborted = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    request.signal.removeEventListener("abort", onAbort);
    queue.length = 0;
    cleanupPromise = (async () => {
      const activeController = controller;
      controller = null;
      await releaseSubscription();
      try {
        activeController?.close();
      } catch {
        return;
      }
    })();
    return cleanupPromise;
  };

  function onAbort(): void {
    void cleanup();
  }

  function enqueue(frame: Uint8Array): void {
    if (cleaned) return;
    if (!controller) {
      if (queue.length < maxQueuedFrames) queue.push(frame);
      return;
    }
    const desired = controller.desiredSize;
    if (queue.length > 0 || (desired !== null && desired <= 0)) {
      if (queue.length < maxQueuedFrames) queue.push(frame);
      return;
    }
    try {
      controller.enqueue(frame);
    } catch {
      void cleanup();
    }
  }

  if (request.signal.aborted) {
    aborted = true;
    cleaned = true;
  } else {
    request.signal.addEventListener("abort", onAbort);
    try {
      release = await subscriber.subscribe(channel, (_channel, message) => {
        enqueue(encoder.encode(`data: ${message}\n\n`));
      });
    } catch (error) {
      request.signal.removeEventListener("abort", onAbort);
      throw error;
    }
    if (aborted || request.signal.aborted) {
      await releaseSubscription();
    }
  }

  function drainQueue(streamController: ReadableStreamDefaultController<Uint8Array>): boolean {
    while (
      queue.length > 0 &&
      (streamController.desiredSize === null || streamController.desiredSize > 0)
    ) {
      const frame = queue.shift();
      if (!frame) break;
      try {
        streamController.enqueue(frame);
      } catch {
        void cleanup();
        return false;
      }
    }
    return true;
  }

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      if (aborted || cleaned) {
        try {
          streamController.close();
        } catch {
          return;
        }
        return;
      }
      controller = streamController;
      if (!drainQueue(streamController)) return;
      if (heartbeatMs > 0) {
        heartbeat = setInterval(() => {
          enqueue(encoder.encode(": ping\n\n"));
        }, heartbeatMs);
      }
    },
    pull(streamController) {
      drainQueue(streamController);
    },
    cancel() {
      return cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
