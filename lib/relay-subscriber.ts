// Generated from expo-hermes; edit the private source, not this mirror.
import Redis from "ioredis";

export type SubscriptionHandler = (channel: string, message: string) => void;

export type SubscriptionClient = {
  on(event: "message", listener: SubscriptionHandler): unknown;
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  quit(): Promise<unknown>;
};

export type SubscriptionLogger = (error: unknown, context: string) => void;

export type SharedRedisSubscriberOptions = {
  createClient: () => SubscriptionClient;
  logError?: SubscriptionLogger;
};

type ChannelEntry = {
  handlers: Set<SubscriptionHandler>;
  ready: Promise<unknown>;
};

/**
 * Process-wide Redis pub/sub fan-out. One ioredis subscriber connection serves
 * every channel; channels are refcounted and unsubscribed when their last
 * handler releases.
 */
export class SharedRedisSubscriber {
  private readonly createClient: () => SubscriptionClient;
  private readonly logError: SubscriptionLogger;
  private client: SubscriptionClient | null = null;
  private readonly channels = new Map<string, ChannelEntry>();
  private closed = false;

  constructor(options: SharedRedisSubscriberOptions) {
    this.createClient = options.createClient;
    this.logError = options.logError ?? ((error, context) => console.error(context, error));
  }

  private ensureClient(): SubscriptionClient {
    if (this.closed) throw new Error("relay subscriber is closed");
    if (!this.client) {
      const client = this.createClient();
      client.on("message", (channel, message) => {
        const entry = this.channels.get(channel);
        if (!entry) return;
        for (const handler of [...entry.handlers]) {
          try {
            handler(channel, message);
          } catch (error) {
            this.logError(error, `[relay-subscriber] handler failed for ${channel}`);
          }
        }
      });
      this.client = client;
    }
    return this.client;
  }

  async subscribe(channel: string, handler: SubscriptionHandler): Promise<() => Promise<void>> {
    const client = this.ensureClient();
    let entry = this.channels.get(channel);
    if (!entry) {
      const handlers = new Set<SubscriptionHandler>([handler]);
      entry = { handlers, ready: Promise.resolve() };
      this.channels.set(channel, entry);
      try {
        entry.ready = Promise.resolve(client.subscribe(channel));
        await entry.ready;
      } catch (error) {
        if (this.channels.get(channel) === entry) this.channels.delete(channel);
        throw error;
      }
    } else {
      entry.handlers.add(handler);
      await entry.ready;
    }

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const current = this.channels.get(channel);
      if (!current) return;
      current.handlers.delete(handler);
      if (current.handlers.size > 0) return;
      this.channels.delete(channel);
      try {
        await client.unsubscribe(channel);
      } catch (error) {
        this.logError(error, `[relay-subscriber] unsubscribe failed for ${channel}`);
      }
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const client = this.client;
    this.client = null;
    this.channels.clear();
    if (!client) return;
    try {
      await client.quit();
    } catch (error) {
      this.logError(error, "[relay-subscriber] quit failed");
    }
  }
}

export function createSharedRedisSubscriber(
  createClient: () => SubscriptionClient,
  logError?: SubscriptionLogger
): SharedRedisSubscriber {
  return new SharedRedisSubscriber({ createClient, logError });
}

function defaultClientFactory(url: string): SubscriptionClient {
  const client = new Redis(url);
  client.on("error", (error) => console.error("[relay-subscriber] redis error:", error));
  return client;
}

export type RelaySubscriberClientFactory = (url: string) => SubscriptionClient;

type GlobalSubscriberHolder = {
  url: string;
  subscriber: SharedRedisSubscriber;
};

type GlobalWithRelaySubscriber = typeof globalThis & {
  __hermesRelaySubscriber?: GlobalSubscriberHolder;
};

/**
 * Returns the Relay process's single shared subscriber connection. Stored on
 * globalThis so every server and Expo route bundle in the same Node process
 * shares one Redis connection.
 */
export function getSharedRelaySubscriber(
  url: string | undefined = process.env.REDIS_URL,
  createClient: RelaySubscriberClientFactory = defaultClientFactory
): SharedRedisSubscriber {
  if (!url) throw new Error("REDIS_URL is required");
  const globalHolder = globalThis as GlobalWithRelaySubscriber;
  const existing = globalHolder.__hermesRelaySubscriber;
  if (existing?.url === url) return existing.subscriber;
  if (existing) void existing.subscriber.close();
  const subscriber = createSharedRedisSubscriber(() => createClient(url));
  globalHolder.__hermesRelaySubscriber = { url, subscriber };
  return subscriber;
}

export async function resetSharedRelaySubscriber(): Promise<void> {
  const globalHolder = globalThis as GlobalWithRelaySubscriber;
  const existing = globalHolder.__hermesRelaySubscriber;
  globalHolder.__hermesRelaySubscriber = undefined;
  if (existing) await existing.subscriber.close();
}
