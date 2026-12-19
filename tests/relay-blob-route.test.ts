// Generated from expo-hermes; edit the private source, not this mirror.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BLOB_QUOTA_BYTES_PER_PROFILE, MAX_BLOB_BYTES } from "@/lib/relay-ingress";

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

const { POST } = await import("@/app/api/relay/blob+api");

const PROFILE_ID = "p1";
const BLOB_URL = `http://localhost/api/relay/blob?profile_id=${PROFILE_ID}&mime=image/png`;

function makeRequest(bytes: Uint8Array, headers: Record<string, string> = {}): Request {
  return new Request(BLOB_URL, {
    method: "POST",
    body: bytes as BodyInit,
    headers: {
      Authorization: "Bearer hb_test_key",
      "Content-Type": "application/octet-stream",
      ...headers,
    },
  });
}

function stubUsedBytes(used: number) {
  mockClientQuery.mockImplementation(async (sql: string) => {
    if (/SUM\(bytes\)/.test(sql)) return { rows: [{ used: String(used) }] };
    return { rows: [], rowCount: 0 };
  });
}

describe("POST /api/relay/blob", () => {
  beforeEach(() => {
    mockRequireApiKey.mockReset();
    mockClientQuery.mockReset();
    mockRelease.mockReset();
    mockConnect.mockReset();

    mockRequireApiKey.mockResolvedValue(null);
    mockConnect.mockResolvedValue({ query: mockClientQuery, release: mockRelease });
    stubUsedBytes(0);
  });

  it("stores a blob that fits under the quota", async () => {
    const bytes = new Uint8Array(11).fill(7);
    const res = await POST(makeRequest(bytes));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ blob_id: expect.stringMatching(/^blob_/) });
    const sqls = mockClientQuery.mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes("INSERT INTO blobs"))).toBe(true);
  });

  it("accepts an upload that exactly fills the remaining quota", async () => {
    const bytes = new Uint8Array(11).fill(7);
    stubUsedBytes(BLOB_QUOTA_BYTES_PER_PROFILE - bytes.length);

    const res = await POST(makeRequest(bytes));

    expect(res.status).toBe(200);
  });

  it("rejects an upload that would exceed the per-laptop quota", async () => {
    const bytes = new Uint8Array(11).fill(7);
    const used = BLOB_QUOTA_BYTES_PER_PROFILE - bytes.length + 1;
    stubUsedBytes(used);

    const res = await POST(makeRequest(bytes));

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: "blob_quota_exceeded",
      quota_bytes: BLOB_QUOTA_BYTES_PER_PROFILE,
      used_bytes: used,
    });
    const sqls = mockClientQuery.mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes("INSERT INTO blobs"))).toBe(false);
    expect(sqls).toContain("ROLLBACK");
  });

  it("rejects a declared body over the size cap before reading it", async () => {
    const res = await POST(
      makeRequest(new Uint8Array(1), { "content-length": String(MAX_BLOB_BYTES + 1) })
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: "blob_too_large",
      max_bytes: MAX_BLOB_BYTES,
    });
    expect(mockConnect).not.toHaveBeenCalled();
  });
});
