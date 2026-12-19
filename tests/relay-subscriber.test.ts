// Generated from expo-hermes; edit the private source, not this mirror.
import { describe, expect, it } from "vitest";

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

describe("shared relay Redis subscriber", () => {
  it("reuses one connection across channels and handlers", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);

    const releaseA = await subscriber.subscribe("hermes:p1:out", () => {});
    const releaseB = await subscriber.subscribe("hermes:p1:in", () => {});
    const releaseC = await subscriber.subscribe("hermes:p1:out", () => {});

    expect(client.subscribeCalls).toEqual(["hermes:p1:out", "hermes:p1:in"]);
    expect(client.channels).toEqual(new Set(["hermes:p1:out", "hermes:p1:in"]));

    await releaseA();
    await releaseB();
    await releaseC();
  });

  it("does not resolve subscribe until Redis confirms activation", async () => {
    const client = new FakeClient();
    let confirm!: () => void;
    client.activation = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const subscriber = createSharedRedisSubscriber(() => client);

    let settled = false;
    const subscribing = subscriber.subscribe("hermes:p1:out", () => {});
    void subscribing.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(client.subscribeCalls).toEqual(["hermes:p1:out"]);

    confirm();
    const release = await subscribing;
    expect(settled).toBe(true);
    await release();
  });

  it("refcounts channel subscriptions and unsubscribes after the last consumer leaves", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    const first: string[] = [];
    const second: string[] = [];

    const releaseFirst = await subscriber.subscribe("hermes:p1:out", (_c, msg) => first.push(msg));
    const releaseSecond = await subscriber.subscribe("hermes:p1:out", (_c, msg) =>
      second.push(msg)
    );

    client.publish("hermes:p1:out", "one");
    await releaseFirst();
    expect(client.unsubscribeCalls).toEqual([]);
    client.publish("hermes:p1:out", "two");
    await releaseFirst();

    await releaseSecond();
    expect(client.unsubscribeCalls).toEqual(["hermes:p1:out"]);
    client.publish("hermes:p1:out", "three");

    expect(first).toEqual(["one"]);
    expect(second).toEqual(["one", "two"]);
  });

  it("recovers after a failed subscribe activation", async () => {
    const client = new FakeClient();
    client.failNextSubscribe = new Error("redis down");
    const subscriber = createSharedRedisSubscriber(() => client);
    const seen: string[] = [];

    await expect(subscriber.subscribe("hermes:p1:out", () => {})).rejects.toThrow("redis down");

    const release = await subscriber.subscribe("hermes:p1:out", (_c, msg) => seen.push(msg));
    client.publish("hermes:p1:out", "ok");
    expect(seen).toEqual(["ok"]);
    await release();
  });

  it("isolates a throwing handler from other consumers", async () => {
    const client = new FakeClient();
    const errors: unknown[] = [];
    const subscriberWithLogger = createSharedRedisSubscriber(
      () => client,
      (err) => errors.push(err)
    );
    const seen: string[] = [];

    const releaseThrowing = await subscriberWithLogger.subscribe("hermes:p1:out", () => {
      throw new Error("boom");
    });
    const releaseHealthy = await subscriberWithLogger.subscribe("hermes:p1:out", (_c, msg) =>
      seen.push(msg)
    );

    client.publish("hermes:p1:out", "kept");
    expect(seen).toEqual(["kept"]);
    expect(errors).toHaveLength(1);
    await releaseThrowing();
    await releaseHealthy();
    await subscriberWithLogger.close();
  });

  it("closes the connection once on shutdown", async () => {
    const client = new FakeClient();
    const subscriber = createSharedRedisSubscriber(() => client);
    await subscriber.subscribe("hermes:p1:out", () => {});

    await subscriber.close();
    await subscriber.close();

    expect(client.quitCalls).toBe(1);
    await expect(subscriber.subscribe("hermes:p1:out", () => {})).rejects.toThrow();
  });
});
