import { getPublicRuntimeConfig } from "@/lib/config";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(getPublicRuntimeConfig(), {
    headers: { "cache-control": "no-store" },
  });
}
