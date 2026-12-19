// Generated from expo-hermes; edit the private source, not this mirror.
import { describe, expect, it } from "vitest";

import { MAX_JSON_BODY_BYTES, readBoundedBody, readJsonBody } from "@/lib/relay-ingress";

function requestWithBody(body: BodyInit, headers?: HeadersInit): Request {
  return new Request("http://localhost/api/relay/message", {
    method: "POST",
    body,
    headers,
  });
}

describe("relay ingress body limits", () => {
  it("keeps a JSON body of exactly the limit", async () => {
    const prefix = '{"a":"';
    const suffix = '"}';
    const padding = "x".repeat(100 - prefix.length - suffix.length);
    const raw = `${prefix}${padding}${suffix}`;
    expect(raw.length).toBe(100);

    const result = await readJsonBody<{ a: string }>(requestWithBody(raw), 100);
    expect(result).toEqual({ ok: true, body: { a: padding } });
  });

  it("accepts a legacy-sized sealed frame above the former 256 KiB cap", async () => {
    const raw = JSON.stringify({ sealed_frame: "x".repeat(300 * 1024) });
    expect(new TextEncoder().encode(raw).byteLength).toBeGreaterThan(256 * 1024);

    const result = await readJsonBody<{ sealed_frame: string }>(requestWithBody(raw));
    expect(result.ok).toBe(true);
  });

  it("rejects a JSON body one byte over the limit", async () => {
    const raw = JSON.stringify({ a: "x".repeat(MAX_JSON_BODY_BYTES) });
    expect(new TextEncoder().encode(raw).byteLength).toBeGreaterThan(MAX_JSON_BODY_BYTES);

    const result = await readJsonBody(requestWithBody(raw));
    expect(result).toEqual({
      ok: false,
      error: "body_too_large",
      maxBytes: MAX_JSON_BODY_BYTES,
    });
  });

  it("rejects on the content-length header before reading the body", async () => {
    const request = requestWithBody(JSON.stringify({ a: "small" }), {
      "content-length": String(MAX_JSON_BODY_BYTES + 1),
    });

    const result = await readJsonBody(request);
    expect(result).toEqual({
      ok: false,
      error: "body_too_large",
      maxBytes: MAX_JSON_BODY_BYTES,
    });
  });

  it("bounds streamed bodies without relying on content-length", async () => {
    const request = requestWithBody(new Uint8Array(101));

    const result = await readBoundedBody(request, 100);
    expect(result).toEqual({ ok: false, error: "too_large", limitBytes: 100 });
  });

  it("reports malformed JSON separately from oversized bodies", async () => {
    const result = await readJsonBody(requestWithBody("not json"));
    expect(result).toEqual({ ok: false, error: "invalid_json" });
  });
});
