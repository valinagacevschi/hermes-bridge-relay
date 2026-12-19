// Generated from expo-hermes; edit the private source, not this mirror.
import { describe, expect, it } from "vitest";

import {
  type SubscriptionClient,
  type SubscriptionHandler,
  createSharedRedisSubscriber,
} from "@/lib/relay-subscriber";
import {
  RelaySocketFanout,
  WS_MAX_BUFFERED_AMOUNT,
  WS_MAX_LIVE_BUFFER,
  backlogDeduper,
  replayGatewayBacklog,
} from "@/lib/relay-ws";

class FakeClient implements SubscriptionClient {
  messageListeners: SubscriptionHandler[] = [];
  channels = new Set<string>();
  subscribeCalls: string[] = [];
  unsubscribeCalls: string[] = [];

  on(event: "message", listener: SubscriptionHandler): unknown {
    if (event === "message") this.messageListeners.push(listener);
    return this;
  }

  async subscribe(...channels: string[]): Promise<number> {
    this.subscribeCalls.push(...channels);
    for (const channel of channels) this.channels.add(channel);
    return channels.length;
  }

  async unsubscribe(...channels: string[]): Promise<number> {
    this.unsubscribeCalls.push(...channels);
    for (const channel of channels) this.channels.delete(channel);
    return 0;
  }

  async quit(): Promise<string> {
    this.channels.clear();
    return "OK";
  }

  publish(channel: string, message: string): void {
    if (!this.channels.has(channel)) return;
    for (const listener of [...this.messageListeners]) listener(channel, message);
  }
}

class FakeWs {
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }
}

describe("relay socket fanout", () => {
  it("buffers live messages during backlog replay and flushes after it", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const ws = new FakeWs();
    const fanout = new RelaySocketFanout({ ws, startDraining: true });

    await fanout.subscribe(subscriber, "hermes:p1:in");
    expect(client.channels.has("hermes:p1:in")).toBe(true);

    client.publish("hermes:p1:in", "live-during-backlog");
    expect(ws.sent).toEqual([]);

    fanout.send("backlog-1");
    fanout.finishDrain();

    expect(ws.sent).toEqual(["backlog-1", "live-during-backlog"]);
    expect(fanout.bufferedCount).toBe(0);

    client.publish("hermes:p1:in", "live-after");
    expect(ws.sent).toEqual(["backlog-1", "live-during-backlog", "live-after"]);
    await fanout.close();
  });

  it("applies a bounded replay buffer instead of growing without limit", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const ws = new FakeWs();
    const fanout = new RelaySocketFanout({ ws, startDraining: true, maxLiveBuffer: 3 });

    await fanout.subscribe(subscriber, "hermes:p1:in");
    for (let index = 0; index < 5; index += 1) {
      client.publish("hermes:p1:in", `msg-${index}`);
    }
    expect(fanout.bufferedCount).toBe(3);
    expect(fanout.droppedCount).toBe(2);

    fanout.finishDrain();
    expect(ws.sent).toEqual(["msg-0", "msg-1", "msg-2"]);
    await fanout.close();
  });

  it("drops live sends while the socket exceeds the bufferedAmount threshold", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const ws = new FakeWs();
    ws.bufferedAmount = WS_MAX_BUFFERED_AMOUNT + 1;
    const fanout = new RelaySocketFanout({ ws, startDraining: false });

    await fanout.subscribe(subscriber, "hermes:p1:out");
    client.publish("hermes:p1:out", "too-slow");
    expect(ws.sent).toEqual([]);
    expect(fanout.droppedCount).toBe(1);

    ws.bufferedAmount = WS_MAX_BUFFERED_AMOUNT;
    client.publish("hermes:p1:out", "recovered");
    expect(ws.sent).toEqual(["recovered"]);
    await fanout.close();
  });

  it("unsubscribes on close and ignores later messages", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const ws = new FakeWs();
    const fanout = new RelaySocketFanout({ ws, startDraining: false });

    await fanout.subscribe(subscriber, "hermes:p1:out");
    await fanout.close();
    await fanout.close();

    expect(client.unsubscribeCalls).toEqual(["hermes:p1:out"]);
    client.publish("hermes:p1:out", "after-close");
    expect(ws.sent).toEqual([]);
    expect(fanout.send("after-close")).toBe(false);
  });

  it("releases the subscription when the socket closes during activation", async () => {
    const client = new FakeClient();
    let confirm!: () => void;
    client.subscribe = async (...channels: string[]) => {
      client.subscribeCalls.push(...channels);
      await new Promise<void>((resolve) => {
        confirm = resolve;
      });
      for (const channel of channels) client.channels.add(channel);
      return channels.length;
    };
    const subscriber = createSharedRedisSubscriber(() => client);
    const ws = new FakeWs();
    const fanout = new RelaySocketFanout({ ws, startDraining: false });

    const subscribing = fanout.subscribe(subscriber, "hermes:p1:out");
    await Promise.resolve();
    const closing = fanout.close();
    confirm();
    await subscribing;
    await closing;

    expect(client.unsubscribeCalls).toEqual(["hermes:p1:out"]);
    client.publish("hermes:p1:out", "late");
    expect(ws.sent).toEqual([]);
  });

  it("uses documented default buffer bounds", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const fanout = new RelaySocketFanout({ ws: new FakeWs(), startDraining: true });

    await fanout.subscribe(subscriber, "hermes:p1:in");
    for (let index = 0; index < WS_MAX_LIVE_BUFFER + 5; index += 1) {
      client.publish("hermes:p1:in", `m-${index}`);
    }
    expect(fanout.bufferedCount).toBe(WS_MAX_LIVE_BUFFER);
    expect(fanout.droppedCount).toBe(5);
    await fanout.close();
  });

  it("drops live frames whose gateway seq is already covered by the backlog", () => {
    const keep = backlogDeduper(12);
    expect(keep(JSON.stringify({ role: "user", content: "x", seq: 11 }))).toBe(false);
    expect(keep(JSON.stringify({ role: "user", content: "x", seq: 12 }))).toBe(false);
    expect(keep(JSON.stringify({ role: "user", content: "x", seq: 13 }))).toBe(true);
    expect(keep(JSON.stringify({ role: "rpc.request", content: "x" }))).toBe(true);
    expect(keep("not-json")).toBe(true);
  });

  it("awaits subscription activation before reading backlog and delivers a publish-race message once", async () => {
    const client = new FakeClient();
    let confirm!: () => void;
    client.subscribe = async (...channels: string[]) => {
      client.subscribeCalls.push(...channels);
      await new Promise<void>((resolve) => {
        confirm = resolve;
      });
      for (const channel of channels) client.channels.add(channel);
      client.publish(channels[0], JSON.stringify({ role: "user", content: "activated", seq: 6 }));
      return channels.length;
    };
    const subscriber = createSharedRedisSubscriber(() => client);
    const ws = new FakeWs();
    const fanout = new RelaySocketFanout({ ws, startDraining: true, maxLiveBuffer: 10 });
    let backlogQueried = false;
    let subscribedBeforeBacklog = false;

    const replaying = replayGatewayBacklog({
      subscriber,
      channel: "hermes:p1:in",
      fanout,
      onSubscribed: () => fanout.send(JSON.stringify({ type: "hello" })),
      loadBacklog: async () => {
        backlogQueried = true;
        subscribedBeforeBacklog = client.channels.has("hermes:p1:in");
        client.publish(
          "hermes:p1:in",
          JSON.stringify({ role: "user", content: "duplicate", seq: 5 })
        );
        client.publish("hermes:p1:in", JSON.stringify({ role: "user", content: "newer", seq: 7 }));
        return [{ seq: 5, frame: "backlog-5" }];
      },
      format: (row) => JSON.stringify({ role: "user", content: row.frame, seq: row.seq }),
      backlogDoneMessage: JSON.stringify({ type: "backlog_done" }),
    });

    await Promise.resolve();
    expect(backlogQueried).toBe(false);
    confirm();
    await replaying;

    expect(subscribedBeforeBacklog).toBe(true);
    expect(ws.sent).toEqual([
      JSON.stringify({ type: "hello" }),
      JSON.stringify({ role: "user", content: "backlog-5", seq: 5 }),
      JSON.stringify({ role: "user", content: "activated", seq: 6 }),
      JSON.stringify({ role: "user", content: "newer", seq: 7 }),
      JSON.stringify({ type: "backlog_done" }),
    ]);
  });
});
