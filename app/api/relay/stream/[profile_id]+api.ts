// Generated from expo-hermes; edit the private source, not this mirror.
import { requireApiKey } from "@/lib/auth";
import { startRouteSseResponse } from "@/lib/relay-sse";
import { getSharedRelaySubscriber } from "@/lib/relay-subscriber";
import { config } from "dotenv";

config({ override: true });

export async function GET(request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const profile_id = pathname.substring(pathname.lastIndexOf("/") + 1);
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return Response.json({ error: "service_unavailable" }, { status: 503 });

  const authErr = await requireApiKey(request, profile_id);
  if (authErr) return authErr;

  const subscriber = getSharedRelaySubscriber(redisUrl);
  return startRouteSseResponse({
    request,
    subscriber,
    channel: `hermes:${profile_id}:out`,
  });
}
