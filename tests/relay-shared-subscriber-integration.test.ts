// Generated from expo-hermes; edit the private source, not this mirror.
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  class FakeRedis {
    static instances: FakeRedis[] = [];
    messageListeners: ((channel: string, message: string) => void)[] = [];
    errorListeners: ((error: unknown) => void)[] = [];
    channels = new Set<string>();
    subscribeCalls: string[] = [];
    unsubscribeCalls: string[] = [];
    quitCalls = 0;
    url: string;

    constructor(url: string) {
      this.url = url;
      FakeRedis.instances.push(this);
    }

    on(event: string, listener: (...args: never[]) => void): this {
      if (event === "message") {
        this.messageListeners.push(listener as (channel: string, message: string) => void);
      } else if (event === "error") {
        this.errorListeners.push(listener as (error: unknown) => void);
      }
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
      this.quitCalls += 1;
      this.channels.clear();
      return "OK";
    }

    publishLocal(channel: string, message: string): void {
      if (!this.channels.has(channel)) return;
      for (const listener of [...this.messageListeners]) listener(channel, message);
    }
  }

  const publishCalls: { channel: string; payload: string }[] = [];
  const subscribedChannelsAtPublish: string[][] = [];
  const publish = async (channel: string, payload: string): Promise<number> => {
    publishCalls.push({ channel, payload });
    const client = FakeRedis.instances[0];
    subscribedChannelsAtPublish.push(client ? [...client.channels] : []);
    if (channel.endsWith(":in")) {
      const parsed = JSON.parse(payload) as { content?: string };
      const match = /^sealed-(.+)$/.exec(parsed.content ?? "");
      if (match) {
        for (const instance of FakeRedis.instances) {
          instance.publishLocal(
            channel.replace(/:in$/, ":rpcout"),
            JSON.stringify({ rpc_id: match[1], frame: `reply-${match[1]}` })
          );
        }
      }
    }
    return 1;
  };

  return { FakeRedis, publishCalls, subscribedChannelsAtPublish, publish };
});

vi.mock("ioredis", () => ({ default: hoisted.FakeRedis }));
vi.mock("@/lib/redis", () => ({
  default: { publish: hoisted.publish },
}));
vi.mock("@/lib/db", () => ({
  default: { query: vi.fn(), connect: vi.fn() },
}));
vi.mock("@/lib/auth", () => ({ requireApiKey: async () => null }));
vi.mock("dotenv", () => ({ config: () => ({}) }));

const { GET: streamGET } = await import("@/app/api/relay/stream/[profile_id]+api");
const { POST: messagePOST } = await import("@/app/api/relay/message+api");
const { getSharedRelaySubscriber, resetSharedRelaySubscriber } = await import(
  "@/lib/relay-subscriber"
);
const { RelaySocketFanout } = await import("@/lib/relay-ws");

const PROFILE_ID = "p1";

function streamRequest(profileId: string, signal: AbortSignal): Request {
  return new Request(`https://relay.test/api/relay/stream/${profileId}`, {
    headers: { Authorization: "Bearer hb_key" },
    signal,
  });
}

function rpcRequest(rpcId: string): Request {
  return new Request("https://relay.test/api/relay/message", {
    method: "POST",
    headers: {
      Authorization: "Bearer hb_key",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      profile_id: PROFILE_ID,
      content: `sealed-${rpcId}`,
      role: "rpc.request",
      rpc_id: rpcId,
    }),
  });
}

describe("relay shared subscriber integration", () => {
  beforeEach(async () => {
    process.env.REDIS_URL = "redis://relay.test:6379";
    hoisted.FakeRedis.instances.length = 0;
    hoisted.publishCalls.length = 0;
    hoisted.subscribedChannelsAtPublish.length = 0;
    await resetSharedRelaySubscriber();
  });

  it("serves concurrent SSE streams and RPC requests over one Redis subscriber", async () => {
    const abortA = new AbortController();
    const abortB = new AbortController();
    const streamA = await streamGET(streamRequest(PROFILE_ID, abortA.signal));
    const streamB = await streamGET(streamRequest(PROFILE_ID, abortB.signal));

    const readerB = streamB.body?.getReader();
    const readerA = streamA.body?.getReader();
    expect(readerA).toBeDefined();
    expect(readerB).toBeDefined();
    if (!readerA || !readerB) throw new Error("missing stream reader");
    expect(hoisted.FakeRedis.instances).toHaveLength(1);

    const client = hoisted.FakeRedis.instances[0];
    expect(client.subscribeCalls).toEqual([`hermes:${PROFILE_ID}:out`]);

    const rpcA = messagePOST(rpcRequest("r1"));
    const rpcB = messagePOST(rpcRequest("r2"));
    const [responseA, responseB] = await Promise.all([rpcA, rpcB]);
    expect(await responseA.json()).toEqual({ frame: "reply-r1" });
    expect(await responseB.json()).toEqual({ frame: "reply-r2" });

    expect(hoisted.FakeRedis.instances).toHaveLength(1);
    expect(client.subscribeCalls).toEqual([
      `hermes:${PROFILE_ID}:out`,
      `hermes:${PROFILE_ID}:rpcout`,
    ]);
    for (const subscribed of hoisted.subscribedChannelsAtPublish) {
      expect(subscribed).toContain(`hermes:${PROFILE_ID}:rpcout`);
    }

    await Promise.resolve();
    expect(client.unsubscribeCalls).toEqual([`hermes:${PROFILE_ID}:rpcout`]);

    client.publishLocal(`hermes:${PROFILE_ID}:out`, "frame-for-both");
    expect(new TextDecoder().decode((await readerA.read()).value)).toBe("data: frame-for-both\n\n");
    expect(new TextDecoder().decode((await readerB.read()).value)).toBe("data: frame-for-both\n\n");

    abortA.abort();
    await Promise.resolve();
    expect(client.unsubscribeCalls).toEqual([`hermes:${PROFILE_ID}:rpcout`]);
    client.publishLocal(`hermes:${PROFILE_ID}:out`, "still-for-b");
    expect(new TextDecoder().decode((await readerB.read()).value)).toBe("data: still-for-b\n\n");

    abortB.abort();
    await Promise.resolve();
    expect(client.unsubscribeCalls).toEqual([
      `hermes:${PROFILE_ID}:rpcout`,
      `hermes:${PROFILE_ID}:out`,
    ]);
    expect(hoisted.FakeRedis.instances).toHaveLength(1);
  });

  it("shares the same connection with WebSocket fan-out and cleans its channel", async () => {
    const subscriber = getSharedRelaySubscriber(process.env.REDIS_URL);
    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      sent: [] as string[],
      send(data: string) {
        this.sent.push(data);
      },
    };
    const fanout = new RelaySocketFanout({ ws, startDraining: false });
    await fanout.subscribe(subscriber, "hermes:p2:out");

    expect(hoisted.FakeRedis.instances).toHaveLength(1);
    const client = hoisted.FakeRedis.instances[0];
    expect(client.subscribeCalls).toEqual(["hermes:p2:out"]);

    client.publishLocal("hermes:p2:out", "ws-frame");
    expect(ws.sent).toEqual(["ws-frame"]);

    await fanout.close();
    expect(client.unsubscribeCalls).toEqual(["hermes:p2:out"]);
  });
});
