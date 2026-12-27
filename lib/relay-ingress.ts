// Generated from expo-hermes; edit the private source, not this mirror.
/** Shared ingress limits for relay HTTP routes (issue #181). */

/**
 * Cap for JSON request bodies — rejected before parsing into memory.
 *
 * Existing bridge plugins and phone builds post a sealed frame whole (no chunking);
 * a 3 MiB plaintext answer seals to a ~4.2 MiB JSON body, so keep headroom above
 * legacy frames while staying bounded.
 */
export const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;

/** Sealed blob size cap (60 MB) — covers a short phone video as well as photos and PDFs. */
export const MAX_BLOB_BYTES = 60 * 1024 * 1024;

/** Per-laptop total sealed blob storage quota (400 MB), independent of age pruning. */
export const BLOB_QUOTA_BYTES_PER_PROFILE = 400 * 1024 * 1024;

export type BoundedBodyResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: "too_large"; limitBytes: number };

/**
 * Read a request body up to `maxBytes`, checking content-length first so an
 * oversized declared upload is refused before any body bytes are consumed.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number
): Promise<BoundedBodyResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      return { ok: false, error: "too_large", limitBytes: maxBytes };
    }
  }

  if (!request.body) return { ok: true, bytes: new Uint8Array(0) };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, error: "too_large", limitBytes: maxBytes };
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

export type JsonBodyFailure =
  | { error: "body_too_large"; maxBytes: number }
  | { error: "invalid_json" };

export type JsonBodyResult<T> = { ok: true; body: T } | ({ ok: false } & JsonBodyFailure);

/** Map a failed JSON body parse to the relay's HTTP response. */
export function jsonBodyErrorResponse(failure: JsonBodyFailure): Response {
  if (failure.error === "body_too_large") {
    return Response.json({ error: "body_too_large", max_bytes: failure.maxBytes }, { status: 413 });
  }
  return Response.json({ error: "invalid_json" }, { status: 400 });
}

/** Read and parse a JSON body within `maxBytes`; never parses oversized input. */
export async function readJsonBody<T>(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES
): Promise<JsonBodyResult<T>> {
  const bounded = await readBoundedBody(request, maxBytes);
  if (!bounded.ok) return { ok: false, error: "body_too_large", maxBytes: bounded.limitBytes };
  try {
    const body = JSON.parse(new TextDecoder().decode(bounded.bytes)) as T;
    return { ok: true, body };
  } catch {
    return { ok: false, error: "invalid_json" };
  }
}
