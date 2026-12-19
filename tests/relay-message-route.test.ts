// Generated from expo-hermes; edit the private source, not this mirror.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_JSON_BODY_BYTES } from "@/lib/relay-ingress";

const mockRequireApiKey = vi.fn();
vi.mock("@/lib/auth", () => ({ requireApiKey: mockRequireApiKey }));

const mockClientQuery = vi.fn();
const mockRelease = vi.fn();
const mockConnect = vi.fn();
vi.mock("@/lib/db", () => ({
  default: {
    connect: mockConnect,
  },
}));

const mockRedisPublish = vi.fn();
vi.mock("@/lib/redis", () => ({ default: { publish: mockRedisPublish } }));

const { POST } = await import("@/app/api/relay/message+api");

const PROFILE_ID = "p1";
const FRAME = "sealed-base64";

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/relay/message", {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      Authorization: "Bearer hb_test_key",
      "Content-Type": "application/json",
    },
  });
}

describe("POST /api/relay/message", () => {
  beforeEach(() => {
    process.env.REDIS_URL = "redis://localhost:6379";
    mockRequireApiKey.mockReset();
    mockClientQuery.mockReset();
    mockRelease.mockReset();
    mockConnect.mockReset();
    mockRedisPublish.mockReset();

    mockRequireApiKey.mockResolvedValue(null);
    mockConnect.mockResolvedValue({ query: mockClientQuery, release: mockRelease });
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (/SELECT seq FROM inbound_messages WHERE profile_id/.test(sql)) return { rows: [] };
      if (/COALESCE\(MAX\(seq\)/.test(sql)) return { rows: [{ next: "9" }] };
      return { rows: [], rowCount: 0 };
    });
    mockRedisPublish.mockResolvedValue(1);
  });

  it("enqueues a chat message and evicts beyond the inbound cap", async () => {
    const res = await POST(makeRequest({ profile_id: PROFILE_ID, content: FRAME }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const sqls = mockClientQuery.mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes("INSERT INTO inbound_messages"))).toBe(true);
    expect(sqls.some((sql) => sql.includes("DELETE FROM inbound_messages"))).toBe(true);
    expect(mockRedisPublish).toHaveBeenCalledWith(
      `hermes:${PROFILE_ID}:in`,
      JSON.stringify({ role: "user", content: FRAME, seq: 9 })
    );
  });

  it("rejects an oversized body with 413 before parsing or touching the database", async () => {
    const res = await POST(
      makeRequest({ profile_id: PROFILE_ID, content: "x".repeat(MAX_JSON_BODY_BYTES) })
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: "body_too_large",
      max_bytes: MAX_JSON_BODY_BYTES,
    });
    expect(mockRequireApiKey).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockRedisPublish).not.toHaveBeenCalled();
  });

  it("does not evict again for a retried msg_id", async () => {
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (/SELECT seq FROM inbound_messages WHERE profile_id/.test(sql)) {
        return { rows: [{ seq: "4" }] };
      }
      return { rows: [], rowCount: 0 };
    });

    const res = await POST(makeRequest({ profile_id: PROFILE_ID, content: FRAME, msg_id: "m1" }));

    expect(res.status).toBe(200);
    const sqls = mockClientQuery.mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes("DELETE FROM inbound_messages"))).toBe(false);
  });
});
