// Generated from expo-hermes; edit the private source, not this mirror.
import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { startNodeSseSession, startRouteSseResponse } from "@/lib/relay-sse";
import {
  type SubscriptionClient,
  type SubscriptionHandler,
  createSharedRedisSubscriber,
} from "@/lib/relay-subscriber";

class FakeClient implements SubscriptionClient {
  messageListeners: SubscriptionHandler[] = [];
  channels = new Set<string>();
  subscribeCalls: string[] = [];
  unsubscribeCalls: string[] = [];
  quitCalls = 0;
  activation: Promise<void> = Promise.resolve();
  failNextSubscribe: Error | null = null;

  on(event: "message", listener: SubscriptionHandler): unknown {
    if (event === "message") this.messageListeners.push(listener);
    return this;
  }

  async subscribe(...channels: string[]): Promise<number> {
    this.subscribeCalls.push(...channels);
    await this.activation;
    if (this.failNextSubscribe) {
      const error = this.failNextSubscribe;
      this.failNextSubscribe = null;
      throw error;
    }
    for (const channel of channels) this.channels.add(channel);
    return channels.length;
  }

  async unsubscribe(...channels: string[]): Promise<number> {
    this.unsubscribeCalls.push(...channels);
    for (const channel of channels) this.channels.delete(channel);
    return 0;
  }

  async quit(): Promise<string> {
    this.quitCalls += 1;
    this.channels.clear();
    return "OK";
  }

  publish(channel: string, message: string): void {
    if (!this.channels.has(channel)) return;
    for (const listener of [...this.messageListeners]) listener(channel, message);
  }
}

class FakeRes extends EventEmitter {
  status: number | null = null;
  headers: Record<string, string> | null = null;
  flushed = false;
  writes: string[] = [];
  acceptWrites = true;
  destroyed = false;
  writableEnded = false;

  writeHead(status: number, headers: Record<string, string>): unknown {
    this.status = status;
    this.headers = headers;
    return this;
  }

  flushHeaders(): void {
    this.flushed = true;
  }

  write(chunk: string): boolean {
    this.writes.push(chunk);
    return this.acceptWrites;
  }
}

describe("node SSE session", () => {
  it("awaits Redis activation before writing response headers", async () => {
    const client = new FakeClient();
    let confirm!: () => void;
    client.activation = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const subscriber = createSharedRedisSubscriber(() => client);
    const res = new FakeRes();

    let settled = false;
    const starting = startNodeSseSession({
      res,
      subscriber,
      channel: "hermes:p1:out",
      heartbeatMs: 0,
    }).then((session) => {
      settled = true;
      return session;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(res.status).toBeNull();

    confirm();
    const session = await starting;
    expect(settled).toBe(true);
    expect(res.status).toBe(200);
    expect(client.channels.has("hermes:p1:out")).toBe(true);

    client.publish("hermes:p1:out", "frame");
    expect(res.writes).toEqual(["data: frame\n\n"]);
    await session.close();
  });

  it("queues within bounds when write signals backpressure and resumes on drain", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const res = new FakeRes();
    res.acceptWrites = false;
    const session = await startNodeSseSession({
      res,
      subscriber,
      channel: "hermes:p1:out",
      heartbeatMs: 0,
      maxQueuedFrames: 2,
    });

    client.publish("hermes:p1:out", "one");
    client.publish("hermes:p1:out", "two");
    client.publish("hermes:p1:out", "three");
    client.publish("hermes:p1:out", "four");

    expect(res.writes).toEqual(["data: one\n\n"]);
    expect(session.queuedFrames).toBe(2);
    expect(session.droppedFrames).toBe(1);

    res.acceptWrites = true;
    res.emit("drain");
    expect(res.writes).toEqual(["data: one\n\n", "data: two\n\n", "data: three\n\n"]);
    expect(session.queuedFrames).toBe(0);
    await session.close();
  });

  it("drops frames past the byte bound", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const res = new FakeRes();
    res.acceptWrites = false;
    const session = await startNodeSseSession({
      res,
      subscriber,
      channel: "hermes:p1:out",
      heartbeatMs: 0,
      maxBufferedBytes: 15,
    });

    client.publish("hermes:p1:out", "12345678");
    client.publish("hermes:p1:out", "12345678");
    expect(session.queuedFrames).toBe(0);
    expect(session.droppedFrames).toBe(1);
    await session.close();
  });

  it("stops writing and unsubscribes on response close without throwing", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const res = new FakeRes();
    const session = await startNodeSseSession({
      res,
      subscriber,
      channel: "hermes:p1:out",
      heartbeatMs: 0,
    });

    res.emit("close");
    await session.close();
    await session.close();

    expect(client.unsubscribeCalls).toEqual(["hermes:p1:out"]);
    client.publish("hermes:p1:out", "late");
    res.emit("drain");
    expect(res.writes).toEqual([]);
  });

  it("releases a subscription that finishes after the client already aborted", async () => {
    const client = new FakeClient();
    let confirm!: () => void;
    client.activation = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const subscriber = createSharedRedisSubscriber(() => client);
    const res = new FakeRes();
    let aborted = false;

    const starting = startNodeSseSession({
      res,
      subscriber,
      channel: "hermes:p1:out",
      heartbeatMs: 0,
      isAborted: () => aborted,
    });
    await Promise.resolve();
    aborted = true;
    confirm();
    const session = await starting;
    await session.close();

    expect(client.unsubscribeCalls).toEqual(["hermes:p1:out"]);
    expect(res.status).toBeNull();
    expect(res.writes).toEqual([]);
  });
});

describe("route SSE response", () => {
  it("awaits subscription activation and streams frames until abort", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const abort = new AbortController();

    const response = await startRouteSseResponse({
      request: { signal: abort.signal },
      subscriber,
      channel: "hermes:p1:out",
      heartbeatMs: 0,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) throw new Error("missing stream reader");
    client.publish("hermes:p1:out", "hello");
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: hello\n\n");

    abort.abort();
    await Promise.resolve();
    expect(client.unsubscribeCalls).toEqual(["hermes:p1:out"]);
    client.publish("hermes:p1:out", "after-abort");
    const next = await reader.read();
    expect(next.done).toBe(true);
  });

  it("cleans up when the consumer cancels the stream", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const abort = new AbortController();

    const response = await startRouteSseResponse({
      request: { signal: abort.signal },
      subscriber,
      channel: "hermes:p1:out",
      heartbeatMs: 0,
    });
    await response.body?.cancel();

    expect(client.unsubscribeCalls).toEqual(["hermes:p1:out"]);
  });
});
