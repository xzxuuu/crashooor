/**
 * Serves a devnet burner keypair to the page, for driving the app in a browser
 * without a wallet extension.
 *
 * The mainnet guard is the important part and it lives here rather than at the
 * call site: this is the only place a private key leaves the server, so a key can
 * never reach a page pointed at mainnet no matter what the front end asks for.
 *
 * The key is never cached, and it is only ever whatever DEVNET_BROWSER_KEYPAIR
 * names. With that unset the route does not exist, so a deployment that never
 * asked for a browser key cannot hand one out.
 */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { getPublicRuntimeConfig } from "@/lib/config";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

export async function GET(): Promise<Response> {
  const cluster = getPublicRuntimeConfig().defaultCluster;
  if (cluster === "mainnet-beta") {
    return Response.json(
      { error: "refusing to serve a private key for mainnet-beta" },
      { status: 403, headers: NO_STORE },
    );
  }

  const path = process.env.DEVNET_BROWSER_KEYPAIR;
  if (path === undefined || path.length === 0) {
    return Response.json(
      { error: "set DEVNET_BROWSER_KEYPAIR to a devnet burner keypair to enable this" },
      { status: 404, headers: NO_STORE },
    );
  }

  let secretKey: number[];
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(parsed)) {
      return Response.json(
        { error: `${path} is not a solana keypair array` },
        { status: 500, headers: NO_STORE },
      );
    }
    secretKey = parsed as number[];
  } catch (error) {
    return Response.json(
      {
        error: `could not read ${basename(path)}: ${error instanceof Error ? error.message : "unknown"}`,
      },
      { status: 500, headers: NO_STORE },
    );
  }

  if (secretKey.length !== 64) {
    return Response.json(
      { error: `${basename(path)} has ${secretKey.length} bytes, expected 64` },
      { status: 500, headers: NO_STORE },
    );
  }

  return Response.json({ cluster, secretKey, name: basename(path) }, { headers: NO_STORE });
}
